/**
 * Lo común de los scripts contra HOMOLOGACIÓN: variables de entorno, y el ticket de WSAA guardado en un archivo.
 *
 * ARCA entrega UN ticket de 12 h por certificado y servicio: si se pierde, no hay forma de pedir otro hasta que venza. Por eso
 * todos los scripts lo reutilizan del archivo (default: <repo>/certs/ticket-homologacion.json, en .gitignore).
 *
 * Variables: ARCA_CUIT, ARCA_CERT, ARCA_KEY (obligatorias) · ARCA_KEY_PASS · ARCA_TICKET_FILE
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ArcaSoapFault, Wsfev1Client, ensureTicket, type Ticket, type TicketStore } from "../src";

export const aqui = dirname(fileURLToPath(import.meta.url));
export const certs = resolve(aqui, "../../../certs");

export const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable ${k}`);
  return v;
};

export const archivoTicket = process.env["ARCA_TICKET_FILE"] ?? resolve(certs, "ticket-homologacion.json");

export const almacen: TicketStore = {
  get: async () => (existsSync(archivoTicket) ? (JSON.parse(readFileSync(archivoTicket, "utf8")) as Ticket) : null),
  put: async (t) => {
    mkdirSync(dirname(archivoTicket), { recursive: true });
    writeFileSync(archivoTicket, JSON.stringify(t), { mode: 0o600 });
  },
  withLock: (fn) => fn(), // un solo proceso
};

/** Se autentica (reutilizando el ticket guardado) y devuelve un cliente de WSFEv1 listo para usar. */
export async function conectar(): Promise<{ wsfe: Wsfev1Client; ticket: Ticket; cuit: string }> {
  const cuit = need("ARCA_CUIT");
  const certPem = readFileSync(need("ARCA_CERT"), "utf8");
  const privateKeyPem = readFileSync(need("ARCA_KEY"), "utf8");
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
  const wsfe = new Wsfev1Client({ env: "homologacion", cuit, getAuth: async () => ({ token: ticket.token, sign: ticket.sign }) });
  return { wsfe, ticket, cuit };
}
