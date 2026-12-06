import { esFechaISO } from "./formato";
import { PdfInputError } from "./validar";
import type { PdfInput } from "./types";

/**
 * Especificación oficial: https://www.arca.gob.ar/fe/qr/documentos/QRespecificaciones.pdf
 *   texto del QR = {URL}?p={JSON en Base64}   con   {URL} = https://www.arca.gob.ar/fe/qr/
 * (El ejemplo del propio PDF todavía usa el dominio afip.gob.ar; por eso la base es configurable.)
 */
export const QR_URL_BASE = "https://www.arca.gob.ar/fe/qr/";

/** Token numérico JSON a partir de un string decimal, sin pasar por Number (sin floats ni notación científica). */
function numero(s: string, campo: string, maxEnt: number, maxDec: number): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new PdfInputError(`QR: ${campo} no es un número positivo: ${JSON.stringify(s)}`);
  const ent = m[1]!.replace(/^0+(?=\d)/, "");
  const dec = (m[2] ?? "").replace(/0+$/, "");
  if (ent.length > maxEnt || dec.length > maxDec) {
    throw new PdfInputError(`QR: ${campo} excede el formato (${maxEnt} enteros, ${maxDec} decimales): ${s}`);
  }
  return dec ? `${ent}.${dec}` : ent;
}

/** JSON de la versión 1, con los campos en el orden de la especificación. Se arma a mano para controlar los números. */
export function buildQrJson(i: PdfInput): string {
  const { emisor: e, receptor: r, comprobante: c, autorizacion: a } = i;
  if (!esFechaISO(c.fechaComprobante)) throw new PdfInputError("QR: fecha inválida");
  if (!/^\d{14}$/.test(a.cae)) throw new PdfInputError("QR: el CAE debe tener 14 dígitos");
  if (!/^\d{11}$/.test(e.cuit)) throw new PdfInputError("QR: el CUIT del emisor debe tener 11 dígitos");
  const tipoCodAut = a.tipoCodAut ?? "E";
  const campos: Array<[string, string]> = [
    ["ver", "1"],
    ["fecha", JSON.stringify(c.fechaComprobante)],
    ["cuit", numero(e.cuit, "cuit", 11, 0)],
    ["ptoVta", numero(String(c.puntoVenta), "ptoVta", 5, 0)],
    ["tipoCmp", numero(String(c.tipoComprobante), "tipoCmp", 3, 0)],
    ["nroCmp", numero(String(c.numero), "nroCmp", 8, 0)],
    ["importe", numero(c.impTotal, "importe", 13, 2)],
    ["moneda", JSON.stringify(c.moneda)],
    ["ctz", numero(c.cotizacion, "ctz", 13, 6)],
    ["tipoDocRec", numero(String(r.docTipo), "tipoDocRec", 2, 0)],
    ["nroDocRec", numero(r.docNro, "nroDocRec", 20, 0)],
    ["tipoCodAut", JSON.stringify(tipoCodAut)],
    ["codAut", numero(a.cae, "codAut", 14, 0)],
  ];
  return `{${campos.map(([k, v]) => `"${k}":${v}`).join(",")}}`;
}

/** Texto exacto que se codifica en el QR. */
export function buildQrUrl(i: PdfInput, base: string = QR_URL_BASE): string {
  return `${base}?p=${Buffer.from(buildQrJson(i), "utf8").toString("base64")}`;
}
