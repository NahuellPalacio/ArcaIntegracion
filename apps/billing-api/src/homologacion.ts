/**
 * Emisión de UN comprobante de prueba contra ARCA (homologación), a través del mismo orquestador que usaría producción:
 * borrador validado → número según ARCA → FECAESolicitar → conciliación → PDF.
 *
 * Es deliberadamente cauteloso, porque emitir no se puede deshacer (un comprobante autorizado solo se anula con una nota de
 * crédito) y porque ARCA da un único ticket de 12 h por certificado:
 *
 *  - Por defecto es un PLAN: arma y valida el comprobante, muestra exactamente lo que enviaría y NO llama a ARCA.
 *  - Emitir exige `permitirEmision`. Pedir un ticket nuevo exige además `permitirLogin`. Son dos permisos distintos.
 *  - El ticket se guarda en un archivo con las protecciones de `@app/arca` (nunca en la base en memoria, que se pierde al salir).
 *  - Emite UN solo comprobante por corrida, y nunca reintenta por su cuenta.
 *  - Todo lo que se intercambia con ARCA queda en archivos, con Token, Sign y CUIT redactados: el formato real de las respuestas
 *    (p. ej. `Observaciones`) es justamente lo que falta verificar.
 *
 * Limitación: la base es Postgres en memoria (PGlite). Si el proceso muere con la emisión a medias, no hay cómo retomarla desde
 * acá: hay que consultar a ARCA (FECompConsultar) con el número que quedó en las capturas.
 */
import { X509Certificate, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Wsfev1Client,
  asegurarTicket,
  crearAlmacenArchivo,
  fetchTransport,
  type ComprobanteConsultado,
  type Transport,
} from "@app/arca";
import { emisores } from "@app/billing-db";
import {
  AlmacenMemoria,
  aPdfInput,
  aSolicitudArca,
  crearBorrador,
  emitirComprobante,
  gatewayWsfe,
  leerDocumento,
  type ArcaGateway,
  type Contexto,
  type ContenidoComprobante,
  type ResultadoEmision,
} from "@app/billing-core";
import { TIPOS_COMPROBANTE, facturaDelGrupo, renderComprobantePdf } from "@app/billing-pdf";
import { crearDbPglite, crearTransaccion } from "./db-pglite";
import { cuerpoDeMuestra } from "./cuerpo-muestra";

export interface EmisorHomologacion {
  cuit: string;
  razonSocial: string;
  domicilio: string;
  /** Tal como se imprime: "IVA Responsable Inscripto", "Responsable Monotributo"... */
  condicionIva: string;
  ingresosBrutos?: string;
  /** YYYY-MM-DD */
  inicioActividades?: string;
}

export interface OpcionesEmision {
  emisor: EmisorHomologacion;
  certPem: string;
  privateKeyPem: string;
  passphrase?: string;
  /** Dónde vive el ticket de WSAA (el que no se puede perder). */
  archivoTicket: string;
  puntoVenta: number;
  tipoComprobante: number;
  /** Número del comprobante que una nota de crédito/débito corrige. Obligatorio para notas. */
  asociadoNro?: number;
  /** Autoriza pedir un ticket NUEVO a ARCA (gasta el único de 12 h). */
  permitirLogin: boolean;
  /** Autoriza EMITIR. Sin esto, solo se arma el plan y no se llama a ARCA. */
  permitirEmision: boolean;
  /** Altera el comprobante a propósito para que ARCA lo rechace (ver CASOS_RECHAZO). Solo tiene efecto al emitir. */
  provocar?: CasoRechazo;
  /** 2 = servicios, 3 = productos y servicios (agrega las fechas del servicio y del pago). Sin esto, el concepto de la muestra del tipo. */
  concepto?: 2 | 3;
  /**
   * Recuperar un comprobante que ARCA YA autorizó pero que acá no quedó registrado (p. ej. el proceso se cortó): consulta ese número
   * (solo lectura), verifica que coincida con el comprobante de prueba y genera el PDF con lo que ARCA tiene. Nunca emite ni pide ticket.
   */
  recuperarNro?: number;
  /** PDF y resultado. */
  dirSalida: string;
  /** Lo intercambiado con ARCA, redactado. */
  dirCapturas: string;
  /** Pruebas: transporte del simulador. Default: red real. */
  transport?: Transport;
  ahora?: () => Date;
  /** Se llama con lo que se va a enviar, justo antes de hacerlo (o de terminar, en el plan). */
  avisar?: (plan: Plan) => void;
}

export interface Plan {
  tipoComprobante: number;
  puntoVenta: number;
  fechaComprobante: string;
  receptor: ContenidoComprobante["receptor"];
  importes: { total: string; neto: string; iva: string; tributos: string; noGravado: string; exento: string };
  /** Lo que se enviaría; el número lo da ARCA (último autorizado + 1). */
  solicitud: Record<string, unknown>;
  ticket: { estado: "vigente" | "vencido" | "ausente"; vence?: string };
  /** Si se alteró el comprobante a propósito para provocar un rechazo. */
  provocado?: CasoRechazo;
  modo: "plan" | "emision" | "recuperacion";
}

export interface Informe {
  modo: "plan" | "emision" | "recuperacion";
  plan: Plan;
  resultado?: ResultadoEmision;
  /** Lo que ARCA tiene registrado para ese número, consultado después de emitir. */
  consulta?: ComprobanteConsultado | null;
  consultaError?: string;
  /** ARCA tiene el mismo CAE, número e importes que nosotros. */
  coincide?: boolean;
  archivos: { pdf?: string; resultado?: string; capturas: string };
}

// ---------------------------------------------------------------------------------------------
/** Los certificados de ARCA llevan el CUIT en el `serialNumber` del subject ("serialNumber=CUIT 20123456789"). */
export const cuitDeSubject = (subject: string): string | undefined => /serialNumber=CUIT (\d{11})/i.exec(subject)?.[1];
export const cuitDelCertificado = (certPem: string): string | undefined => cuitDeSubject(new X509Certificate(certPem).subject);

/**
 * Datos del emisor para PROBAR, ficticios: WSFEv1 no recibe razón social, domicilio ni condición de IVA (solo se imprimen en el PDF),
 * así que no hace falta usar los reales. Lo único real del emisor es el CUIT (el del certificado). En la app, estos datos los carga
 * la institución desde el front y quedan en `emisores`; nunca en el código.
 */
export function datosEmisorFicticios(tipoComprobante: number): Omit<EmisorHomologacion, "cuit"> {
  const letra = TIPOS_COMPROBANTE.get(tipoComprobante)?.letra;
  return {
    razonSocial: "EMISOR DE PRUEBA (HOMOLOGACIÓN)",
    domicilio: "Calle Falsa 123, Ciudad Autónoma de Buenos Aires",
    condicionIva: letra === "C" ? "Responsable Monotributo" : "IVA Responsable Inscripto",
  };
}

const REDACTAR = /(<(?:\w+:)?(?:Token|Sign|Cuit)>)[^<]*(<\/)/g;
/** Quita lo sensible de un SOAP antes de guardarlo: credenciales del ticket y CUIT del emisor. */
export const redactar = (xml: string): string => xml.replace(REDACTAR, "$1[REDACTADO]$2");

/**
 * Guarda cada intercambio con ARCA, redactado. El pedido se escribe ANTES de enviarlo y se completa con la respuesta:
 * si el proceso muere a mitad del envío, queda constancia de qué se mandó.
 */
export function transporteConCaptura(base: Transport, dir: string, ahora: () => Date): Transport {
  const marca = ahora().toISOString().replace(/[:.]/g, "-");
  let n = 0;
  return async (req) => {
    const metodo = req.soapAction.replace(/"/g, "").split("/").pop() || "desconocido";
    const ruta = join(dir, `${marca}-${String(++n).padStart(2, "0")}-${metodo}.json`);
    const pedido = redactar(req.body);
    const escribir = (extra: object) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(ruta, JSON.stringify({ metodo, url: req.url, enviadoEn: ahora().toISOString(), pedido, ...extra }, null, 2));
    };
    escribir({ estado: "enviando" });
    const t0 = Date.now();
    try {
      const res = await base(req);
      escribir({ estado: "respondido", ms: Date.now() - t0, http: res.status, respuesta: redactar(res.text) });
      return res;
    } catch (e) {
      escribir({ estado: "error", ms: Date.now() - t0, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
      throw e;
    }
  };
}

const iguales2 = (a: string | undefined, b: string) => a !== undefined && Number(a).toFixed(2) === Number(b).toFixed(2);
const isoDeYyyymmdd = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

/** En qué se diferencia lo que ARCA tiene registrado de lo que enviamos. Vacío = coincide. */
export function discrepancias(c: ComprobanteConsultado | null, contenido: ContenidoComprobante, nro: number): string[] {
  if (c === null) return [`ARCA no tiene el comprobante ${nro}`];
  const p: string[] = [];
  if (c.resultado !== "A") p.push(`resultado ${c.resultado ?? "(ausente)"}, se esperaba A`);
  if (Number(c.cbteDesde) !== nro) p.push(`número ${c.cbteDesde ?? "(ausente)"}, se esperaba ${nro}`);
  if (!c.cae || !/^\d{14}$/.test(c.cae)) p.push(`CAE ausente o con formato inesperado (${c.cae ?? "(ausente)"})`);
  if (!c.caeFchVto || !/^\d{8}$/.test(c.caeFchVto)) p.push(`vencimiento del CAE ausente o con formato inesperado (${c.caeFchVto ?? "(ausente)"})`);
  if (!c.cbteFch || !/^\d{8}$/.test(c.cbteFch)) p.push(`fecha del comprobante ausente o con formato inesperado (${c.cbteFch ?? "(ausente)"})`);
  if (String(c.docTipo) !== String(contenido.receptor.docTipo) || String(c.docNro) !== contenido.receptor.docNro) p.push("documento del receptor distinto");
  for (const [campo, valor, esperado] of [["ImpTotal", c.impTotal, contenido.impTotal], ["ImpNeto", c.impNeto, contenido.impNeto], ["ImpIVA", c.impIVA, contenido.impIva]] as const) {
    if (!iguales2(valor, esperado)) p.push(`${campo} ${valor ?? "(ausente)"}, se esperaba ${esperado}`);
  }
  return p;
}

/**
 * Casos para provocar un rechazo REAL de ARCA a propósito, y así ver el formato de sus `Observaciones` y errores. Son alteraciones
 * mínimas de un comprobante válido que pasan la validación local (la que hace crearBorrador) pero que ARCA debería rechazar.
 */
export const CASOS_RECHAZO = {
  "fecha-antigua": "fecha del comprobante 60 días atrás (ARCA acepta pocos días de diferencia)",
  "condicion-iva-invalida": "CondicionIVAReceptorId 99, que no existe en ningún catálogo",
  "cuit-receptor-invalido": "receptor con DocTipo 80 y un CUIT de dígito verificador incorrecto",
} as const;
export type CasoRechazo = keyof typeof CASOS_RECHAZO;

function provocarRechazo(c: ContenidoComprobante, caso: CasoRechazo, hoy: string): ContenidoComprobante {
  switch (caso) {
    case "fecha-antigua":
      return { ...c, fechaComprobante: new Date(Date.parse(`${hoy}T00:00:00Z`) - 60 * 86_400_000).toISOString().slice(0, 10) };
    case "condicion-iva-invalida":
      return { ...c, receptor: { ...c.receptor, condicionIvaId: 99 } };
    case "cuit-receptor-invalido":
      return { ...c, receptor: { ...c.receptor, docTipo: 80, docNro: "11111111111", nombre: undefined } };
  }
}

/**
 * Servicios (2) o productos y servicios (3): ARCA exige las fechas del servicio y la de vencimiento del pago. Para probar se usa
 * el servicio de hoy y el pago a 10 días.
 */
function conceptoDeServicios(c: ContenidoComprobante, concepto: 2 | 3, hoy: string): ContenidoComprobante {
  const vtoPago = new Date(Date.parse(`${hoy}T00:00:00Z`) + 10 * 86_400_000).toISOString().slice(0, 10);
  return { ...c, concepto, fechaServicioDesde: hoy, fechaServicioHasta: hoy, fechaVtoPago: vtoPago };
}

/** El comprobante de prueba: los datos de muestra (ficticios), con el emisor, el punto de venta y la fecha reales. */
function armarContenido(o: OpcionesEmision, emisorId: string, hoy: string): ContenidoComprobante {
  const info = TIPOS_COMPROBANTE.get(o.tipoComprobante);
  if (!info) throw new RangeError(`El tipo de comprobante ${o.tipoComprobante} no está entre los que se pueden emitir (ver @app/billing-pdf).`);
  const esNota = info.clase === "nota-credito" || info.clase === "nota-debito";
  if (esNota && o.asociadoNro === undefined) {
    throw new Error(`El tipo ${o.tipoComprobante} (${info.clase}) corrige otro comprobante: indicá su número (ARCA_ASOCIADO_NRO).`);
  }
  const base = cuerpoDeMuestra(emisorId, o.tipoComprobante, { puntoVenta: o.puntoVenta, fechaComprobante: hoy, condicionVenta: "Contado" });
  // Las muestras de la clase A llevan un cliente con CUIT ficticio; las demás, una persona ficticia: acá, consumidor final.
  const receptor =
    base.receptor.docTipo === 80 ? base.receptor : { docTipo: 99, docNro: "0", nombre: undefined, domicilio: undefined, condicionIvaId: 5 };
  const contenido: ContenidoComprobante = {
    ...base,
    receptor,
    concepto: base.concepto as 1 | 2 | 3,
    asociados: esNota ? [{ tipo: facturaDelGrupo(o.tipoComprobante), puntoVenta: o.puntoVenta, numero: o.asociadoNro! }] : [],
  };
  const conConcepto = o.concepto === undefined ? contenido : conceptoDeServicios(contenido, o.concepto, hoy);
  return o.provocar ? provocarRechazo(conConcepto, o.provocar, hoy) : conConcepto;
}

export async function ejecutarEmision(o: OpcionesEmision): Promise<Informe> {
  const ahora = o.ahora ?? (() => new Date());
  const hoy = new Date(ahora().getTime() - 3 * 3_600_000).toISOString().slice(0, 10); // fecha argentina
  const e = o.emisor;

  // --- entorno: base en memoria, el emisor y el gateway hacia ARCA ----------------------------------------------------
  const db = await crearDbPglite();
  const transaccion = crearTransaccion(db);
  const org = randomUUID();
  const usuario = randomUUID();
  const [emisor] = await transaccion(org, (tx) =>
    tx
      .insert(emisores)
      .values({
        organizacionId: org,
        cuit: e.cuit,
        razonSocial: e.razonSocial,
        ambiente: "homologacion",
        domicilioComercial: e.domicilio,
        condicionIva: e.condicionIva,
        ingresosBrutos: e.ingresosBrutos,
        inicioActividades: e.inicioActividades,
      })
      .returning(),
  );
  const almacenTicket = crearAlmacenArchivo(o.archivoTicket);
  const paramsLogin = () => ({
    env: "homologacion" as const,
    certPem: o.certPem,
    privateKeyPem: o.privateKeyPem,
    passphrase: o.passphrase,
    transport: o.transport,
    now: o.ahora?.(),
  });
  const ticketLocal = async (): Promise<Plan["ticket"]> => {
    const t = await almacenTicket.get();
    if (!t) return { estado: "ausente" };
    return { estado: Date.parse(t.expirationTime) > ahora().getTime() ? "vigente" : "vencido", vence: t.expirationTime };
  };

  const cliente = new Wsfev1Client({
    env: "homologacion",
    cuit: e.cuit,
    transport: transporteConCaptura(o.transport ?? fetchTransport, o.dirCapturas, ahora),
    // El login ya se hizo (o se descartó) antes de emitir: acá NUNCA se pide un ticket nuevo a mitad de camino.
    getAuth: async () => {
      const { ticket } = await asegurarTicket(almacenTicket, paramsLogin(), { permitirLogin: false, archivo: o.archivoTicket, ahora: o.ahora?.() });
      return { token: ticket.token, sign: ticket.sign };
    },
  });
  const gateway: ArcaGateway = gatewayWsfe(cliente);
  // Gateway propio: no se registra la credencial en la base, así la clave privada no se copia a ningún lado.
  const ctx: Contexto = { transaccion, gateway: () => gateway, almacen: new AlmacenMemoria(), ahora };

  // --- el comprobante y el plan ---------------------------------------------------------------------------------------
  const contenido = armarContenido(o, emisor!.id, hoy);
  const borrador = await crearBorrador(ctx, org, { ...contenido, creadoPor: usuario }); // valida importes, IVA, fechas
  const solicitud = { ...aSolicitudArca(contenido, 0), cbteNro: "(lo da ARCA: último autorizado + 1)" } as Record<string, unknown>;
  const plan: Plan = {
    modo: o.recuperarNro !== undefined ? "recuperacion" : o.permitirEmision ? "emision" : "plan",
    tipoComprobante: contenido.tipoComprobante,
    puntoVenta: contenido.puntoVenta,
    fechaComprobante: contenido.fechaComprobante,
    receptor: contenido.receptor,
    importes: { total: contenido.impTotal, neto: contenido.impNeto, iva: contenido.impIva, tributos: contenido.impTrib, noGravado: contenido.impTotConc, exento: contenido.impOpEx },
    solicitud,
    ticket: await ticketLocal(),
    provocado: o.provocar,
  };
  o.avisar?.(plan);
  const archivos: Informe["archivos"] = { capturas: o.dirCapturas };
  const marca = ahora().toISOString().replace(/[:.]/g, "-");
  const guardarJson = (nombre: string, datos: object) => {
    mkdirSync(o.dirSalida, { recursive: true });
    const ruta = join(o.dirSalida, nombre);
    writeFileSync(ruta, JSON.stringify(datos, null, 2));
    return ruta;
  };
  // (sin `consulta.raw`: la respuesta cruda ya está, redactada, en las capturas)
  const sinRaw = (c: ComprobanteConsultado | null | undefined) => {
    if (!c) return c;
    const { raw: _raw, ...resto } = c;
    return resto;
  };

  if (o.recuperarNro !== undefined) {
    const nro = o.recuperarNro;
    // Solo lectura: nunca emite y nunca pide un ticket nuevo.
    await asegurarTicket(almacenTicket, paramsLogin(), { permitirLogin: false, archivo: o.archivoTicket, ahora: o.ahora?.() });
    const informe: Informe = { modo: "recuperacion", plan, archivos };
    informe.consulta = await gateway.consultar(contenido.tipoComprobante, contenido.puntoVenta, nro);
    const problemas = discrepancias(informe.consulta, contenido, nro);
    informe.coincide = problemas.length === 0;
    if (problemas.length > 0) {
      informe.consultaError = `Lo que ARCA tiene no coincide con el comprobante de prueba: ${problemas.join("; ")}. No se generó el PDF.`;
    } else {
      const c = informe.consulta!;
      const r = await renderComprobantePdf(aPdfInput({ ...contenido, fechaComprobante: isoDeYyyymmdd(c.cbteFch!) }, nro, emisor!, { cae: c.cae!, caeVencimiento: isoDeYyyymmdd(c.caeFchVto!) }));
      mkdirSync(o.dirSalida, { recursive: true });
      archivos.pdf = join(o.dirSalida, `tipo${contenido.tipoComprobante}-pv${contenido.puntoVenta}-${String(nro).padStart(8, "0")}.pdf`);
      writeFileSync(archivos.pdf, r.pdf);
    }
    archivos.resultado = guardarJson(`recuperacion-${marca}-tipo${contenido.tipoComprobante}-nro${nro}.json`, {
      ambiente: "homologacion", plan, consulta: sinRaw(informe.consulta), coincide: informe.coincide, problemas, archivos,
    });
    return informe;
  }

  if (!o.permitirEmision) return { modo: "plan", plan, archivos };

  // --- emisión ----------------------------------------------------------------------------------------------------------
  // El ticket se asegura ANTES de crear nada en ARCA; sin permiso de login y sin ticket vigente, esto se detiene acá.
  await asegurarTicket(almacenTicket, paramsLogin(), { permitirLogin: o.permitirLogin, archivo: o.archivoTicket, ahora: o.ahora?.() });

  const resultado = await emitirComprobante(ctx, { org, comprobanteId: borrador.id, claveIdempotencia: `hom-${randomUUID()}`, solicitadoPor: usuario });
  const informe: Informe = { modo: "emision", plan, resultado, archivos };

  if (resultado.estado === "AUTORIZADO" && resultado.numero !== undefined) {
    try {
      informe.consulta = await gateway.consultar(contenido.tipoComprobante, contenido.puntoVenta, resultado.numero);
      const c = informe.consulta;
      informe.coincide = c !== null && c.cae === resultado.cae && Number(c.cbteDesde) === resultado.numero && iguales2(c.impTotal, contenido.impTotal);
    } catch (err) {
      informe.consultaError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    const doc = await leerDocumento(ctx, org, borrador.id);
    if (doc) {
      mkdirSync(o.dirSalida, { recursive: true });
      archivos.pdf = join(o.dirSalida, `tipo${contenido.tipoComprobante}-pv${contenido.puntoVenta}-${String(resultado.numero).padStart(8, "0")}.pdf`);
      writeFileSync(archivos.pdf, doc.pdf);
    }
  }

  // El resultado se guarda siempre (también un rechazo): es lo que muestra cómo responde ARCA de verdad.
  const enviada = { ...plan.solicitud, cbteNro: resultado.numero ?? plan.solicitud["cbteNro"] };
  archivos.resultado = guardarJson(`emision-${marca}-tipo${contenido.tipoComprobante}-${resultado.estado}.json`, {
    ambiente: "homologacion", plan: { ...plan, solicitud: enviada }, resultado, consulta: sinRaw(informe.consulta), consultaError: informe.consultaError, coincide: informe.coincide, archivos,
  });
  return informe;
}
