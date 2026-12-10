/**
 * Entrada del generador. Son datos puros (strings e ints) con los nombres de las columnas de
 * `@nahuellpalacio/billing-db`, de modo que mapear una fila de Drizzle es directo. Los importes son string decimal.
 */
export interface EmisorPdf {
  /** 11 dígitos */
  cuit: string;
  razonSocial: string;
  domicilio: string;
  /** Texto de la condición del emisor frente al IVA ("Responsable Inscripto", "Responsable Monotributo"...). */
  condicionIva: string;
  ingresosBrutos?: string;
  /** YYYY-MM-DD */
  inicioActividades?: string;
  /** Data URI PNG/JPEG opcional. */
  logoDataUri?: string;
}

export interface ReceptorPdf {
  docTipo: number;
  /** Solo dígitos, "0" para consumidor final sin identificar (docTipo 99). */
  docNro: string;
  nombre?: string;
  domicilio?: string;
  condicionIva: { id: number; descripcion?: string };
}

export interface LineaPdf {
  codigo?: string;
  descripcion: string;
  cantidad: string;
  unidadMedida?: string;
  precioUnitario: string;
  bonificacionPct?: string;
  alicuotaIvaId?: number;
  /** Subtotal de la línea, tal como debe leerse en el comprobante. */
  importe: string;
}

export interface IvaPdf {
  alicuotaId: number;
  baseImp: string;
  importe: string;
}

export interface TributoPdf {
  tributoId: number;
  descripcion?: string;
  baseImp: string;
  alicuota: string;
  importe: string;
}

export interface AsociadoPdf {
  tipo: number;
  puntoVenta: number;
  numero: number;
  /** YYYY-MM-DD */
  fecha?: string;
}

export interface ComprobantePdf {
  tipoComprobante: number;
  puntoVenta: number;
  numero: number;
  /** 1 productos, 2 servicios, 3 productos y servicios */
  concepto: 1 | 2 | 3;
  /** YYYY-MM-DD */
  fechaComprobante: string;
  fechaServicioDesde?: string;
  fechaServicioHasta?: string;
  fechaVtoPago?: string;
  /** Código de moneda de ARCA: PES, DOL... */
  moneda: string;
  cotizacion: string;
  impTotal: string;
  impTotConc: string;
  impNeto: string;
  impOpEx: string;
  impTrib: string;
  impIva: string;
  lineas: LineaPdf[];
  iva: IvaPdf[];
  tributos: TributoPdf[];
  asociados: AsociadoPdf[];
  condicionVenta?: string;
  observaciones?: string;
  /** Factura de Crédito Electrónica MiPyME: datos de pago. */
  fce?: { cbu: string; alias?: string };
  /** Régimen de Transparencia Fiscal (comprobantes B). Solo se imprime si la app lo informa. */
  otrosImpuestosNacionalesIndirectos?: string;
}

export interface AutorizacionPdf {
  /** 14 dígitos */
  cae: string;
  /** YYYY-MM-DD */
  caeVencimiento: string;
  /** "E" CAE (default) · "A" CAEA */
  tipoCodAut?: "E" | "A";
}

export interface PdfInput {
  emisor: EmisorPdf;
  receptor: ReceptorPdf;
  comprobante: ComprobantePdf;
  autorizacion: AutorizacionPdf;
  /** Leyenda superior. Default ORIGINAL. */
  copia?: "ORIGINAL" | "DUPLICADO" | "TRIPLICADO";
  /**
   * Texto en diagonal sobre cada página, por ejemplo «HOMOLOGACIÓN · SIN VALIDEZ FISCAL» para un comprobante
   * autorizado en homologación (sin la marca se ve igual a uno real). Sin valor, no hay marca. Hasta 60 caracteres.
   */
  marcaAgua?: string;
}
