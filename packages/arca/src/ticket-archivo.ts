/**
 * El ticket de WSAA en un archivo, con las protecciones para no perderlo.
 *
 * ARCA entrega UN ticket de 12 h por certificado y servicio: si se pierde, no hay forma de pedir otro hasta que venza.
 * Por eso:
 *  - Un login REAL solo se hace con permiso explícito (ARCA_PERMITIR_LOGIN=1). Sin él, si no hay ticket vigente guardado,
 *    se frena ANTES de llamar a ARCA.
 *  - El guardado es atómico (archivo temporal + renombrado) y se verifica leyéndolo de vuelta. Se deja una copia (.bak).
 *  - Si no se puede guardar, se intenta dejar una copia de emergencia y se frena: nunca se sigue como si estuviera guardado.
 *  - Un archivo ilegible NO se trata como "no hay ticket" (eso llevaría a otro login): se informa y se frena.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureTicket, isTicketValid, type Ticket, type TicketStore } from "./wsaa";

/** Sin margen: con ARCA un ticket sigue siendo "vigente" hasta que vence, y pedir otro antes da coe.alreadyAuthenticated. */
export const MARGEN_TICKET_SEGUNDOS = 0;

export class LoginNoPermitidoError extends Error {
  constructor(
    readonly archivo: string,
    readonly motivo: "sin-ticket" | "vencido",
    readonly vencio?: string,
  ) {
    super(`No hay un ticket vigente guardado en ${archivo} (${motivo === "vencido" ? `venció ${vencio}` : "no existe"}) y no se autorizó un login real.`);
    this.name = "LoginNoPermitidoError";
  }
}

export class TicketNoGuardadoError extends Error {
  constructor(
    readonly archivo: string,
    readonly causa: unknown,
    readonly vence: string,
    readonly copiaEmergencia: string | null,
  ) {
    super(
      `ARCA entregó un ticket (vence ${vence}) pero NO se pudo guardar en ${archivo}: ${causa instanceof Error ? causa.message : String(causa)}.` +
        (copiaEmergencia
          ? ` Quedó una copia de emergencia en ${copiaEmergencia}: copiala a ${archivo} antes de hacer cualquier otra cosa.`
          : " TAMPOCO se pudo dejar una copia de emergencia: el ticket se perdió y ARCA no dará otro hasta que venza."),
    );
    this.name = "TicketNoGuardadoError";
  }
}

export class TicketIlegibleError extends Error {
  constructor(readonly archivo: string) {
    super(
      `El ticket guardado en ${archivo} (y su copia .bak) está dañado o no tiene el formato esperado. No se pide otro a ARCA ` +
        `por las dudas. Revisá los archivos a mano (no los borres) o restaurá una copia.`,
    );
    this.name = "TicketIlegibleError";
  }
}

type Lectura = { estado: "ausente" } | { estado: "dañado" } | { estado: "ok"; ticket: Ticket };

export const esTicket = (x: unknown): x is Ticket => {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  return (
    typeof t["token"] === "string" && t["token"] !== "" &&
    typeof t["sign"] === "string" && t["sign"] !== "" &&
    typeof t["expirationTime"] === "string" && !Number.isNaN(Date.parse(t["expirationTime"]))
  );
};

function leer(ruta: string): Lectura {
  if (!existsSync(ruta)) return { estado: "ausente" };
  try {
    const x: unknown = JSON.parse(readFileSync(ruta, "utf8"));
    return esTicket(x) ? { estado: "ok", ticket: x } : { estado: "dañado" };
  } catch {
    return { estado: "dañado" };
  }
}

const igual = (a: Ticket, b: Ticket) => a.token === b.token && a.sign === b.sign && a.expirationTime === b.expirationTime;

function verificar(ruta: string, esperado: Ticket) {
  const l = leer(ruta);
  if (l.estado !== "ok" || !igual(l.ticket, esperado)) throw new Error(`lo escrito en ${ruta} no coincide con el ticket`);
}

/** Almacén en archivo: el principal y `<archivo>.bak`. El formato del archivo es el JSON del Ticket, sin cambios. */
export function crearAlmacenArchivo(archivo: string, opts: { dirEmergencia?: string } = {}): TicketStore {
  const respaldo = `${archivo}.bak`;
  return {
    get: async () => {
      const principal = leer(archivo);
      if (principal.estado === "ok") return principal.ticket;
      const copia = leer(respaldo);
      if (copia.estado === "ok") return copia.ticket;
      if (principal.estado === "ausente" && copia.estado === "ausente") return null;
      throw new TicketIlegibleError(archivo);
    },
    put: async (t) => {
      const texto = JSON.stringify(t);
      const tmp = `${archivo}.tmp-${process.pid}`;
      try {
        mkdirSync(dirname(archivo), { recursive: true });
        writeFileSync(tmp, texto, { mode: 0o600 });
        verificar(tmp, t);
        renameSync(tmp, archivo);
        verificar(archivo, t);
      } catch (causa) {
        try { unlinkSync(tmp); } catch { /* no existía */ }
        let emergencia: string | null = join(opts.dirEmergencia ?? tmpdir(), `ticket-homologacion-EMERGENCIA-${Date.now()}.json`);
        try {
          writeFileSync(emergencia, texto, { mode: 0o600 });
          verificar(emergencia, t);
        } catch {
          emergencia = null;
        }
        throw new TicketNoGuardadoError(archivo, causa, t.expirationTime, emergencia);
      }
      // El principal ya está a salvo: la copia es un extra, su falla no corta nada.
      try {
        copyFileSync(archivo, respaldo);
        verificar(respaldo, t);
      } catch (e) {
        console.warn(`Aviso: el ticket está guardado en ${archivo}, pero no se pudo hacer la copia ${respaldo}: ${e instanceof Error ? e.message : e}`);
      }
    },
    withLock: (fn) => fn(), // un solo proceso
  };
}

export interface AsegurarOpts {
  /** true solo si la persona autorizó pedir un ticket nuevo (ARCA_PERMITIR_LOGIN=1). */
  permitirLogin: boolean;
  archivo: string;
  ahora?: Date;
}

/**
 * Devuelve el ticket guardado si está vigente; si no, pide uno a ARCA SOLO si se autorizó, y lo guarda.
 * `reutilizado` dice cuál de los dos pasó.
 */
export async function asegurarTicket(
  almacen: TicketStore,
  params: Parameters<typeof ensureTicket>[1],
  opts: AsegurarOpts,
): Promise<{ ticket: Ticket; reutilizado: boolean }> {
  const ahora = opts.ahora ?? params.now ?? new Date();
  const guardado = await almacen.get();
  if (guardado && isTicketValid(guardado, ahora, MARGEN_TICKET_SEGUNDOS)) return { ticket: guardado, reutilizado: true };
  if (!opts.permitirLogin) {
    throw new LoginNoPermitidoError(opts.archivo, guardado ? "vencido" : "sin-ticket", guardado?.expirationTime);
  }
  const ticket = await ensureTicket(almacen, { ...params, now: ahora }, { marginSeconds: MARGEN_TICKET_SEGUNDOS });
  return { ticket, reutilizado: false };
}
