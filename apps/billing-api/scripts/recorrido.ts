/**
 * Recorrido guiado de punta a punta, sin ARCA real: levanta todo en memoria y recorre los casos que importan,
 * guardando cada PDF autorizado en ./out para revisarlo a ojo.
 *
 *   pnpm --filter @app/billing-api recorrido            -> ./out
 *   pnpm --filter @app/billing-api recorrido ./otra     -> ./otra
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autorizaciones } from "@app/billing-db";
import { eq } from "drizzle-orm";
import { crearApp } from "../src/app";
import { autenticacionDev } from "../src/auth";
import { cuerpoDeMuestra, facturaDelGrupo } from "../src/cuerpo-muestra";
import { crearEntornoDev } from "../src/entorno-dev";

const salida = process.argv[2] ?? "out";
mkdirSync(salida, { recursive: true });

/** Hoy en hora argentina, para que las fechas de los comprobantes caigan en la ventana que acepta ARCA. */
const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);

const e = await crearEntornoDev();
const app = crearApp({ ctx: e.ctx, auth: autenticacionDev(), sim: e.sim });
const headers = { "x-organizacion-id": e.org, "x-usuario-id": randomUUID() };

interface Fila { paso: string; tipo: string; estado: string; numero: string; cae: string; nota: string }
const filas: Fila[] = [];
let n = 0;

const falla = (metodo: string, f: object) => app.inject({ method: "POST", url: "/dev/sim/fallas", payload: { metodo, falla: f } });
const crear = async (codigo: number, over: Record<string, unknown> = {}) => {
  const r = await app.inject({ method: "POST", url: "/comprobantes", headers, payload: cuerpoDeMuestra(e.emisorId, codigo, { fechaComprobante: hoy, ...over }) });
  if (r.statusCode !== 201) throw new Error(`No se pudo crear el borrador: ${r.statusCode} ${r.body}`);
  return r.json().id as string;
};
const emitir = (id: string, clave = `k-${randomUUID()}`) =>
  app.inject({ method: "POST", url: `/comprobantes/${id}/emitir`, headers: { ...headers, "idempotency-key": clave } });
const guardarPdf = async (id: string, nombre: string) => {
  const r = await app.inject({ method: "GET", url: `/comprobantes/${id}/pdf`, headers });
  if (r.statusCode === 200) writeFileSync(join(salida, nombre), r.rawPayload);
  return r.statusCode === 200 ? nombre : "(sin PDF)";
};
const registrar = (paso: string, tipo: string, r: { estado: string; numero?: number; cae?: string; motivo?: string; observaciones?: { code: number; msg: string }[] }, nota = "") =>
  filas.push({ paso: String(++n), tipo, estado: r.estado, numero: r.numero === undefined ? "—" : String(r.numero), cae: r.cae ?? "—", nota: nota || r.motivo || (r.observaciones?.[0] ? `${r.observaciones[0].code}: ${r.observaciones[0].msg.slice(0, 60)}` : "") });
const titulo = (t: string) => console.log(`\n▶ ${t}`);

// ---------------------------------------------------------------------------------------------
titulo("1. Factura A a un Responsable Inscripto");
const fa = await crear(1);
const rfa = (await emitir(fa)).json();
registrar("1", "Factura A", rfa);
console.log(`   ${rfa.estado}  nº ${rfa.numero}  CAE ${rfa.cae}  → ${await guardarPdf(fa, "01-factura-A.pdf")}`);

titulo("2. Nota de crédito A que anula la factura anterior");
const nc = await crear(3, { asociados: [{ tipo: facturaDelGrupo(3), puntoVenta: 1, numero: rfa.numero }] });
const rnc = (await emitir(nc)).json();
registrar("2", "Nota de crédito A", rnc, `anula la factura nº ${rfa.numero}`);
console.log(`   ${rnc.estado}  nº ${rnc.numero}  CAE ${rnc.cae}  → ${await guardarPdf(nc, "02-nota-credito-A.pdf")}`);

titulo("3. Factura B a consumidor final");
const fb = await crear(6);
const claveB = `k-${randomUUID()}`;
const rfb = (await emitir(fb, claveB)).json();
registrar("3", "Factura B", rfb);
console.log(`   ${rfb.estado}  nº ${rfb.numero}  CAE ${rfb.cae}  → ${await guardarPdf(fb, "03-factura-B.pdf")}`);

titulo("4. Factura C desde un emisor Responsable Inscripto (ARCA debe rechazarla)");
const fc = await crear(11);
const rfc = (await emitir(fc)).json();
registrar("4", "Factura C", rfc);
console.log(`   ${rfc.estado}  → ${rfc.observaciones?.map((o: { code: number; msg: string }) => `${o.code}: ${o.msg}`).join(" | ")}`);

titulo("5. Reintentar el pedido de la factura B con la misma clave de idempotencia");
const llamadasAntes = e.sim.llamadasA("FECAESolicitar").length;
const rep = (await emitir(fb, claveB)).json();
registrar("5", "Factura B (repetida)", rep, "misma clave: no vuelve a ARCA");
console.log(`   ${rep.estado}  nº ${rep.numero}  CAE ${rep.cae}  | pedidos a ARCA: antes ${llamadasAntes}, después ${e.sim.llamadasA("FECAESolicitar").length}`);

titulo("6. ARCA autoriza pero se pierde la respuesta (el caso peligroso)");
await falla("FECAESolicitar", { tipo: "timeout-despues" });
const aut0 = e.sim.todosLosAutorizados().length;
const f6 = await crear(6);
const r6 = (await emitir(f6)).json();
registrar("6", "Factura B", r6, "respuesta perdida; se concilió solo");
console.log(`   ${r6.estado}  nº ${r6.numero}  CAE ${r6.cae}  | comprobantes nuevos en ARCA: ${e.sim.todosLosAutorizados().length - aut0} (debe ser 1)`);
await guardarPdf(f6, "06-factura-B-conciliada.pdf");

titulo("7. El pedido se pierde antes de llegar a ARCA");
await falla("FECAESolicitar", { tipo: "timeout" });
const f7 = await crear(6);
const r7a = (await emitir(f7)).json();
console.log(`   primera pasada: ${r7a.estado} (${r7a.motivo})`);
const r7 = (await app.inject({ method: "POST", url: "/procesar-pendientes", headers, payload: {} })).json().find((x: { comprobanteId: string }) => x.comprobanteId === f7);
registrar("7", "Factura B", r7, "reenviada con el mismo número");
console.log(`   después del worker: ${r7.estado}  nº ${r7.numero}  CAE ${r7.cae}`);

titulo("8. ARCA responde 502 y además no atiende consultas: el siguiente comprobante espera su turno");
await falla("FECAESolicitar", { tipo: "infra-despues", code: 502 });
await falla("FECompConsultar", { tipo: "timeout" });
const f8a = await crear(6);
const f8b = await crear(6);
const r8a = (await emitir(f8a)).json();
const r8b = (await emitir(f8b)).json();
console.log(`   A: ${r8a.estado} (${r8a.motivo})   B: ${r8b.estado} (${r8b.motivo})`);
const resueltos = (await app.inject({ method: "POST", url: "/procesar-pendientes", headers, payload: {} })).json() as { comprobanteId: string; estado: string; numero: number; cae: string }[];
const ra = resueltos.find((x) => x.comprobanteId === f8a)!;
const rb = resueltos.find((x) => x.comprobanteId === f8b)!;
registrar("8", "Factura B (502)", ra, "conciliada al volver ARCA");
registrar("8", "Factura B (esperó)", rb, "salió después, en orden");
console.log(`   al volver ARCA → A: ${ra.estado} nº ${ra.numero}   B: ${rb.estado} nº ${rb.numero}   (consecutivos, sin saltos ni duplicados)`);

// ---------------------------------------------------------------------------------------------
titulo("Resultado");
const ancho = (k: keyof Fila) => Math.max(k.length, ...filas.map((f) => f[k].length));
const cols: Array<keyof Fila> = ["paso", "tipo", "estado", "numero", "cae", "nota"];
const linea = (f: Fila) => cols.map((c) => f[c].padEnd(ancho(c))).join("  ");
console.log(linea({ paso: "#", tipo: "TIPO", estado: "ESTADO", numero: "Nº", cae: "CAE", nota: "NOTA" }));
filas.forEach((f) => console.log(linea(f)));

const enBase = await e.db.select().from(autorizaciones).where(eq(autorizaciones.emisorId, e.emisorId));
const enArca = e.sim.todosLosAutorizados();
const coincide = enBase.length === enArca.length && enBase.every((a) => enArca.some((x) => x.tipo === a.tipoComprobante && x.nro === a.numero && x.cae === a.cae));
console.log(`\nAutorizaciones en la base: ${enBase.length}   Comprobantes en ARCA: ${enArca.length}   → ${coincide ? "COINCIDEN (mismos números y CAE)" : "¡NO COINCIDEN!"}`);
console.log(`Pedidos de CAE recibidos por ARCA: ${e.sim.llamadasA("FECAESolicitar").length}   Logins en WSAA: ${e.sim.llamadasA("loginCms").length} (el ticket se reutiliza)`);
console.log(`PDFs guardados en: ${salida}`);

await app.close();
await e.cerrar();
process.exit(coincide ? 0 : 1);
