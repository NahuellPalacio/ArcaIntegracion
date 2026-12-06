import { ArcaValidationError } from "./errors";

/** Importes como string decimal ("1234.50"). Nunca number: evita errores de punto flotante. */
const AMOUNT_RE = /^\d{1,13}(\.\d{1,2})?$/;
const RATE_RE = /^\d{1,4}(\.\d{1,6})?$/;

export function toCents(value: string, field: string): bigint {
  if (!AMOUNT_RE.test(value)) {
    throw new ArcaValidationError(`${field}: importe inválido "${value}" (se espera decimal con hasta 2 decimales)`);
  }
  const [int = "0", frac = ""] = value.split(".");
  return BigInt(int) * 100n + BigInt(frac.padEnd(2, "0"));
}

export function fmtAmount(value: string, field: string): string {
  const c = toCents(value, field);
  return `${c / 100n}.${String(c % 100n).padStart(2, "0")}`;
}

/** Alícuotas y porcentajes admiten hasta 2 decimales como los importes. */
export const fmtPercent = fmtAmount;

export function fmtRate(value: string, field: string): string {
  if (!RATE_RE.test(value)) throw new ArcaValidationError(`${field}: cotización inválida "${value}"`);
  return value;
}
