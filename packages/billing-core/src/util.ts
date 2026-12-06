import { createHash } from "node:crypto";

/** JSON canónico (claves ordenadas, sin undefined): el mismo contenido siempre da el mismo hash. */
export function canonico(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonico).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonico(o[k])}`)
    .join(",")}}`;
}

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

/** "2026-12-04" -> "20261204" */
export const aYyyymmdd = (iso: string): string => iso.replaceAll("-", "");
/** "20261204" -> "2026-12-04" */
export const deYyyymmdd = (s: string): string => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

/** FchProceso de ARCA ("20261204120000", hora argentina UTC-3) -> instante. */
export function deFchProceso(s: string | undefined): Date | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s ?? "");
  if (!m) return undefined;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  return new Date(Date.UTC(y, mo - 1, d, h + 3, mi, se));
}

/** Detecta un error de Postgres por el nombre de la restricción, sin depender del driver (pg, PGlite). */
export function violacionUnica(err: unknown, restriccion: RegExp): boolean {
  const e = err as { message?: string; code?: string; cause?: { message?: string; code?: string } };
  const texto = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`;
  return /duplicate key|unique constraint|23505/i.test(`${texto} ${e?.code ?? ""} ${e?.cause?.code ?? ""}`) && restriccion.test(texto);
}

export const mensaje = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
