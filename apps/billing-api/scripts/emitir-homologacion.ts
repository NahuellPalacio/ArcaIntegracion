/**
 * Emite UN comprobante de prueba contra ARCA HOMOLOGACIÓN (ver src/homologacion.ts para el detalle y las garantías).
 *
 * Por defecto es un PLAN: valida el comprobante, muestra lo que enviaría y NO llama a ARCA. Para emitir de verdad:
 *
 *   ARCA_PERMITIR_EMISION=1   emite (un comprobante por corrida; un comprobante autorizado no se borra, solo se anula con una NC)
 *   ARCA_PERMITIR_LOGIN=1     además, autoriza pedir un ticket NUEVO si no hay uno vigente guardado (gasta el único de 12 h)
 *
 * Servicios en vez de productos (agrega las fechas del servicio y del pago):
 *   ARCA_CONCEPTO=2 (servicios) | 3 (productos y servicios)
 *
 * Provocar un rechazo REAL a propósito (para ver el formato de las observaciones y errores de ARCA); solo tiene efecto al emitir:
 *   ARCA_PROVOCAR_RECHAZO=fecha-antigua | condicion-iva-invalida | cuit-receptor-invalido
 *
 * Recuperar un comprobante que ARCA YA autorizó pero que acá no quedó registrado (el proceso se cortó o falló después de emitir):
 *   ARCA_RECUPERAR_NRO=N      consulta ese número (solo lectura: no emite ni pide ticket), verifica que coincida y genera el PDF.
 *
 * Variables obligatorias:
 *   ARCA_CERT, ARCA_KEY                  (ARCA_KEY_PASS si la clave tiene passphrase)
 *   ARCA_CBTE_TIPO                       6 = Factura B · 11 = Factura C · 8 / 13 = Nota de crédito B / C ... (sin valor por defecto: se elige)
 * Opcionales:
 *   ARCA_CUIT                            default: el CUIT que lleva el certificado. Es el único dato REAL del emisor y no va al repositorio.
 *   ARCA_PTO_VTA (default 1) · ARCA_ASOCIADO_NRO (obligatoria en notas de crédito/débito: nº del comprobante que corrigen)
 *   ARCA_TICKET_FILE · ARCA_SALIDA (default apps/billing-api/out/homologacion)
 *   EMISOR_RAZON_SOCIAL, EMISOR_DOMICILIO, EMISOR_CONDICION_IVA, EMISOR_IIBB, EMISOR_INICIO_ACTIVIDADES (YYYY-MM-DD)
 *       Por defecto son FICTICIOS: WSFEv1 no los recibe, solo se imprimen en el PDF. Se pueden pisar para ver el PDF con otros datos.
 *
 * El CUIT, los datos reales si se usan, los resultados, los PDF y las capturas nunca van al repositorio: variables de entorno y carpetas ignoradas.
 *
 *   pnpm --filter @app/billing-api emitir-homologacion
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ArcaSoapFault, LoginNoPermitidoError, TicketIlegibleError, TicketNoGuardadoError } from "@app/arca";
import { CASOS_RECHAZO, cuitDelCertificado, datosEmisorFicticios, ejecutarEmision, type CasoRechazo, type Plan } from "../src/homologacion";

const aqui = dirname(fileURLToPath(import.meta.url));
const repo = resolve(aqui, "../../..");
const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable ${k}`);
  return v;
};
const opt = (k: string) => process.env[k] || undefined;
const salir = (codigo: number, mensaje: string): never => {
  console.error(`\n${mensaje}`);
  process.exit(codigo);
};

const conceptoEnv = opt("ARCA_CONCEPTO");
if (conceptoEnv !== undefined && conceptoEnv !== "2" && conceptoEnv !== "3") salir(1, "ARCA_CONCEPTO tiene que ser 2 (servicios) o 3 (productos y servicios).");
const provocar = opt("ARCA_PROVOCAR_RECHAZO");
if (provocar !== undefined && !(provocar in CASOS_RECHAZO)) salir(1, `ARCA_PROVOCAR_RECHAZO tiene que ser uno de: ${Object.keys(CASOS_RECHAZO).join(", ")}.`);
const permitirEmision = process.env["ARCA_PERMITIR_EMISION"] === "1";
const permitirLogin = process.env["ARCA_PERMITIR_LOGIN"] === "1";
const archivoTicket = opt("ARCA_TICKET_FILE") ?? resolve(repo, "certs/ticket-homologacion.json");
const tipoComprobante = Number(need("ARCA_CBTE_TIPO"));
const puntoVenta = Number(opt("ARCA_PTO_VTA") ?? 1);
if (!Number.isInteger(tipoComprobante) || !Number.isInteger(puntoVenta)) salir(1, "ARCA_CBTE_TIPO y ARCA_PTO_VTA tienen que ser números enteros.");

const mostrar = (p: Plan) => {
  const t = p.ticket;
  console.log(`\n${p.modo === "emision" ? "▶ SE VA A EMITIR en ARCA homologación" : p.modo === "recuperacion" ? "▶ RECUPERACIÓN (solo lectura: se consulta a ARCA, no se emite)" : "▶ PLAN (no se llama a ARCA)"}`);
  if (p.provocado) console.log(`  ⚠ CASO DE RECHAZO PROVOCADO "${p.provocado}": ${CASOS_RECHAZO[p.provocado]}`);
  console.log(`  Tipo ${p.tipoComprobante} · punto de venta ${p.puntoVenta} · fecha ${p.fechaComprobante}`);
  console.log(`  Receptor: documento ${p.receptor.docTipo} nº ${p.receptor.docNro} · condición IVA ${p.receptor.condicionIvaId}`);
  console.log(`  Importes: total ${p.importes.total} = neto ${p.importes.neto} + IVA ${p.importes.iva} + tributos ${p.importes.tributos} (no gravado ${p.importes.noGravado}, exento ${p.importes.exento})`);
  console.log(`  Ticket de WSAA guardado: ${t.estado}${t.vence ? ` (vence ${t.vence})` : ""}`);
  console.log(`  Pedido que se enviaría (FECAESolicitar):\n${JSON.stringify(p.solicitud, null, 2).replace(/^/gm, "    ")}`);
};

const certPem = readFileSync(need("ARCA_CERT"), "utf8");
const cuit = opt("ARCA_CUIT") ?? cuitDelCertificado(certPem) ?? salir(1, "No pude leer el CUIT del certificado: indicalo en ARCA_CUIT.");
const ficticios = datosEmisorFicticios(tipoComprobante);
const delEntorno = ["EMISOR_RAZON_SOCIAL", "EMISOR_DOMICILIO", "EMISOR_CONDICION_IVA"].some((k) => opt(k));
console.log(
  `Emisor: CUIT ${opt("ARCA_CUIT") ? "de ARCA_CUIT" : "tomado del certificado"} (no se muestra) · razón social, domicilio y condición de IVA ${delEntorno ? "tomados del entorno" : `FICTICIOS ("${ficticios.razonSocial}", ${ficticios.condicionIva}): ARCA no los recibe, solo van al PDF`}`,
);

try {
  const informe = await ejecutarEmision({
    emisor: {
      cuit,
      razonSocial: opt("EMISOR_RAZON_SOCIAL") ?? ficticios.razonSocial,
      domicilio: opt("EMISOR_DOMICILIO") ?? ficticios.domicilio,
      condicionIva: opt("EMISOR_CONDICION_IVA") ?? ficticios.condicionIva,
      ingresosBrutos: opt("EMISOR_IIBB"),
      inicioActividades: opt("EMISOR_INICIO_ACTIVIDADES"),
    },
    certPem,
    privateKeyPem: readFileSync(need("ARCA_KEY"), "utf8"),
    passphrase: opt("ARCA_KEY_PASS"),
    archivoTicket,
    puntoVenta,
    tipoComprobante,
    asociadoNro: opt("ARCA_ASOCIADO_NRO") === undefined ? undefined : Number(opt("ARCA_ASOCIADO_NRO")),
    permitirLogin,
    permitirEmision,
    provocar: provocar as CasoRechazo | undefined,
    concepto: conceptoEnv === undefined ? undefined : (Number(conceptoEnv) as 2 | 3),
    recuperarNro: opt("ARCA_RECUPERAR_NRO") === undefined ? undefined : Number(opt("ARCA_RECUPERAR_NRO")),
    dirSalida: resolve(opt("ARCA_SALIDA") ?? resolve(aqui, "../out/homologacion")),
    dirCapturas: resolve(repo, "certs/capturas-emision"),
    avisar: mostrar,
  });

  if (informe.modo === "plan") {
    console.log(`\nNo se llamó a ARCA. Para emitir: ARCA_PERMITIR_EMISION=1${informe.plan.ticket.estado === "vigente" ? "" : " y, como no hay un ticket vigente guardado, ARCA_PERMITIR_LOGIN=1 (gasta el único ticket de 12 h)"}.`);
    process.exit(0);
  }

  if (informe.modo === "recuperacion") {
    const c = informe.consulta;
    console.log(`\n▶ Recuperación del nº ${process.env["ARCA_RECUPERAR_NRO"]}: ${c === null || c === undefined ? "ARCA NO tiene ese comprobante" : `ARCA lo tiene (resultado ${c.resultado}, CAE ${c.cae}, vence ${c.caeFchVto}, fecha ${c.cbteFch}, total ${c.impTotal})`}`);
    console.log(`  ${informe.coincide ? "COINCIDE con el comprobante de prueba" : `¡NO COINCIDE! ${informe.consultaError ?? ""}`}`);
    if (informe.archivos.pdf) console.log(`  PDF guardado en ${informe.archivos.pdf}`);
    console.log(`  Detalle guardado en ${informe.archivos.resultado}`);
    console.log(`  Capturas de ARCA (redactadas) en ${informe.archivos.capturas}`);
    process.exit(informe.coincide ? 0 : 1);
  }

  const r = informe.resultado!;
  console.log(`\n▶ Resultado: ${r.estado}${r.numero !== undefined ? ` · nº ${r.numero}` : ""}${r.cae ? ` · CAE ${r.cae} (vence ${r.caeVencimiento})` : ""}`);
  for (const x of r.observaciones ?? []) console.log(`  observación ${x.code}: ${x.msg}`);
  for (const x of r.errores ?? []) console.log(`  error ${x.code}: ${x.msg}`);
  if (r.motivo) console.log(`  motivo: ${r.motivo}${r.detalle ? ` — ${r.detalle}` : ""}`);
  if (informe.consulta !== undefined) {
    console.log(`  FECompConsultar: ${informe.consulta === null ? "ARCA NO tiene ese comprobante" : `ARCA lo tiene (resultado ${informe.consulta.resultado}, CAE ${informe.consulta.cae})`} → ${informe.coincide ? "COINCIDE con lo emitido" : "¡NO COINCIDE!"}`);
  }
  if (informe.consultaError) console.log(`  FECompConsultar falló: ${informe.consultaError}`);
  if (r.documento) console.log(`  PDF: ${r.documento.estado}${r.documento.error ? ` (${r.documento.error})` : ""}`);
  if (informe.archivos.pdf) console.log(`  PDF guardado en ${informe.archivos.pdf}`);
  console.log(`  Resultado guardado en ${informe.archivos.resultado}`);
  console.log(`  Capturas de ARCA (redactadas) en ${informe.archivos.capturas}`);

  if (r.estado === "AUTORIZADO") process.exit(informe.coincide === false || informe.consultaError ? 2 : 0);
  if (r.estado === "RECHAZADO") process.exit(1);
  console.error(
    `\nLa emisión NO terminó (${r.estado}). NO la repitas a ciegas: ARCA pudo haber procesado el comprobante. Revisá las capturas y consultá ` +
      `el número ${r.numero ?? "(sin número reservado)"} con FECompConsultar antes de volver a emitir. Esta base es temporal: no se puede retomar desde acá.`,
  );
  process.exit(2);
} catch (e) {
  if (e instanceof LoginNoPermitidoError) {
    salir(
      3,
      `${e.message}\n\nPedir un ticket nuevo gasta el ÚNICO ticket de 12 h de este certificado. Si ARCA ya tiene uno que no está guardado acá, el login falla y hay que ` +
        `esperar a que venza. Si decidiste pedirlo ahora: repetí con ARCA_PERMITIR_LOGIN=1. No se emitió nada.`,
    );
  }
  if (e instanceof TicketNoGuardadoError || e instanceof TicketIlegibleError) salir(4, `${e.message}\nNo se emitió nada.`);
  if (e instanceof ArcaSoapFault && e.alreadyAuthenticated) {
    salir(2, `WSAA: ARCA ya tiene un ticket vigente para este certificado y acá no hay uno guardado. Hay que esperar a que venza, copiar el guardado, o usar otro certificado (WSASS). No se emitió nada.\n  ${e.faultCode}: ${e.faultString}`);
  }
  throw e;
}
