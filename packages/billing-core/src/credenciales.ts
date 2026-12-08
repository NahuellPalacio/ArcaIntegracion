import { AsyncLocalStorage } from "node:async_hooks";
import { X509Certificate, createHash } from "node:crypto";
import {
  ConstanciaInscripcionClient,
  PadronA13Client,
  SERVICIO_CONSTANCIA_INSCRIPCION,
  SERVICIO_PADRON_A13,
  Wsfev1Client,
  ensureTicket,
  type AuthData,
  type Ticket,
  type TicketStore,
  type Transport,
} from "@nahuellpalacio/arca";
import { credencialesArca, decryptSecret, encryptSecret, secretContext, ticketsAcceso, type KeyRing } from "@nahuellpalacio/billing-db";
import { and, eq, sql } from "drizzle-orm";
import type { ArcaGateway, Contexto, EmisorFila, PadronGateway, Tx } from "./tipos";

type Transaccion = Contexto["transaccion"];

/** Guarda el certificado y la clave privada (cifrada con AES-256-GCM, atada al emisor). Reemplaza la credencial activa. */
export async function registrarCredencial(
  transaccion: Transaccion,
  p: { org: string; emisorId: string; certPem: string; privateKeyPem: string; keyring: KeyRing },
): Promise<{ huella: string; venceEn: Date }> {
  const x = new X509Certificate(p.certPem);
  const huella = createHash("sha256").update(x.raw).digest("hex");
  const venceEn = new Date(x.validTo);
  const enc = encryptSecret(p.privateKeyPem, p.keyring, secretContext({ organizacionId: p.org, emisorId: p.emisorId, proposito: "clave-privada" }));
  await transaccion(p.org, async (tx) => {
    await tx
      .update(credencialesArca)
      .set({ estado: "reemplazada" })
      .where(and(eq(credencialesArca.organizacionId, p.org), eq(credencialesArca.emisorId, p.emisorId), eq(credencialesArca.estado, "activa")));
    await tx.insert(credencialesArca).values({
      organizacionId: p.org,
      emisorId: p.emisorId,
      certificadoPem: p.certPem,
      huellaSha256: huella,
      venceEn,
      claveCifrada: enc.ciphertext,
      claveIv: enc.iv,
      claveTag: enc.tag,
      claveVersion: enc.keyVersion,
    });
  });
  return { huella, venceEn };
}

export async function cargarCredencial(tx: Tx, org: string, emisorId: string, keyring: KeyRing): Promise<{ certPem: string; privateKeyPem: string } | null> {
  const [c] = await tx
    .select()
    .from(credencialesArca)
    .where(and(eq(credencialesArca.organizacionId, org), eq(credencialesArca.emisorId, emisorId), eq(credencialesArca.estado, "activa")))
    .limit(1);
  if (!c) return null;
  const privateKeyPem = decryptSecret(
    { ciphertext: c.claveCifrada, iv: c.claveIv, tag: c.claveTag, keyVersion: c.claveVersion },
    keyring,
    secretContext({ organizacionId: org, emisorId, proposito: "clave-privada" }),
  );
  return { certPem: c.certificadoPem, privateKeyPem };
}

/**
 * Ticket de WSAA guardado en `tickets_acceso`, cifrado. `withLock` toma un advisory lock de Postgres atado a la
 * transacción: WSAA rechaza un ticket nuevo mientras exista uno vigente (coe.alreadyAuthenticated), así que solo un
 * proceso puede renovar a la vez. Dentro del lock, `get`/`put` usan esa misma transacción.
 */
export class DbTicketStore implements TicketStore {
  private readonly dentroDelLock = new AsyncLocalStorage<Tx>();

  constructor(
    private readonly transaccion: Transaccion,
    private readonly org: string,
    private readonly emisorId: string,
    private readonly keyring: KeyRing,
    private readonly servicio = "wsfe",
  ) {}

  private contexto = () => secretContext({ organizacionId: this.org, emisorId: this.emisorId, proposito: `ticket-${this.servicio}` });
  private conTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = this.dentroDelLock.getStore();
    return tx ? fn(tx) : this.transaccion(this.org, fn);
  }

  get(): Promise<Ticket | null> {
    return this.conTx(async (tx) => {
      const [t] = await tx
        .select()
        .from(ticketsAcceso)
        .where(and(eq(ticketsAcceso.organizacionId, this.org), eq(ticketsAcceso.emisorId, this.emisorId), eq(ticketsAcceso.servicio, this.servicio)))
        .limit(1);
      if (!t) return null;
      const json = decryptSecret({ ciphertext: t.ticketCifrado, iv: t.iv, tag: t.tag, keyVersion: t.claveVersion }, this.keyring, this.contexto());
      return JSON.parse(json) as Ticket;
    });
  }

  put(ticket: Ticket): Promise<void> {
    return this.conTx(async (tx) => {
      const enc = encryptSecret(JSON.stringify(ticket), this.keyring, this.contexto());
      const valores = {
        ticketCifrado: enc.ciphertext,
        iv: enc.iv,
        tag: enc.tag,
        claveVersion: enc.keyVersion,
        generadoEn: new Date(ticket.generationTime),
        venceEn: new Date(ticket.expirationTime),
      };
      await tx
        .insert(ticketsAcceso)
        .values({ organizacionId: this.org, emisorId: this.emisorId, servicio: this.servicio, ...valores })
        .onConflictDoUpdate({ target: [ticketsAcceso.emisorId, ticketsAcceso.servicio], set: valores });
    });
  }

  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.transaccion(this.org, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ticket:${this.emisorId}:${this.servicio}`}, 0))`);
      return this.dentroDelLock.run(tx, fn);
    });
  }
}

export function gatewayWsfe(c: Wsfev1Client): ArcaGateway {
  return {
    ultimoAutorizado: (ptoVta, tipo) => c.compUltimoAutorizado(ptoVta, tipo),
    solicitarCae: (comprobante) => c.caeSolicitar(comprobante),
    consultar: (tipo, ptoVta, nro) => c.compConsultar(tipo, ptoVta, nro),
  };
}

export interface OpcionesFabrica {
  transaccion: Transaccion;
  keyring: KeyRing;
  /** Default: fetch real contra ARCA. En pruebas, el transporte del simulador. */
  transport?: Transport;
  ahora?: () => Date;
  timeoutMs?: number;
  caeTimeoutMs?: number;
}

/**
 * Arma el gateway de un emisor: carga su credencial, y obtiene/renueva el ticket de WSAA contra la base.
 * El ambiente (homologación o producción) sale de `emisores.ambiente`.
 */
export function crearFabricaGateway(o: OpcionesFabrica): (emisor: EmisorFila) => Promise<ArcaGateway> {
  return async (emisor) => {
    const cred = await o.transaccion(emisor.organizacionId, (tx) => cargarCredencial(tx, emisor.organizacionId, emisor.id, o.keyring));
    if (!cred) throw new Error(`El emisor ${emisor.cuit} no tiene una credencial activa de ARCA`);
    const store = new DbTicketStore(o.transaccion, emisor.organizacionId, emisor.id, o.keyring);
    const env = emisor.ambiente;
    const cliente = new Wsfev1Client({
      env,
      cuit: emisor.cuit,
      transport: o.transport,
      timeoutMs: o.timeoutMs,
      caeTimeoutMs: o.caeTimeoutMs,
      getAuth: async () => {
        const t = await ensureTicket(store, { env, ...cred, transport: o.transport, now: o.ahora?.() });
        return { token: t.token, sign: t.sign };
      },
    });
    return gatewayWsfe(cliente);
  };
}

/**
 * Arma las consultas al padrón de un emisor con su mismo certificado. Cada servicio (ws_sr_padron_a13,
 * ws_sr_constancia_inscripcion) tiene su ticket de WSAA guardado aparte en `tickets_acceso`, así que no compite con el de wsfe.
 * El certificado tiene que tener esos servicios autorizados en ARCA; si no, WSAA responde coe.notAuthorized.
 */
export function crearFabricaPadron(o: OpcionesFabrica): (emisor: EmisorFila) => Promise<PadronGateway> {
  return async (emisor) => {
    const cred = await o.transaccion(emisor.organizacionId, (tx) => cargarCredencial(tx, emisor.organizacionId, emisor.id, o.keyring));
    if (!cred) throw new Error(`El emisor ${emisor.cuit} no tiene una credencial activa de ARCA`);
    const env = emisor.ambiente;
    const auth = (servicio: string) => {
      const store = new DbTicketStore(o.transaccion, emisor.organizacionId, emisor.id, o.keyring, servicio);
      return async (): Promise<AuthData> => {
        const t = await ensureTicket(store, { env, service: servicio, ...cred, transport: o.transport, now: o.ahora?.() });
        return { token: t.token, sign: t.sign };
      };
    };
    const comun = { env, cuitRepresentada: emisor.cuit, transport: o.transport, timeoutMs: o.timeoutMs };
    const a13 = new PadronA13Client({ ...comun, getAuth: auth(SERVICIO_PADRON_A13) });
    const constancia = new ConstanciaInscripcionClient({ ...comun, getAuth: auth(SERVICIO_CONSTANCIA_INSCRIPCION) });
    return { persona: (cuit) => a13.getPersona(cuit), constancia: (cuit) => constancia.getPersona(cuit) };
  };
}
