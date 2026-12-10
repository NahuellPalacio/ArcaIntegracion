/**
 * Genera un PDF de muestra por cada tipo de comprobante soportado (datos ficticios) para revisarlos a ojo.
 *
 *   pnpm demo            -> ./out
 *   pnpm demo ./otra     -> ./otra
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TIPOS_COMPROBANTE, renderComprobantePdf } from "../src";
import { muestra } from "../src/muestras";

const salida = process.argv[2] ?? "out";
mkdirSync(salida, { recursive: true });

for (const t of TIPOS_COMPROBANTE.values()) {
  const r = await renderComprobantePdf(muestra(t.codigo));
  const archivo = `${String(t.codigo).padStart(3, "0")}-${t.letra}-${t.clase}${t.fce ? "-fce" : ""}.pdf`;
  writeFileSync(join(salida, archivo), r.pdf);
  console.log(`${archivo}  ${(r.pdf.length / 1024).toFixed(1)} KB  sha256=${r.sha256.slice(0, 12)}…`);
}
