import {
  ArcaValidationError,
  toCents,
  type CaeResult,
  type CodeMsg,
  type ComprobanteConsultado,
  type ComprobanteInput,
} from "@nahuellpalacio/arca";
import {
  autorizaciones,
  comprobantes,
  documentosComprobante,
  emisores,
  eventosComprobante,
  intentosFiscales,
  secuenciasFiscales,
  solicitudesEmision,
} from "@nahuellpalacio/billing-db";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { cargarContenido, cargarFila, evento, type ComprobanteFila } from "./comprobantes";
import { aSolicitudArca } from "./contenido";
import { generarDocumento } from "./documentos";
import {
  ConflictoIdempotencia,
  EstadoInvalido,
  type ArcaGateway,
  type Contexto,
  type EmisorFila,
  type EstadoComprobante,
  type ResultadoEmision,
  type Tx,
} from "./tipos";
import { deFchProceso, deYyyymmdd, mensaje, violacionUnica } from "./util";

type IntentoFila = typeof intentosFiscales.$inferSelect;
type Reservado = { tipo: "reservado"; intentoId: string; numero: number; solicitud: ComprobanteInput };
type Reserva = Reservado | { tipo: "reintentar" } | { tipo: "ocupada" } | { tipo: "terminado" };

/** Errores 6xx de ARCA son de acceso o servicio (token, CUIT, permisos): no dicen nada del comprobante. */
const esErrorTecnico = (code: number): boolean => code >= 600 && code <= 699;
const ABANDONO_MS = 120_000;
const MAX_PREFLIGHT = 3;

// ---------------------------------------------------------------------------------------------
// Utilidades de estado
// ---------------------------------------------------------------------------------------------
const pasar = (tx: Tx, org: string, id: string, estado: EstadoComprobante) =>
  tx.update(comprobantes).set({ estado }).where(and(eq(comprobantes.id, id), eq(comprobantes.organizacionId, org)));

async function leerSnapshot(tx: Tx, org: string, id: string) {
  const fila = await cargarFila(tx, org, id);
  const [emisor] = await tx.select().from(emisores).where(and(eq(emisores.id, fila.emisorId), eq(emisores.organizacionId, org))).limit(1);
  const [abierto] = await tx
    .select()
    .from(intentosFiscales)
    .where(and(eq(intentosFiscales.comprobanteId, id), eq(intentosFiscales.organizacionId, org), inArray(intentosFiscales.estado, ["ENVIANDO", "INCIERTO"])))
    .orderBy(desc(intentosFiscales.numeroIntento))
    .limit(1);
  return { fila, emisor: emisor as EmisorFila, abierto };
}

/** Lee el estado actual y lo traduce al resultado que ve quien llama. */
async function resultadoDe(tx: Tx, org: string, fila: ComprobanteFila, extra: Partial<ResultadoEmision> = {}): Promise<ResultadoEmision> {
  const base: ResultadoEmision = { estado: fila.estado, comprobanteId: fila.id };
  if (fila.estado === "AUTORIZADO") {
    const [a] = await tx.select().from(autorizaciones).where(and(eq(autorizaciones.comprobanteId, fila.id), eq(autorizaciones.organizacionId, org))).limit(1);
    if (a) {
      base.numero = a.numero;
      base.cae = a.cae;
      base.caeVencimiento = a.caeVencimiento;
      base.observaciones = a.observaciones as CodeMsg[];
    }
    const [d] = await tx.select().from(documentosComprobante).where(and(eq(documentosComprobante.comprobanteId, fila.id), eq(documentosComprobante.tipo, "pdf"))).limit(1);
    if (d) base.documento = { estado: d.estado, sha256: d.sha256 ?? undefined, error: d.error ?? undefined };
  } else if (fila.estado !== "BORRADOR") {
    const [i] = await tx.select().from(intentosFiscales).where(and(eq(intentosFiscales.comprobanteId, fila.id), eq(intentosFiscales.organizacionId, org))).orderBy(desc(intentosFiscales.numeroIntento)).limit(1);
    if (i) {
      base.intentoId = i.id;
      base.observaciones = i.observaciones as CodeMsg[];
      base.errores = i.errores as CodeMsg[];
      if (i.estado === "INCIERTO" || i.estado === "ENVIANDO") base.numero = i.numeroCandidato;
    }
    if (fila.estado === "REVISION_REQUERIDA") {
      const [e] = await tx
        .select()
        .from(eventosComprobante)
        .where(and(eq(eventosComprobante.comprobanteId, fila.id), eq(eventosComprobante.organizacionId, org), inArray(eventosComprobante.tipo, ["REVISION_REQUERIDA", "SECUENCIA_BLOQUEADA"])))
        .orderBy(desc(eventosComprobante.id))
        .limit(1);
      const d = e?.detalle as { motivo?: string } | undefined;
      base.motivo = "REVISION_REQUERIDA";
      base.detalle = d?.motivo;
    }
  }
  return { ...base, ...extra };
}

/** Lee el estado actual de un comprobante sin modificar nada. */
export async function leerResultado(ctx: Contexto, org: string, comprobanteId: string): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => resultadoDe(tx, org, await cargarFila(tx, org, comprobanteId)));
}

async function conExtra(ctx: Contexto, org: string, id: string, extra: Partial<ResultadoEmision>): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => resultadoDe(tx, org, await cargarFila(tx, org, id), extra));
}

/** Deja el comprobante como estaba (PENDIENTE) y anota por qué no avanzó. */
async function pospuesto(ctx: Contexto, org: string, id: string, motivo: string, detalle?: string): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => {
    await evento(tx, org, id, "ENVIO_POSPUESTO", { motivo, detalle });
    return resultadoDe(tx, org, await cargarFila(tx, org, id), { motivo, detalle });
  });
}

// ---------------------------------------------------------------------------------------------
// Emisión
// ---------------------------------------------------------------------------------------------
export interface PedidoEmision {
  org: string;
  comprobanteId: string;
  /** Mismo valor = mismo pedido: reintentar con la misma clave nunca emite dos veces. */
  claveIdempotencia: string;
  solicitadoPor: string;
}

/**
 * Pide a ARCA el CAE de un comprobante en BORRADOR. Idempotente por (emisor, clave): repetir la llamada con la misma
 * clave devuelve el estado actual o retoma lo que haya quedado a medias. Una pasada: si algo queda para después
 * (ARCA caída, secuencia ocupada, intento descartado), devuelve PENDIENTE y `procesarPendientes` lo retoma.
 */
export async function emitirComprobante(ctx: Contexto, p: PedidoEmision): Promise<ResultadoEmision> {
  const paso1 = () =>
    ctx.transaccion(p.org, async (tx) => {
      const c = await cargarFila(tx, p.org, p.comprobanteId);
      const [previa] = await tx
        .select()
        .from(solicitudesEmision)
        .where(and(eq(solicitudesEmision.emisorId, c.emisorId), eq(solicitudesEmision.claveIdempotencia, p.claveIdempotencia)))
        .limit(1);
      if (previa) {
        if (previa.comprobanteId !== c.id || previa.hashContenido !== c.hashContenido) {
          throw new ConflictoIdempotencia(`La clave de idempotencia "${p.claveIdempotencia}" ya se usó para otro comprobante o contenido`);
        }
        return;
      }
      if (c.estado !== "BORRADOR") {
        throw new EstadoInvalido(`El comprobante está ${c.estado}: ya se solicitó su emisión con otra clave de idempotencia`);
      }
      await pasar(tx, p.org, c.id, "PENDIENTE");
      await tx.insert(solicitudesEmision).values({
        organizacionId: p.org,
        comprobanteId: c.id,
        emisorId: c.emisorId,
        claveIdempotencia: p.claveIdempotencia,
        hashContenido: c.hashContenido,
        solicitadoPor: p.solicitadoPor,
      });
      await evento(tx, p.org, c.id, "EMISION_SOLICITADA", { claveIdempotencia: p.claveIdempotencia }, p.solicitadoPor);
    });

  try {
    await paso1();
  } catch (e) {
    // Dos pedidos simultáneos con la misma clave: el perdedor reintenta y encuentra la solicitud del ganador.
    if (!violacionUnica(e, /solicitudes_idempotencia_uk|solicitudes_una_activa_uk/)) throw e;
    await paso1();
  }
  return continuarEmision(ctx, p.org, p.comprobanteId);
}

/** Retoma un comprobante según el estado en que quedó. Es lo que llama el worker para lo pendiente. */
export async function continuarEmision(ctx: Contexto, org: string, id: string): Promise<ResultadoEmision> {
  const { fila, emisor, abierto } = await ctx.transaccion(org, (tx) => leerSnapshot(tx, org, id));
  switch (fila.estado) {
    case "PENDIENTE":
      return enviar(ctx, org, fila, emisor);
    case "RESULTADO_INCIERTO":
      return conciliar(ctx, org, id);
    case "ENVIANDO": {
      const edad = ctx.ahora().getTime() - (abierto?.iniciadoEn.getTime() ?? 0);
      if (!abierto || edad < (ctx.abandonoMs ?? ABANDONO_MS)) return conExtra(ctx, org, id, { motivo: "EN_PROCESO" });
      // Un intento ENVIANDO que nunca terminó: el proceso se cayó. No se sabe si llegó a ARCA, así que se concilia.
      await marcarIncierto(ctx, org, id, abierto.id, { causa: "intento abandonado (el proceso no registró respuesta)" });
      return conciliar(ctx, org, id);
    }
    default:
      return conExtra(ctx, org, id, {}); // BORRADOR, AUTORIZADO, RECHAZADO, REVISION_REQUERIDA
  }
}

async function enviar(ctx: Contexto, org: string, fila: ComprobanteFila, emisor: EmisorFila): Promise<ResultadoEmision> {
  let gw: ArcaGateway;
  try {
    gw = await ctx.gateway(emisor);
  } catch (e) {
    return pospuesto(ctx, org, fila.id, "ARCA_NO_DISPONIBLE", mensaje(e));
  }

  const max = ctx.maxPreflight ?? MAX_PREFLIGHT;
  for (let pasada = 1; pasada <= max; pasada++) {
    let ultimoArca: number;
    try {
      ultimoArca = await gw.ultimoAutorizado(fila.puntoVenta, fila.tipoComprobante);
    } catch (e) {
      return pospuesto(ctx, org, fila.id, "ARCA_NO_DISPONIBLE", mensaje(e));
    }

    let reserva: Reserva;
    try {
      reserva = await reservar(ctx, org, fila.id, ultimoArca, pasada === max);
    } catch (e) {
      // Ya hay un intento abierto en esta secuencia (ENVIANDO o INCIERTO): se espera su turno.
      if (violacionUnica(e, /intentos_secuencia_abierta_uk/)) return pospuesto(ctx, org, fila.id, "SECUENCIA_OCUPADA");
      throw e;
    }
    if (reserva.tipo === "terminado") return leerResultado(ctx, org, fila.id);
    if (reserva.tipo === "ocupada") return pospuesto(ctx, org, fila.id, "SECUENCIA_OCUPADA");
    if (reserva.tipo === "reintentar") continue;

    let respuesta: CaeResult | undefined;
    let falla: unknown;
    try {
      respuesta = await gw.solicitarCae(reserva.solicitud);
    } catch (e) {
      falla = e;
    }
    return registrarRespuesta(ctx, org, fila.id, reserva, respuesta, falla);
  }
  return leerResultado(ctx, org, fila.id);
}

/**
 * Reserva el número y deja el intento ENVIANDO en la base ANTES de hablar con ARCA. El último número que informa ARCA es la
 * fuente de verdad; si no coincide con el de la base, o la secuencia está bloqueada, hace falta una persona.
 */
async function reservar(ctx: Contexto, org: string, id: string, ultimoArca: number, ultimaPasada: boolean): Promise<Reserva> {
  return ctx.transaccion(org, async (tx): Promise<Reserva> => {
    const fila = await cargarFila(tx, org, id);
    if (fila.estado !== "PENDIENTE") return { tipo: "terminado" }; // otro proceso lo movió mientras tanto

    // Secuencia nueva: se adopta el último número de ARCA. Existente: se bloquea la fila para serializar.
    await tx
      .insert(secuenciasFiscales)
      .values({ organizacionId: org, emisorId: fila.emisorId, puntoVenta: fila.puntoVenta, tipoComprobante: fila.tipoComprobante, ultimoNumeroAutorizado: ultimoArca })
      .onConflictDoNothing();
    const [seq] = await tx
      .select()
      .from(secuenciasFiscales)
      .where(and(eq(secuenciasFiscales.organizacionId, org), eq(secuenciasFiscales.emisorId, fila.emisorId), eq(secuenciasFiscales.puntoVenta, fila.puntoVenta), eq(secuenciasFiscales.tipoComprobante, fila.tipoComprobante)))
      .for("update");
    if (!seq) throw new Error("No se pudo obtener la secuencia fiscal");

    if (seq.bloqueada) {
      await pasar(tx, org, id, "REVISION_REQUERIDA");
      await evento(tx, org, id, "REVISION_REQUERIDA", { motivo: `Secuencia bloqueada: ${seq.motivoBloqueo ?? "sin motivo registrado"}` });
      return { tipo: "terminado" };
    }
    // Un intento abierto (ENVIANDO o INCIERTO) tiene prioridad sobre cualquier comparación de números: si quedó un
    // envío incierto que ARCA sí procesó, ARCA va a informar un número más alto que la base y eso NO es una
    // inconsistencia, es esa conciliación pendiente. Este comprobante espera su turno.
    const [enCurso] = await tx
      .select({ id: intentosFiscales.id })
      .from(intentosFiscales)
      .where(and(eq(intentosFiscales.organizacionId, org), eq(intentosFiscales.emisorId, fila.emisorId), eq(intentosFiscales.puntoVenta, fila.puntoVenta), eq(intentosFiscales.tipoComprobante, fila.tipoComprobante), inArray(intentosFiscales.estado, ["ENVIANDO", "INCIERTO"])))
      .limit(1);
    if (enCurso) return { tipo: "ocupada" };
    if (seq.ultimoNumeroAutorizado !== ultimoArca) {
      // Puede ser una emisión nuestra que terminó entre la consulta a ARCA y este bloqueo: se vuelve a consultar.
      if (!ultimaPasada) return { tipo: "reintentar" };
      const motivo = `ARCA informa como último autorizado el ${ultimoArca} y la base tiene el ${seq.ultimoNumeroAutorizado}`;
      await tx.update(secuenciasFiscales).set({ bloqueada: true, motivoBloqueo: motivo }).where(eq(secuenciasFiscales.id, seq.id));
      await pasar(tx, org, id, "REVISION_REQUERIDA");
      await evento(tx, org, id, "SECUENCIA_BLOQUEADA", { motivo, ultimoArca, ultimoLocal: seq.ultimoNumeroAutorizado });
      return { tipo: "terminado" };
    }

    const numero = ultimoArca + 1;
    const solicitud = aSolicitudArca(await cargarContenido(tx, org, fila), numero);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`coalesce(max(${intentosFiscales.numeroIntento}), 0)::int` })
      .from(intentosFiscales)
      .where(and(eq(intentosFiscales.comprobanteId, id), eq(intentosFiscales.organizacionId, org)));
    // Si hay otro intento abierto en la secuencia, este insert viola intentos_secuencia_abierta_uk y se revierte todo.
    const [intento] = await tx
      .insert(intentosFiscales)
      .values({
        organizacionId: org,
        comprobanteId: id,
        solicitudId: (await solicitudActiva(tx, org, id)).id,
        emisorId: fila.emisorId,
        puntoVenta: fila.puntoVenta,
        tipoComprobante: fila.tipoComprobante,
        numeroCandidato: numero,
        numeroIntento: n + 1,
        payloadEnviado: solicitud, // sin Token ni Sign
        iniciadoEn: ctx.ahora(),
      })
      .returning();
    await pasar(tx, org, id, "ENVIANDO");
    await evento(tx, org, id, "INTENTO_INICIADO", { intentoId: intento!.id, numero, numeroIntento: n + 1 });
    return { tipo: "reservado", intentoId: intento!.id, numero, solicitud };
  });
}

async function solicitudActiva(tx: Tx, org: string, comprobanteId: string) {
  const [s] = await tx
    .select()
    .from(solicitudesEmision)
    .where(and(eq(solicitudesEmision.comprobanteId, comprobanteId), eq(solicitudesEmision.organizacionId, org), eq(solicitudesEmision.estado, "activa")))
    .limit(1);
  if (!s) throw new EstadoInvalido(`El comprobante ${comprobanteId} no tiene una solicitud de emisión activa`);
  return s;
}

// ---------------------------------------------------------------------------------------------
// Qué hacer con la respuesta de ARCA
// ---------------------------------------------------------------------------------------------
async function registrarRespuesta(
  ctx: Contexto,
  org: string,
  id: string,
  reserva: Reservado,
  r: CaeResult | undefined,
  falla: unknown,
): Promise<ResultadoEmision> {
  // Validación local del cliente (assertComprobante): no salió nada hacia ARCA y el contenido está congelado.
  if (falla instanceof ArcaValidationError) {
    return rechazar(ctx, org, id, reserva.intentoId, { errores: [{ code: 0, msg: `Validación local: ${falla.message}` }] });
  }
  // Timeout, caída, Fault, respuesta ilegible, error 5xx de infraestructura o cualquier cosa inesperada: NO se sabe si
  // ARCA autorizó. Jamás se reenvía a ciegas: se registra como incierto y se concilia.
  if (falla !== undefined || r === undefined || r.uncertain) {
    await marcarIncierto(ctx, org, id, reserva.intentoId, {
      causa: falla !== undefined ? mensaje(falla) : "ARCA respondió con un error de infraestructura",
      errores: r?.errors,
      respuesta: r,
    });
    return conciliar(ctx, org, id);
  }

  if (r.resultado === "A") {
    const cbte = Number(r.cbteDesde);
    if (!r.cae || !/^\d{14}$/.test(r.cae) || !r.caeFchVto || !/^\d{8}$/.test(r.caeFchVto) || cbte !== reserva.numero) {
      return revisionTrasEnvio(ctx, org, id, reserva.intentoId, "ARCA aprobó pero la respuesta es inconsistente (CAE, vencimiento o número)", r);
    }
    await ctx.transaccion(org, async (tx) => {
      const fila = await cargarFila(tx, org, id);
      const intento = await intentoDe(tx, org, reserva.intentoId);
      await registrarAutorizacion(tx, ctx, org, fila, intento, { cae: r.cae!, caeFchVto: r.caeFchVto!, fchProceso: r.fchProceso, observaciones: r.observaciones, respuesta: r }, "ENVIO");
    });
    return despuesDeAutorizar(ctx, org, id);
  }
  if (r.resultado === "R") return rechazar(ctx, org, id, reserva.intentoId, { observaciones: r.observaciones, errores: r.errors, respuesta: r });
  if (r.resultado === null) {
    if (r.errors.length > 0 && r.errors.every((e) => esErrorTecnico(e.code))) return noProcesado(ctx, org, id, reserva.intentoId, r);
    // Error de cabecera que ARCA atribuye al pedido (punto de venta no habilitado, tipo desconocido...): no tiene arreglo.
    return rechazar(ctx, org, id, reserva.intentoId, { errores: r.errors, respuesta: r });
  }
  return revisionTrasEnvio(ctx, org, id, reserva.intentoId, `ARCA devolvió un resultado inesperado (${r.resultado})`, r);
}

async function intentoDe(tx: Tx, org: string, intentoId: string): Promise<IntentoFila> {
  const [i] = await tx.select().from(intentosFiscales).where(and(eq(intentosFiscales.id, intentoId), eq(intentosFiscales.organizacionId, org))).limit(1);
  if (!i) throw new Error(`No existe el intento ${intentoId}`);
  return i;
}

/** El único lugar donde un comprobante pasa a AUTORIZADO: intento, autorización, comprobante y secuencia en una transacción. */
async function registrarAutorizacion(
  tx: Tx,
  ctx: Contexto,
  org: string,
  fila: ComprobanteFila,
  intento: IntentoFila,
  d: { cae: string; caeFchVto: string; fchProceso?: string; observaciones: CodeMsg[]; respuesta: unknown },
  origen: "ENVIO" | "CONCILIACION",
) {
  await tx
    .update(intentosFiscales)
    .set({ estado: "AUTORIZADO", respuesta: d.respuesta, observaciones: d.observaciones, finalizadoEn: ctx.ahora() })
    .where(eq(intentosFiscales.id, intento.id));
  await tx.insert(autorizaciones).values({
    organizacionId: org,
    comprobanteId: fila.id,
    intentoId: intento.id,
    emisorId: fila.emisorId,
    puntoVenta: fila.puntoVenta,
    tipoComprobante: fila.tipoComprobante,
    numero: intento.numeroCandidato,
    cae: d.cae,
    caeVencimiento: deYyyymmdd(d.caeFchVto),
    resultado: "A",
    fechaProceso: deFchProceso(d.fchProceso),
    observaciones: d.observaciones,
    respuestaCruda: d.respuesta,
  });
  await pasar(tx, org, fila.id, "AUTORIZADO");
  await tx
    .update(secuenciasFiscales)
    .set({ ultimoNumeroAutorizado: intento.numeroCandidato })
    .where(and(eq(secuenciasFiscales.organizacionId, org), eq(secuenciasFiscales.emisorId, fila.emisorId), eq(secuenciasFiscales.puntoVenta, fila.puntoVenta), eq(secuenciasFiscales.tipoComprobante, fila.tipoComprobante)));
  await tx
    .update(solicitudesEmision)
    .set({ estado: "completada" })
    .where(and(eq(solicitudesEmision.comprobanteId, fila.id), eq(solicitudesEmision.organizacionId, org), eq(solicitudesEmision.estado, "activa")));
  await evento(tx, org, fila.id, origen === "ENVIO" ? "ARCA_AUTORIZO" : "CONCILIADO_AUTORIZADO", {
    intentoId: intento.id,
    numero: intento.numeroCandidato,
    cae: d.cae,
    observaciones: d.observaciones,
  });
}

/** El PDF es posterior y secundario: si falla, lo fiscal ya está firme. */
async function despuesDeAutorizar(ctx: Contexto, org: string, id: string): Promise<ResultadoEmision> {
  await generarDocumento(ctx, org, id); // captura sus propios errores y los deja registrados
  return leerResultado(ctx, org, id);
}

async function rechazar(
  ctx: Contexto,
  org: string,
  id: string,
  intentoId: string,
  d: { observaciones?: CodeMsg[]; errores?: CodeMsg[]; respuesta?: unknown },
): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => {
    await tx
      .update(intentosFiscales)
      .set({ estado: "RECHAZADO", observaciones: d.observaciones ?? [], errores: d.errores ?? [], respuesta: d.respuesta ?? null, finalizadoEn: ctx.ahora() })
      .where(eq(intentosFiscales.id, intentoId));
    await pasar(tx, org, id, "RECHAZADO");
    await tx
      .update(solicitudesEmision)
      .set({ estado: "completada" })
      .where(and(eq(solicitudesEmision.comprobanteId, id), eq(solicitudesEmision.organizacionId, org), eq(solicitudesEmision.estado, "activa")));
    await evento(tx, org, id, "ARCA_RECHAZO", { intentoId, observaciones: d.observaciones, errores: d.errores });
    return resultadoDe(tx, org, await cargarFila(tx, org, id));
  });
}

/** ARCA no procesó nada por un problema de acceso/servicio: el intento se descarta y el comprobante queda para reintentar. */
async function noProcesado(ctx: Contexto, org: string, id: string, intentoId: string, r: CaeResult): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => {
    // ENVIANDO -> INCIERTO -> DESCARTADO: la base no admite saltar directo, y así queda el rastro completo.
    await tx.update(intentosFiscales).set({ estado: "INCIERTO", errores: r.errors, respuesta: r }).where(eq(intentosFiscales.id, intentoId));
    await tx.update(intentosFiscales).set({ estado: "DESCARTADO", finalizadoEn: ctx.ahora() }).where(eq(intentosFiscales.id, intentoId));
    await pasar(tx, org, id, "PENDIENTE");
    await evento(tx, org, id, "ENVIO_NO_PROCESADO", { intentoId, errores: r.errors });
    return resultadoDe(tx, org, await cargarFila(tx, org, id), { motivo: "ERROR_TECNICO_ARCA", errores: r.errors });
  });
}

async function marcarIncierto(
  ctx: Contexto,
  org: string,
  id: string,
  intentoId: string,
  d: { causa: string; errores?: CodeMsg[]; respuesta?: unknown },
): Promise<void> {
  await ctx.transaccion(org, async (tx) => {
    await tx.update(intentosFiscales).set({ estado: "INCIERTO", errores: d.errores ?? [], respuesta: d.respuesta ?? null }).where(eq(intentosFiscales.id, intentoId));
    await pasar(tx, org, id, "RESULTADO_INCIERTO");
    await evento(tx, org, id, "RESULTADO_INCIERTO", { intentoId, causa: d.causa });
  });
}

/** El intento queda INCIERTO (sigue bloqueando la secuencia) y el comprobante pasa a una persona. */
async function revisionTrasEnvio(ctx: Contexto, org: string, id: string, intentoId: string, motivo: string, respuesta: unknown): Promise<ResultadoEmision> {
  return ctx.transaccion(org, async (tx) => {
    await tx.update(intentosFiscales).set({ estado: "INCIERTO", respuesta }).where(eq(intentosFiscales.id, intentoId));
    await pasar(tx, org, id, "REVISION_REQUERIDA");
    await evento(tx, org, id, "REVISION_REQUERIDA", { intentoId, motivo });
    return resultadoDe(tx, org, await cargarFila(tx, org, id));
  });
}

// ---------------------------------------------------------------------------------------------
// Conciliación
// ---------------------------------------------------------------------------------------------
/** Diferencias entre lo que enviamos y lo que ARCA tiene registrado en ese número. Vacío = es nuestro comprobante. */
function diferencias(enviado: ComprobanteInput, ya: ComprobanteConsultado): string[] {
  const d: string[] = [];
  const dinero = (a: string | undefined, b: string) => {
    try {
      return a !== undefined && toCents(a, "x") === toCents(b, "x");
    } catch {
      return false;
    }
  };
  const mismoNumero = (a: string | undefined, b: string) => {
    try {
      return a !== undefined && BigInt(a) === BigInt(b);
    } catch {
      return false;
    }
  };
  if (!dinero(ya.impTotal, enviado.impTotal)) d.push(`ImpTotal: ARCA ${ya.impTotal} vs enviado ${enviado.impTotal}`);
  if (!mismoNumero(ya.docTipo, String(enviado.docTipo))) d.push(`DocTipo: ARCA ${ya.docTipo} vs enviado ${enviado.docTipo}`);
  if (!mismoNumero(ya.docNro, enviado.docNro)) d.push(`DocNro: ARCA ${ya.docNro} vs enviado ${enviado.docNro}`);
  if (enviado.cbteFch && ya.cbteFch !== enviado.cbteFch) d.push(`CbteFch: ARCA ${ya.cbteFch} vs enviado ${enviado.cbteFch}`);
  if (!mismoNumero(ya.concepto, String(enviado.concepto))) d.push(`Concepto: ARCA ${ya.concepto} vs enviado ${enviado.concepto}`);
  return d;
}

/**
 * Resuelve un resultado incierto preguntándole a ARCA qué tiene en ese número:
 *  · lo tiene y es nuestro  -> se registra como autorizado (con el CAE de ARCA);
 *  · no lo tiene            -> se descarta el intento y el comprobante vuelve a PENDIENTE para reenviar;
 *  · tiene algo distinto    -> revisión humana (alguien más usó el número);
 *  · no se pudo consultar   -> sigue incierto y la secuencia sigue bloqueada.
 */
export async function conciliar(ctx: Contexto, org: string, id: string): Promise<ResultadoEmision> {
  const { fila, emisor, abierto } = await ctx.transaccion(org, (tx) => leerSnapshot(tx, org, id));
  if (fila.estado !== "RESULTADO_INCIERTO" || !abierto || abierto.estado !== "INCIERTO") return conExtra(ctx, org, id, {});

  let gw: ArcaGateway;
  let ya: ComprobanteConsultado | null;
  try {
    gw = await ctx.gateway(emisor);
    ya = await gw.consultar(fila.tipoComprobante, fila.puntoVenta, abierto.numeroCandidato);
  } catch (e) {
    return conExtra(ctx, org, id, { motivo: "ARCA_NO_DISPONIBLE", detalle: mensaje(e), numero: abierto.numeroCandidato, intentoId: abierto.id });
  }

  if (ya === null) {
    // Un "no existe" justo después de un timeout puede ser una carrera: se respeta una gracia antes de descartar.
    if (ctx.ahora().getTime() - abierto.iniciadoEn.getTime() < (ctx.graciaConciliacionMs ?? 0)) {
      return conExtra(ctx, org, id, { motivo: "CONCILIACION_PREMATURA", numero: abierto.numeroCandidato, intentoId: abierto.id });
    }
    return ctx.transaccion(org, async (tx) => {
      await tx.update(intentosFiscales).set({ estado: "DESCARTADO", finalizadoEn: ctx.ahora() }).where(eq(intentosFiscales.id, abierto.id));
      await pasar(tx, org, id, "PENDIENTE");
      await evento(tx, org, id, "INTENTO_DESCARTADO", { intentoId: abierto.id, numero: abierto.numeroCandidato, motivo: "ARCA no tiene ese comprobante" });
      return resultadoDe(tx, org, await cargarFila(tx, org, id), { motivo: "INTENTO_DESCARTADO", numero: abierto.numeroCandidato });
    });
  }

  const enviado = abierto.payloadEnviado as ComprobanteInput;
  const difs = diferencias(enviado, ya);
  if (ya.resultado === "A" && ya.cae && /^\d{14}$/.test(ya.cae) && ya.caeFchVto && /^\d{8}$/.test(ya.caeFchVto) && difs.length === 0) {
    await ctx.transaccion(org, async (tx) => {
      const f = await cargarFila(tx, org, id);
      await registrarAutorizacion(
        tx, ctx, org, f, await intentoDe(tx, org, abierto.id),
        { cae: ya!.cae!, caeFchVto: ya!.caeFchVto!, fchProceso: ya!.fchProceso, observaciones: ya!.observaciones, respuesta: { conciliacion: true, consultado: ya!.raw } },
        "CONCILIACION",
      );
    });
    return despuesDeAutorizar(ctx, org, id);
  }

  const motivo = difs.length ? `ARCA tiene en el número ${abierto.numeroCandidato} un comprobante distinto: ${difs.join("; ")}` : `ARCA tiene el comprobante ${abierto.numeroCandidato} con resultado ${ya.resultado ?? "desconocido"}`;
  return ctx.transaccion(org, async (tx) => {
    await pasar(tx, org, id, "REVISION_REQUERIDA");
    await evento(tx, org, id, "REVISION_REQUERIDA", { intentoId: abierto.id, motivo, diferencias: difs });
    return resultadoDe(tx, org, await cargarFila(tx, org, id));
  });
}

// ---------------------------------------------------------------------------------------------
// Revisión humana y procesamiento de pendientes
// ---------------------------------------------------------------------------------------------
/**
 * Cierra una REVISION_REQUERIDA después de que una persona verificó qué pasó en ARCA.
 *  · REINTENTAR: se descarta el intento abierto y el comprobante vuelve a PENDIENTE. NO desbloquea la secuencia: si su
 *    número está desfasado respecto de ARCA hay que llamar antes a `sincronizarSecuencia`.
 *  · RECHAZAR: el comprobante queda RECHAZADO (se corrige con una versión nueva).
 */
export async function resolverRevision(
  ctx: Contexto,
  p: { org: string; comprobanteId: string; decision: "REINTENTAR" | "RECHAZAR"; actor: string; motivo: string },
): Promise<ResultadoEmision> {
  return ctx.transaccion(p.org, async (tx) => {
    const fila = await cargarFila(tx, p.org, p.comprobanteId);
    if (fila.estado !== "REVISION_REQUERIDA") throw new EstadoInvalido(`El comprobante está ${fila.estado}, no REVISION_REQUERIDA`);
    const [abierto] = await tx
      .select()
      .from(intentosFiscales)
      .where(and(eq(intentosFiscales.comprobanteId, fila.id), eq(intentosFiscales.organizacionId, p.org), eq(intentosFiscales.estado, "INCIERTO")))
      .limit(1);
    if (p.decision === "REINTENTAR") {
      if (abierto) await tx.update(intentosFiscales).set({ estado: "DESCARTADO", finalizadoEn: ctx.ahora() }).where(eq(intentosFiscales.id, abierto.id));
      await pasar(tx, p.org, fila.id, "PENDIENTE");
    } else {
      if (abierto) await tx.update(intentosFiscales).set({ estado: "RECHAZADO", finalizadoEn: ctx.ahora() }).where(eq(intentosFiscales.id, abierto.id));
      await pasar(tx, p.org, fila.id, "RECHAZADO");
      await tx
        .update(solicitudesEmision)
        .set({ estado: "completada" })
        .where(and(eq(solicitudesEmision.comprobanteId, fila.id), eq(solicitudesEmision.organizacionId, p.org), eq(solicitudesEmision.estado, "activa")));
    }
    await evento(tx, p.org, fila.id, "REVISION_RESUELTA", { decision: p.decision, motivo: p.motivo }, p.actor);
    return resultadoDe(tx, p.org, await cargarFila(tx, p.org, fila.id));
  });
}

/**
 * Alinea el último número de una secuencia con el que informa ARCA y la desbloquea. Se usa después de que una persona
 * verificó que los números intermedios los emitió otro sistema. Solo avanza: la base prohíbe que una secuencia retroceda,
 * y si ARCA informa un número MENOR que la base eso es una anomalía que hay que investigar, no "sincronizar".
 */
export async function sincronizarSecuencia(
  ctx: Contexto,
  p: { org: string; emisorId: string; puntoVenta: number; tipoComprobante: number },
): Promise<{ ultimoAnterior: number; ultimoNuevo: number }> {
  const emisor = await ctx.transaccion(p.org, async (tx) => {
    const [e] = await tx.select().from(emisores).where(and(eq(emisores.id, p.emisorId), eq(emisores.organizacionId, p.org))).limit(1);
    if (!e) throw new EstadoInvalido(`No existe el emisor ${p.emisorId}`);
    return e;
  });
  const ultimoArca = await (await ctx.gateway(emisor)).ultimoAutorizado(p.puntoVenta, p.tipoComprobante);
  return ctx.transaccion(p.org, async (tx) => {
    const donde = and(eq(secuenciasFiscales.organizacionId, p.org), eq(secuenciasFiscales.emisorId, p.emisorId), eq(secuenciasFiscales.puntoVenta, p.puntoVenta), eq(secuenciasFiscales.tipoComprobante, p.tipoComprobante));
    await tx
      .insert(secuenciasFiscales)
      .values({ organizacionId: p.org, emisorId: p.emisorId, puntoVenta: p.puntoVenta, tipoComprobante: p.tipoComprobante, ultimoNumeroAutorizado: ultimoArca })
      .onConflictDoNothing();
    const [seq] = await tx.select().from(secuenciasFiscales).where(donde).for("update");
    if (ultimoArca < seq!.ultimoNumeroAutorizado) {
      throw new EstadoInvalido(`ARCA informa el ${ultimoArca} pero la base ya tiene el ${seq!.ultimoNumeroAutorizado}: la secuencia no puede retroceder, hay que investigar`);
    }
    await tx.update(secuenciasFiscales).set({ ultimoNumeroAutorizado: ultimoArca, bloqueada: false, motivoBloqueo: null }).where(donde);
    return { ultimoAnterior: seq!.ultimoNumeroAutorizado, ultimoNuevo: ultimoArca };
  });
}

/** Lo que correría un worker: retoma, en orden, lo que quedó pendiente, enviando o incierto. */
export async function procesarPendientes(ctx: Contexto, org: string, limite = 20): Promise<ResultadoEmision[]> {
  const ids = await ctx.transaccion(org, (tx) =>
    tx
      .select({ id: comprobantes.id })
      .from(comprobantes)
      .where(and(eq(comprobantes.organizacionId, org), inArray(comprobantes.estado, ["PENDIENTE", "ENVIANDO", "RESULTADO_INCIERTO"])))
      .orderBy(asc(comprobantes.creadoEn))
      .limit(limite),
  );
  const out: ResultadoEmision[] = [];
  for (const { id } of ids) out.push(await continuarEmision(ctx, org, id));
  return out;
}
