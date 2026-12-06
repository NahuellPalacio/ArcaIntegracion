/**
 * Prueba de humo contra HOMOLOGACIÓN. No emite ningún comprobante.
 *
 *   ARCA_CUIT=30123456789 ARCA_CERT=./homo.crt ARCA_KEY=./homo.key ARCA_PTO_VTA=1 ARCA_CBTE_TIPO=11 pnpm smoke
 *
 * Verifica: autenticación WSAA, FEDummy, puntos de venta, catálogos (tipos de comprobante, documento, IVA, moneda, tributo,
 * concepto, condición IVA del receptor) y último comprobante autorizado. Cada paso se informa por separado: uno que falle no
 * corta a los demás.
 *
 * El ticket de WSAA se GUARDA en un archivo (default: <repo>/certs/ticket-homologacion.json, que está en .gitignore),
 * porque ARCA entrega UN ticket de 12 h por certificado y servicio: si se pierde, no hay forma de pedir otro hasta que venza.
 *
 * Opcionales:
 *   ARCA_KEY_PASS       passphrase de la clave
 *   ARCA_TICKET_FILE    dónde guardar el ticket
 *   ARCA_CAPTURAR=1     guarda las respuestas de los catálogos en <repo>/certs/captura-homologacion.json
 *                       (insumo de la fase C: reemplazar lo reconstruido por lo real)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ArcaSoapFault, Wsfev1Client, ensureTicket, type Ticket, type TicketStore } from "../src";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable ${k}`);
  return v;
};

const aqui = dirname(fileURLToPath(import.meta.url));
const cuit = need("ARCA_CUIT");
const certPem = readFileSync(need("ARCA_CERT"), "utf8");
const privateKeyPem = readFileSync(need("ARCA_KEY"), "utf8");
const ptoVta = Number(process.env["ARCA_PTO_VTA"] ?? 1);
const cbteTipo = Number(process.env["ARCA_CBTE_TIPO"] ?? 11);
const archivoTicket = process.env["ARCA_TICKET_FILE"] ?? resolve(aqui, "../../../certs/ticket-homologacion.json");

const almacen: TicketStore = {
  get: async () => (existsSync(archivoTicket) ? (JSON.parse(readFileSync(archivoTicket, "utf8")) as Ticket) : null),
  put: async (t) => {
    mkdirSync(dirname(archivoTicket), { recursive: true });
    writeFileSync(archivoTicket, JSON.stringify(t), { mode: 0o600 });
  },
  withLock: (fn) => fn(), // un solo proceso
};

let ticket: Ticket;
try {
  ticket = await ensureTicket(almacen, { env: "homologacion", certPem, privateKeyPem, passphrase: process.env["ARCA_KEY_PASS"] });
} catch (e) {
  if (e instanceof ArcaSoapFault && e.alreadyAuthenticated) {
    console.error(
      `\nWSAA: ya existe un ticket vigente para este certificado y NO está guardado en ${archivoTicket}.\n` +
        `ARCA no entrega otro hasta que venza (12 h desde que se pidió). Opciones: esperar, o crear otro certificado en WSASS\n` +
        `(otro alias) y usarlo: cada certificado tiene su propio ticket.\n  Código de ARCA: ${e.faultCode}\n  Mensaje: ${e.faultString}`,
    );
    process.exit(2);
  }
  throw e;
}
console.log(`WSAA ok, el ticket vence: ${ticket.expirationTime}  (guardado en ${archivoTicket})`);

const wsfe = new Wsfev1Client({ env: "homologacion", cuit, getAuth: async () => ({ token: ticket.token, sign: ticket.sign }) });

const capturas: Record<string, unknown> = {};
let fallas = 0;
const lista = (xs: Record<string, string>[]) => xs.map((x) => `${x["Id"] ?? x["Nro"] ?? "?"}=${x["Desc"] ?? x["EmisionTipo"] ?? ""}`).join(" · ");

async function paso(nombre: string, f: () => Promise<unknown>, mostrar: (r: never) => string = (r) => JSON.stringify(r)) {
  try {
    const r = await f();
    capturas[nombre] = r;
    console.log(`✓ ${nombre}: ${mostrar(r as never)}`);
  } catch (e) {
    fallas++;
    capturas[nombre] = { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    console.log(`✗ ${nombre}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`);
  }
}

const cantidad = (r: Record<string, string>[]) => (r.length === 0 ? "(vacío)" : `${r.length} → ${lista(r)}`);
await paso("FEDummy", () => wsfe.feDummy());
await paso("Puntos de venta", () => wsfe.getPtosVenta(), cantidad);
await paso("Tipos de comprobante", () => wsfe.getTiposCbte(), cantidad);
await paso("Tipos de documento", () => wsfe.getTiposDoc(), cantidad);
await paso("Tipos de IVA", () => wsfe.getTiposIva(), cantidad);
await paso("Monedas", () => wsfe.getTiposMonedas(), cantidad);
await paso("Tributos", () => wsfe.getTiposTributos(), cantidad);
await paso("Conceptos", () => wsfe.getTiposConcepto(), cantidad);
for (const clase of ["A", "B", "C"] as const) {
  await paso(`Condición IVA receptor (clase ${clase})`, () => wsfe.getCondicionIvaReceptor(clase), (r: Record<string, string>[]) => `${r.length} → ${r.map((x) => `${x["Id"]}=${x["Desc"]}`).join(" · ")}`);
}
await paso(`Último autorizado (pto ${ptoVta}, tipo ${cbteTipo})`, () => wsfe.compUltimoAutorizado(ptoVta, cbteTipo), (r: number) => String(r));

if (process.env["ARCA_CAPTURAR"]) {
  const salida = resolve(aqui, "../../../certs/captura-homologacion.json");
  mkdirSync(dirname(salida), { recursive: true });
  writeFileSync(salida, JSON.stringify({ capturadoEn: new Date().toISOString(), cuit, ptoVta, cbteTipo, resultados: capturas }, null, 2));
  console.log(`\nRespuestas guardadas en ${salida}`);
}
console.log(fallas === 0 ? "\nTodo bien." : `\n${fallas} paso(s) con error.`);
process.exit(fallas === 0 ? 0 : 1);
