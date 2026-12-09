import { CONDICION_IVA_RECEPTOR, TIPOS_COMPROBANTE, type TipoComprobanteInfo } from "./catalogos";
import { aCentavos, esDecimal, esFechaISO } from "./formato";
import type { PdfInput } from "./types";

export class PdfInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfInputError";
  }
}

const fallo = (msg: string): never => {
  throw new PdfInputError(msg);
};

export function tipoInfo(codigo: number): TipoComprobanteInfo {
  const t = TIPOS_COMPROBANTE.get(codigo);
  if (!t) {
    return fallo(
      `Tipo de comprobante ${codigo} sin plantilla. Hay que agregarlo en catalogos.ts (la lista oficial sale de FEParamGetTiposCbte).`,
    );
  }
  return t;
}

const entero = (n: unknown, min: number, max: number): boolean => Number.isInteger(n) && (n as number) >= min && (n as number) <= max;

/**
 * Un comprobante fiscal impreso con cifras que no cierran es peor que no imprimirlo: se valida lo mismo
 * que exige ARCA y la base (ImpTotal = suma de componentes, IVA y tributos contra su detalle).
 */
export function validarPdfInput(i: PdfInput): TipoComprobanteInfo {
  try {
    return validar(i);
  } catch (err) {
    // Los decimales/fechas mal formados salen de formato.ts como RangeError: se unifican como error de datos.
    throw err instanceof RangeError ? new PdfInputError(err.message) : err;
  }
}

function validar(i: PdfInput): TipoComprobanteInfo {
  const { emisor: e, receptor: r, comprobante: c, autorizacion: a } = i;
  const tipo = tipoInfo(c.tipoComprobante);

  if (!/^\d{11}$/.test(e.cuit)) fallo(`CUIT del emisor inválido: ${e.cuit}`);
  if (!e.razonSocial.trim()) fallo("Falta la razón social del emisor");
  if (i.marcaAgua !== undefined && (!i.marcaAgua.trim() || i.marcaAgua.length > 60)) fallo("La marca de agua tiene que tener entre 1 y 60 caracteres");
  if (e.inicioActividades !== undefined && !esFechaISO(e.inicioActividades)) fallo("inicioActividades debe ser YYYY-MM-DD");

  if (!entero(c.puntoVenta, 1, 99999)) fallo(`Punto de venta fuera de rango: ${c.puntoVenta}`);
  if (!entero(c.numero, 1, 99_999_999)) fallo(`Número de comprobante fuera de rango: ${c.numero}`);
  if (![1, 2, 3].includes(c.concepto)) fallo(`Concepto inválido: ${c.concepto}`);
  if (!esFechaISO(c.fechaComprobante)) fallo("fechaComprobante debe ser YYYY-MM-DD");
  if (c.concepto !== 1) {
    for (const k of ["fechaServicioDesde", "fechaServicioHasta", "fechaVtoPago"] as const) {
      if (!esFechaISO(c[k])) fallo(`Con concepto ${c.concepto} es obligatoria ${k} (YYYY-MM-DD)`);
    }
  }

  if (!/^[A-Z]{3}$/.test(c.moneda)) fallo(`Moneda inválida: ${c.moneda}`);
  if (!esDecimal(c.cotizacion) || Number(c.cotizacion) <= 0) fallo(`Cotización inválida: ${c.cotizacion}`);
  if (c.moneda === "PES" && Number(c.cotizacion) !== 1) fallo("Con moneda PES la cotización debe ser 1");

  if (!entero(r.docTipo, 0, 99)) fallo(`Tipo de documento del receptor inválido: ${r.docTipo}`);
  if (!/^\d{1,20}$/.test(r.docNro)) fallo(`Número de documento del receptor inválido: ${r.docNro}`);
  if (!r.condicionIva.descripcion && !CONDICION_IVA_RECEPTOR.has(r.condicionIva.id)) {
    fallo(`Condición IVA del receptor ${r.condicionIva.id} sin descripción: informarla en receptor.condicionIva.descripcion`);
  }

  if (!/^\d{14}$/.test(a.cae)) fallo(`El CAE debe tener 14 dígitos: ${a.cae}`);
  if (!esFechaISO(a.caeVencimiento)) fallo("caeVencimiento debe ser YYYY-MM-DD");

  if (c.lineas.length === 0) fallo("El comprobante no tiene líneas");

  // ImpTotal = no gravado + neto + exento + IVA + tributos (regla del manual WSFEv1, la misma que el CHECK de la base).
  const total = aCentavos(c.impTotal);
  const suma = aCentavos(c.impTotConc) + aCentavos(c.impNeto) + aCentavos(c.impOpEx) + aCentavos(c.impIva) + aCentavos(c.impTrib);
  if (total !== suma) fallo(`ImpTotal ${c.impTotal} no coincide con la suma de sus componentes`);
  if (total < 0n) fallo("ImpTotal negativo");

  const suma_ = (xs: string[]) => xs.reduce((acc, x) => acc + aCentavos(x), 0n);
  if (c.iva.length > 0) {
    if (suma_(c.iva.map((x) => x.importe)) !== aCentavos(c.impIva)) fallo("ImpIVA no coincide con el detalle de alícuotas");
    if (suma_(c.iva.map((x) => x.baseImp)) !== aCentavos(c.impNeto)) fallo("ImpNeto no coincide con la suma de bases imponibles");
  } else if (aCentavos(c.impIva) !== 0n) {
    fallo("ImpIVA distinto de cero pero sin detalle de alícuotas");
  }
  if (suma_(c.tributos.map((x) => x.importe)) !== aCentavos(c.impTrib)) fallo("ImpTrib no coincide con el detalle de tributos");

  return tipo;
}
