import type { ComprobanteInput } from "@nahuellpalacio/arca";
import type { AsociadoPdf, IvaPdf, LineaPdf, PdfInput, TributoPdf } from "@nahuellpalacio/billing-pdf";
import type { EmisorFila } from "./tipos";
import { aYyyymmdd } from "./util";

/**
 * El comprobante tal como se carga y se congela, en una sola forma. De acá salen el pedido a ARCA y el PDF,
 * y es lo que se hashea. Los nombres siguen los de las columnas de `@nahuellpalacio/billing-db`.
 */
export interface ContenidoComprobante {
  emisorId: string;
  puntoVenta: number;
  tipoComprobante: number;
  concepto: 1 | 2 | 3;
  referenciaComercial?: string;
  receptor: { docTipo: number; docNro: string; nombre?: string; domicilio?: string; condicionIvaId: number };
  /** YYYY-MM-DD */
  fechaComprobante: string;
  fechaServicioDesde?: string;
  fechaServicioHasta?: string;
  fechaVtoPago?: string;
  moneda: string;
  cotizacion: string;
  impTotal: string;
  impTotConc: string;
  impNeto: string;
  impOpEx: string;
  impTrib: string;
  impIva: string;
  /** Detalle comercial completo (código, unidad, bonificación...): lo que se imprime. WSFEv1 no recibe ítems. */
  lineas: LineaPdf[];
  iva: IvaPdf[];
  tributos: TributoPdf[];
  asociados: Array<AsociadoPdf & { cuit?: string }>;
  condicionVenta?: string;
  observaciones?: string;
  /** Factura de Crédito Electrónica MiPyME: el CBU viaja a ARCA como opcional 2101; el alias solo se imprime. */
  fce?: { cbu: string; alias?: string };
  otrosImpuestosNacionalesIndirectos?: string;
}

/** Lo que va en `comprobantes.payload_congelado`: lo que no tiene columna propia. */
export interface PayloadCongelado {
  version: 1;
  receptor: { nombre?: string; domicilio?: string };
  condicionVenta?: string;
  observaciones?: string;
  fce?: { cbu: string; alias?: string };
  otrosImpuestosNacionalesIndirectos?: string;
  lineas: LineaPdf[];
}

export function aPayload(c: ContenidoComprobante): PayloadCongelado {
  return {
    version: 1,
    receptor: { nombre: c.receptor.nombre, domicilio: c.receptor.domicilio },
    condicionVenta: c.condicionVenta,
    observaciones: c.observaciones,
    fce: c.fce,
    otrosImpuestosNacionalesIndirectos: c.otrosImpuestosNacionalesIndirectos,
    lineas: c.lineas,
  };
}

const opt = <T, R>(v: T | undefined, f: (x: T) => R): R | undefined => (v === undefined ? undefined : f(v));

/** El FECAEDetRequest para un número dado. WSFEv1 recibe un comprobante por request. */
export function aSolicitudArca(c: ContenidoComprobante, numero: number): ComprobanteInput {
  return {
    ptoVta: c.puntoVenta,
    cbteTipo: c.tipoComprobante,
    concepto: c.concepto,
    docTipo: c.receptor.docTipo,
    docNro: c.receptor.docNro,
    cbteNro: numero,
    cbteFch: aYyyymmdd(c.fechaComprobante),
    impTotal: c.impTotal,
    impTotConc: c.impTotConc,
    impNeto: c.impNeto,
    impOpEx: c.impOpEx,
    impTrib: c.impTrib,
    impIVA: c.impIva,
    fchServDesde: opt(c.fechaServicioDesde, aYyyymmdd),
    fchServHasta: opt(c.fechaServicioHasta, aYyyymmdd),
    fchVtoPago: opt(c.fechaVtoPago, aYyyymmdd),
    monId: c.moneda,
    monCotiz: c.cotizacion,
    condicionIvaReceptorId: c.receptor.condicionIvaId,
    cbtesAsoc: c.asociados.length
      ? c.asociados.map((a) => ({ tipo: a.tipo, ptoVta: a.puntoVenta, nro: a.numero, cuit: a.cuit, cbteFch: opt(a.fecha, aYyyymmdd) }))
      : undefined,
    tributos: c.tributos.length
      ? c.tributos.map((t) => ({ id: t.tributoId, desc: t.descripcion, baseImp: t.baseImp, alic: t.alicuota, importe: t.importe }))
      : undefined,
    iva: c.iva.length ? c.iva.map((i) => ({ id: i.alicuotaId, baseImp: i.baseImp, importe: i.importe })) : undefined,
    opcionales: c.fce ? [{ id: "2101", valor: c.fce.cbu }] : undefined,
  };
}

export class DatosFiscalesIncompletos extends Error {
  constructor(faltan: string[]) {
    super(`Faltan datos fiscales del emisor para el PDF: ${faltan.join(", ")}`);
    this.name = "DatosFiscalesIncompletos";
  }
}

/** Entrada del generador de PDF. Falla si el emisor no tiene cargados sus datos fiscales. */
/** Marca de agua de los PDF de un emisor de homologación. */
export const MARCA_HOMOLOGACION = "HOMOLOGACIÓN · SIN VALIDEZ FISCAL";

export function aPdfInput(
  c: ContenidoComprobante,
  numero: number,
  emisor: EmisorFila,
  aut: { cae: string; caeVencimiento: string },
): PdfInput {
  const faltan = [
    ...(emisor.domicilioComercial ? [] : ["domicilio_comercial"]),
    ...(emisor.condicionIva ? [] : ["condicion_iva"]),
  ];
  if (faltan.length > 0) throw new DatosFiscalesIncompletos(faltan);
  return {
    emisor: {
      cuit: emisor.cuit,
      razonSocial: emisor.razonSocial,
      domicilio: emisor.domicilioComercial!,
      condicionIva: emisor.condicionIva!,
      ingresosBrutos: emisor.ingresosBrutos ?? undefined,
      inicioActividades: emisor.inicioActividades ?? undefined,
    },
    receptor: {
      docTipo: c.receptor.docTipo,
      docNro: c.receptor.docNro,
      nombre: c.receptor.nombre,
      domicilio: c.receptor.domicilio,
      condicionIva: { id: c.receptor.condicionIvaId },
    },
    comprobante: {
      tipoComprobante: c.tipoComprobante,
      puntoVenta: c.puntoVenta,
      numero,
      concepto: c.concepto,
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
      lineas: c.lineas,
      iva: c.iva,
      tributos: c.tributos,
      asociados: c.asociados,
      condicionVenta: c.condicionVenta,
      observaciones: c.observaciones,
      fce: c.fce,
      otrosImpuestosNacionalesIndirectos: c.otrosImpuestosNacionalesIndirectos,
    },
    autorizacion: { cae: aut.cae, caeVencimiento: aut.caeVencimiento },
    // Un comprobante de homologación tiene CAE y QR como uno real: la marca evita que se use como tal.
    ...(emisor.ambiente === "homologacion" ? { marcaAgua: MARCA_HOMOLOGACION } : {}),
  };
}
