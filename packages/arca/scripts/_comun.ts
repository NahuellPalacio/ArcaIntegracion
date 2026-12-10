/**
 * Lo común de los scripts contra HOMOLOGACIÓN: variables de entorno, y el ticket de WSAA guardado en un archivo.
 *
 * ARCA entrega UN ticket de 12 h por certificado y servicio: si se pierde, no hay forma de pedir otro hasta que venza. Por eso
 * todos los scripts lo reutilizan del archivo (default: <repo>/certs/ticket-homologacion.json, en .gitignore) y NUNCA piden uno
 * nuevo sin permiso: ver `src/ticket-archivo.ts` para las protecciones.
 *
 * Variables: ARCA_CUIT, ARCA_CERT, ARCA_KEY (obligatorias) · ARCA_KEY_PASS · ARCA_TICKET_FILE
 *            ARCA_PERMITIR_LOGIN=1   autoriza un login REAL (gasta el único ticket de 12 h). Sin esto, si no hay ticket vigente
 *                                    guardado, el script se detiene antes de llamar a ARCA.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ArcaSoapFault, Wsfev1Client, type Ticket } from "../src";
import {
  LoginNoPermitidoError,
  TicketIlegibleError,
  TicketNoGuardadoError,
  asegurarTicket,
  crearAlmacenArchivo,
} from "../src/ticket-archivo";

export const aqui = dirname(fileURLToPath(import.meta.url));
export const certs = resolve(aqui, "../../../certs");

export const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`Falta la variable ${k}`);
  return v;
};

export const archivoTicket = process.env["ARCA_TICKET_FILE"] ?? resolve(certs, "ticket-homologacion.json");

export const almacen = crearAlmacenArchivo(archivoTicket);

function salir(codigo: number, mensaje: string): never {
  console.error(`\n${mensaje}`);
  process.exit(codigo);
}

/** Se autentica (reutilizando el ticket guardado) y devuelve un cliente de WSFEv1 listo para usar. */
export async function conectar(): Promise<{ wsfe: Wsfev1Client; ticket: Ticket; cuit: string }> {
  const cuit = need("ARCA_CUIT");
  const certPem = readFileSync(need("ARCA_CERT"), "utf8");
  const privateKeyPem = readFileSync(need("ARCA_KEY"), "utf8");
  const permitirLogin = process.env["ARCA_PERMITIR_LOGIN"] === "1";

  let ticket: Ticket;
  try {
    const r = await asegurarTicket(
      almacen,
      { env: "homologacion", certPem, privateKeyPem, passphrase: process.env["ARCA_KEY_PASS"] },
      { permitirLogin, archivo: archivoTicket },
    );
    ticket = r.ticket;
    console.log(
      r.reutilizado
        ? `WSAA: se reutiliza el ticket guardado (sin login). Vence: ${ticket.expirationTime}`
        : `WSAA: LOGIN REAL hecho y ticket guardado en ${archivoTicket} (copia en .bak). Vence: ${ticket.expirationTime}`,
    );
  } catch (e) {
    if (e instanceof LoginNoPermitidoError) {
      salir(
        3,
        `${e.message}\n\n` +
          `Pedir un ticket nuevo gasta el ÚNICO ticket de 12 h de este certificado. Si ARCA ya tiene uno que no está guardado acá, ` +
          `el login falla y hay que esperar a que venza.\n` +
          `Opciones: copiar ticket-homologacion.json desde donde se pidió, o, si se decidió pedirlo ahora, repetir con ARCA_PERMITIR_LOGIN=1.`,
      );
    }
    if (e instanceof TicketNoGuardadoError || e instanceof TicketIlegibleError) salir(4, e.message);
    if (e instanceof ArcaSoapFault && e.alreadyAuthenticated) {
      salir(
        2,
        `WSAA: ARCA ya tiene un ticket vigente para este certificado y acá no hay uno vigente guardado (${archivoTicket}).\n` +
          `ARCA no entrega otro hasta que venza (12 h desde que se pidió). Opciones: esperar, copiar el ticket guardado desde donde se ` +
          `pidió, o crear otro certificado en WSASS (otro alias): cada certificado tiene su propio ticket.\n` +
          `  Código de ARCA: ${e.faultCode}\n  Mensaje: ${e.faultString}`,
      );
    }
    throw e;
  }
  const wsfe = new Wsfev1Client({ env: "homologacion", cuit, getAuth: async () => ({ token: ticket.token, sign: ticket.sign }) });
  return { wsfe, ticket, cuit };
}
