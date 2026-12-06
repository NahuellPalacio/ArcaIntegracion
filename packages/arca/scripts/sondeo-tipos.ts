/**
 * Sondeo de SOLO LECTURA contra homologación: le pregunta a ARCA el último número autorizado de CADA tipo de comprobante de
 * su catálogo, para un punto de venta. No emite nada. Sirve para ver cuáles tipos responde sin error con este CUIT y si el
 * punto de venta se valida.
 *
 *   ARCA_CUIT=... ARCA_CERT=... ARCA_KEY=... ARCA_PTO_VTA=1 pnpm sondeo
 *   (opcional) ARCA_PTOS_EXTRA=2,99,12345   también prueba esos puntos de venta con un tipo
 *
 * Reutiliza el ticket guardado; si no hay uno vigente se detiene sin llamar a ARCA (pedirlo exige ARCA_PERMITIR_LOGIN=1, ver _comun.ts).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { certs, conectar } from "./_comun";

const { wsfe } = await conectar();
const ptoVta = Number(process.env["ARCA_PTO_VTA"] ?? 1);
const extra = (process.env["ARCA_PTOS_EXTRA"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(Number);

const mensaje = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const resultados: Array<{ ptoVta: number; tipo: number; desc?: string; ultimo?: number; error?: string }> = [];

async function consultar(pto: number, tipo: number, desc?: string) {
  try {
    const ultimo = await wsfe.compUltimoAutorizado(pto, tipo);
    resultados.push({ ptoVta: pto, tipo, desc, ultimo });
  } catch (e) {
    resultados.push({ ptoVta: pto, tipo, desc, error: mensaje(e) });
  }
}

const tipos = await wsfe.getTiposCbte();
console.log(`Punto de venta ${ptoVta}: ${tipos.length} tipos del catálogo\n`);
for (const t of tipos) await consultar(ptoVta, Number(t["Id"]), t["Desc"]);
const pruebaTipo = Number(tipos[0]?.["Id"] ?? 1);
for (const pto of extra) await consultar(pto, pruebaTipo, `(punto de venta ${pto} con tipo ${pruebaTipo})`);

const ok = resultados.filter((r) => r.error === undefined);
const mal = resultados.filter((r) => r.error !== undefined);
for (const r of resultados) {
  console.log(`${String(r.ptoVta).padStart(5)} ${String(r.tipo).padStart(4)}  ${r.error === undefined ? `último = ${r.ultimo}` : `ERROR ${r.error}`}  ${r.desc ?? ""}`);
}
console.log(`\n${ok.length} respondieron sin error, ${mal.length} con error.`);
const errores = new Map<string, number>();
for (const r of mal) errores.set(r.error!, (errores.get(r.error!) ?? 0) + 1);
for (const [e, n] of errores) console.log(`  ${n} × ${e}`);

mkdirSync(certs, { recursive: true });
const salida = resolve(certs, "sondeo-tipos-homologacion.json");
writeFileSync(salida, JSON.stringify({ sondeadoEn: new Date().toISOString(), ptoVta, resultados }, null, 2));
console.log(`Guardado en ${salida}`);
