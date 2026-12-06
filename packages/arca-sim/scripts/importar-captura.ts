/**
 * Convierte la captura de catálogos reales de ARCA (la que guarda `ARCA_CAPTURAR=1 pnpm smoke` en
 * certs/captura-homologacion.json) en `src/captura-homologacion.ts`, que es lo que sirve el simulador.
 *
 *   pnpm --filter @nahuellpalacio/arca-sim importar-captura [ruta/a/captura-homologacion.json]
 *
 * Solo se importan CATÁLOGOS públicos de ARCA (tipos, monedas, condiciones de IVA...). Nada del contribuyente: ni CUIT, ni puntos
 * de venta, ni números de comprobante.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Fila = Record<string, string>;
const aqui = dirname(fileURLToPath(import.meta.url));
const origen = process.argv[2] ?? resolve(aqui, "../../../certs/captura-homologacion.json");
const captura = JSON.parse(readFileSync(origen, "utf8")) as { capturadoEn: string; resultados: Record<string, unknown> };

const lista = (clave: string): Fila[] => {
  const r = captura.resultados[clave];
  if (!Array.isArray(r) || r.length === 0) throw new Error(`La captura no tiene "${clave}" (¿falló ese paso del smoke?)`);
  return r as Fila[];
};

const condiciones = (["A", "B", "C"] as const).flatMap((c) => lista(`Condición IVA receptor (clase ${c})`));
const datos = {
  tiposCbte: lista("Tipos de comprobante"),
  tiposDoc: lista("Tipos de documento"),
  tiposIva: lista("Tipos de IVA"),
  monedas: lista("Monedas"),
  tributos: lista("Tributos"),
  conceptos: lista("Conceptos"),
  condicionIvaReceptor: condiciones,
};

const salida = resolve(aqui, "../src/captura-homologacion.ts");
writeFileSync(
  salida,
  `/**
 * Catálogos REALES de ARCA, capturados de homologación el ${captura.capturadoEn.slice(0, 10)} con FEParamGet* (smoke con ARCA_CAPTURAR=1).
 * Son datos públicos de catálogo. NO EDITAR A MANO: regenerar con \`pnpm --filter @nahuellpalacio/arca-sim importar-captura\`.
 */
export type FilaCatalogo = Readonly<Record<string, string>>;

export const CAPTURA = ${JSON.stringify(datos, null, 2)} as const satisfies Record<string, readonly FilaCatalogo[]>;
`,
);
console.log(`Escrito ${salida}`);
for (const [k, v] of Object.entries(datos)) console.log(`  ${k}: ${v.length} filas`);
