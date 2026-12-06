/**
 * Formato es-AR sin floats: los importes viajan como string decimal ("1234.50") y se operan con BigInt.
 */
const DEC_RE = /^-?\d+(\.\d+)?$/;

function partes(s: string): { neg: boolean; ent: string; dec: string } {
  if (typeof s !== "string" || !DEC_RE.test(s)) throw new RangeError(`Decimal inválido: ${JSON.stringify(s)}`);
  const neg = s.startsWith("-");
  const [e = "0", d = ""] = (neg ? s.slice(1) : s).split(".");
  return { neg, ent: e.replace(/^0+(?=\d)/, ""), dec: d };
}

export const esDecimal = (s: unknown): s is string => typeof s === "string" && DEC_RE.test(s);

/** valor × 10^n como BigInt; si sobran decimales redondea half-up sobre el valor absoluto. */
export function aEscala(s: string, n: number): bigint {
  const { neg, ent, dec } = partes(s);
  let v = BigInt(ent + dec.padEnd(n, "0").slice(0, n));
  if (dec.length > n && dec.charCodeAt(n) >= 53 /* '5' */) v += 1n;
  return neg ? -v : v;
}

/** Centavos exactos: rechaza decimales significativos más allá del segundo (no redondea importes fiscales). */
export function aCentavos(s: string): bigint {
  const { dec } = partes(s);
  if (/[1-9]/.test(dec.slice(2))) throw new RangeError(`El importe ${s} tiene más de 2 decimales`);
  return aEscala(s, 2);
}

/** "1234567.5" -> "1.234.567,50". Entre `min` y `max` decimales (se recortan ceros sobrantes hasta `min`). */
export function formatNumero(s: string, min = 2, max = min): string {
  const v = aEscala(s, max);
  const neg = v < 0n;
  const str = (neg ? -v : v).toString().padStart(max + 1, "0");
  const corte = str.length - max;
  let dec = str.slice(corte);
  while (dec.length > min && dec.endsWith("0")) dec = dec.slice(0, -1);
  const ent = str.slice(0, corte).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return (neg ? "-" : "") + ent + (dec ? `,${dec}` : "");
}

export const formatMoneda = (s: string): string => formatNumero(s, 2, 2);

export function esFechaISO(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** "2020-10-13" -> "13/10/2020" (sin pasar por Date: no hay corrimientos por zona horaria). */
export function formatFecha(s: string): string {
  if (!esFechaISO(s)) throw new RangeError(`Fecha inválida (se espera YYYY-MM-DD): ${JSON.stringify(s)}`);
  return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;
}

export const pad = (n: number | string, ancho: number): string => String(n).padStart(ancho, "0");

/**
 * Los PDF usan Helvetica estándar (WinAnsi): lo que esté fuera de ese juego de caracteres saldría roto.
 * Se reemplaza por "?" de forma explícita en lugar de dejar que salga basura (o falle) en el PDF.
 */
export function limpiarTexto(s: string, opts: { multilinea?: boolean } = {}): string {
  const base = s.normalize("NFC").replace(opts.multilinea ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ");
  return base.replace(/[^\n -~ -ÿ€–—‘’“”•…™]/g, "?").trim();
}
