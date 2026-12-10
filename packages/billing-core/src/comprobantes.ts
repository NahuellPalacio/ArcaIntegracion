import { assertComprobante } from "@nahuellpalacio/arca";
import {
  comprobanteAsociados,
  comprobanteIva,
  comprobanteLineas,
  comprobanteTributos,
  comprobantes,
  emisores,
  eventosComprobante,
} from "@nahuellpalacio/billing-db";
import { and, asc, eq } from "drizzle-orm";
import { aPayload, aSolicitudArca, type ContenidoComprobante, type PayloadCongelado } from "./contenido";
import { ComprobanteInexistente, EmisorInexistente, type Contexto, type Tx } from "./tipos";
import { canonico, sha256 } from "./util";

export type ComprobanteFila = typeof comprobantes.$inferSelect;
export type DatosBorrador = ContenidoComprobante & { creadoPor: string };

/** Registra un hecho en la bitácora (solo agregado). */
export async function evento(tx: Tx, org: string, comprobanteId: string, tipo: string, detalle: object = {}, actor?: string) {
  await tx.insert(eventosComprobante).values({ organizacionId: org, comprobanteId, tipo, detalle, actor });
}

/** Hash del contenido: es lo que ata una clave de idempotencia a un comprobante concreto. */
export function hashContenido(c: ContenidoComprobante): string {
  return sha256(canonico(c));
}

/**
 * Crea un comprobante en BORRADOR con todo su detalle. Antes de escribir nada verifica lo que ARCA va a exigir
 * (importes, IVA, tributos, fechas de servicio), así un borrador imposible de autorizar no llega a existir.
 */
export async function crearBorrador(ctx: Contexto, org: string, d: DatosBorrador): Promise<ComprobanteFila> {
  const { creadoPor, ...c } = d;
  assertComprobante(aSolicitudArca(c, 1)); // ArcaValidationError si el contenido es inválido

  return ctx.transaccion(org, async (tx) => {
    const [emisor] = await tx.select({ id: emisores.id }).from(emisores).where(and(eq(emisores.id, c.emisorId), eq(emisores.organizacionId, org))).limit(1);
    if (!emisor) throw new EmisorInexistente(c.emisorId);
    const [fila] = await tx
      .insert(comprobantes)
      .values({
        organizacionId: org,
        emisorId: c.emisorId,
        puntoVenta: c.puntoVenta,
        tipoComprobante: c.tipoComprobante,
        concepto: c.concepto,
        referenciaComercial: c.referenciaComercial,
        docTipo: c.receptor.docTipo,
        docNro: c.receptor.docNro,
        receptorNombre: c.receptor.nombre,
        condicionIvaReceptorId: c.receptor.condicionIvaId,
        fechaComprobante: c.fechaComprobante,
        fechaServicioDesde: c.fechaServicioDesde,
        fechaServicioHasta: c.fechaServicioHasta,
        fechaVtoPago: c.fechaVtoPago,
        moneda: c.moneda,
        cotizacion: c.cotizacion,
        impTotal: c.impTotal,
        impTotConc: c.impTotConc,
        impNeto: c.impNeto,
        impOpEx: c.impOpEx,
        impTrib: c.impTrib,
        impIva: c.impIva,
        payloadCongelado: aPayload(c),
        hashContenido: hashContenido(c),
        creadoPor,
      })
      .returning();
    const id = fila!.id;

    if (c.lineas.length)
      await tx.insert(comprobanteLineas).values(
        c.lineas.map((l, i) => ({
          organizacionId: org,
          comprobanteId: id,
          orden: i + 1,
          descripcion: l.descripcion,
          cantidad: l.cantidad,
          precioUnitario: l.precioUnitario,
          alicuotaIvaId: l.alicuotaIvaId,
          importe: l.importe,
        })),
      );
    if (c.iva.length)
      await tx.insert(comprobanteIva).values(c.iva.map((i) => ({ organizacionId: org, comprobanteId: id, alicuotaId: i.alicuotaId, baseImp: i.baseImp, importe: i.importe })));
    if (c.tributos.length)
      await tx.insert(comprobanteTributos).values(
        c.tributos.map((t) => ({ organizacionId: org, comprobanteId: id, tributoId: t.tributoId, descripcion: t.descripcion, baseImp: t.baseImp, alicuota: t.alicuota, importe: t.importe })),
      );
    if (c.asociados.length)
      await tx.insert(comprobanteAsociados).values(
        c.asociados.map((a) => ({ organizacionId: org, comprobanteId: id, tipo: a.tipo, puntoVenta: a.puntoVenta, numero: a.numero, cuit: a.cuit, fecha: a.fecha })),
      );
    await evento(tx, org, id, "BORRADOR_CREADO", { tipoComprobante: c.tipoComprobante }, creadoPor);
    return fila!;
  });
}

export async function cargarFila(tx: Tx, org: string, id: string): Promise<ComprobanteFila> {
  const [f] = await tx
    .select()
    .from(comprobantes)
    .where(and(eq(comprobantes.id, id), eq(comprobantes.organizacionId, org)))
    .limit(1);
  if (!f) throw new ComprobanteInexistente(id);
  return f;
}

/** Reconstruye el contenido desde la base (columnas fiscales + detalle + payload congelado). */
export async function cargarContenido(tx: Tx, org: string, fila: ComprobanteFila): Promise<ContenidoComprobante> {
  const iva = await tx
    .select()
    .from(comprobanteIva)
    .where(and(eq(comprobanteIva.organizacionId, org), eq(comprobanteIva.comprobanteId, fila.id)))
    .orderBy(asc(comprobanteIva.alicuotaId));
  const tributos = await tx
    .select()
    .from(comprobanteTributos)
    .where(and(eq(comprobanteTributos.organizacionId, org), eq(comprobanteTributos.comprobanteId, fila.id)))
    .orderBy(asc(comprobanteTributos.tributoId), asc(comprobanteTributos.descripcion), asc(comprobanteTributos.importe));
  const asociados = await tx
    .select()
    .from(comprobanteAsociados)
    .where(and(eq(comprobanteAsociados.organizacionId, org), eq(comprobanteAsociados.comprobanteId, fila.id)))
    .orderBy(asc(comprobanteAsociados.tipo), asc(comprobanteAsociados.puntoVenta), asc(comprobanteAsociados.numero));
  const p = fila.payloadCongelado as PayloadCongelado;
  return {
    emisorId: fila.emisorId,
    puntoVenta: fila.puntoVenta,
    tipoComprobante: fila.tipoComprobante,
    concepto: fila.concepto as 1 | 2 | 3,
    referenciaComercial: fila.referenciaComercial ?? undefined,
    receptor: {
      docTipo: fila.docTipo,
      docNro: fila.docNro,
      nombre: fila.receptorNombre ?? undefined,
      domicilio: p.receptor?.domicilio,
      condicionIvaId: fila.condicionIvaReceptorId,
    },
    fechaComprobante: fila.fechaComprobante,
    fechaServicioDesde: fila.fechaServicioDesde ?? undefined,
    fechaServicioHasta: fila.fechaServicioHasta ?? undefined,
    fechaVtoPago: fila.fechaVtoPago ?? undefined,
    moneda: fila.moneda,
    cotizacion: fila.cotizacion,
    impTotal: fila.impTotal,
    impTotConc: fila.impTotConc,
    impNeto: fila.impNeto,
    impOpEx: fila.impOpEx,
    impTrib: fila.impTrib,
    impIva: fila.impIva,
    lineas: p.lineas,
    iva: iva.map((i) => ({ alicuotaId: i.alicuotaId, baseImp: i.baseImp, importe: i.importe })),
    tributos: tributos.map((t) => ({ tributoId: t.tributoId, descripcion: t.descripcion ?? undefined, baseImp: t.baseImp, alicuota: t.alicuota, importe: t.importe })),
    asociados: asociados.map((a) => ({ tipo: a.tipo, puntoVenta: a.puntoVenta, numero: a.numero, cuit: a.cuit ?? undefined, fecha: a.fecha ?? undefined })),
    condicionVenta: p.condicionVenta,
    observaciones: p.observaciones,
    fce: p.fce,
    otrosImpuestosNacionalesIndirectos: p.otrosImpuestosNacionalesIndirectos,
  };
}
