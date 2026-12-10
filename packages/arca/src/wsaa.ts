import forge from "node-forge";
import { ArcaTransportError } from "./errors";
import { URLS, fetchTransport, type Environment, type Transport } from "./transport";
import { esc, isNode, parseXml, soapBody, str } from "./xml";

export interface Ticket {
  token: string;
  sign: string;
  generationTime: string; // ISO con offset
  expirationTime: string; // ISO con offset
}

const AR_OFFSET_MS = 3 * 60 * 60 * 1000; // Argentina: UTC-3 todo el año

function isoAr(ms: number): string {
  return new Date(ms - AR_OFFSET_MS).toISOString().replace("Z", "-03:00");
}

/** Arma el TRA (LoginTicketRequest). Genera 10 min hacia atrás y expira 10 min hacia adelante para tolerar desvíos de reloj. */
export function buildTra(opts: { service: string; now?: Date }): string {
  const now = (opts.now ?? new Date()).getTime();
  const uniqueId = Math.floor(now / 1000);
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<loginTicketRequest version="1.0"><header>` +
    `<uniqueId>${uniqueId}</uniqueId>` +
    `<generationTime>${isoAr(now - 10 * 60_000)}</generationTime>` +
    `<expirationTime>${isoAr(now + 10 * 60_000)}</expirationTime>` +
    `</header><service>${esc(opts.service)}</service></loginTicketRequest>`
  );
}

/** Firma el TRA como CMS/PKCS#7 SignedData (SHA-256, con contenido incluido) y lo devuelve en base64. */
export function signTra(
  tra: string,
  opts: { certPem: string; privateKeyPem: string; passphrase?: string },
): string {
  const cert = forge.pki.certificateFromPem(opts.certPem);
  const key = opts.passphrase
    ? forge.pki.decryptRsaPrivateKey(opts.privateKeyPem, opts.passphrase)
    : forge.pki.privateKeyFromPem(opts.privateKeyPem);
  if (!key) throw new Error("No se pudo leer la clave privada (¿passphrase incorrecta?)");

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, "utf8");
  p7.addCertificate(cert);
  p7.addSigner({
    key: key as forge.pki.rsa.PrivateKey,
    certificate: cert,
    digestAlgorithm: forge.pki.oids["sha256"]!,
    authenticatedAttributes: [
      { type: forge.pki.oids["contentType"]!, value: forge.pki.oids["data"]! },
      { type: forge.pki.oids["messageDigest"]! },
      { type: forge.pki.oids["signingTime"]!, value: new Date() as unknown as string },
    ],
  });
  p7.sign();
  const der = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return forge.util.encode64(der);
}

export function buildLoginCmsEnvelope(cmsBase64: string): string {
  return (
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ` +
    `xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">` +
    `<soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>${cmsBase64}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`
  );
}

/** Interpreta la respuesta de loginCms. Lanza ArcaSoapFault (p. ej. coe.alreadyAuthenticated) si ARCA devolvió un Fault. */
export function parseLoginResponse(responseText: string): Ticket {
  const body = soapBody(responseText);
  const resp = body["loginCmsResponse"];
  const inner = isNode(resp) ? str(resp, "loginCmsReturn") : undefined;
  if (!inner) throw new ArcaTransportError("loginCms sin loginCmsReturn");
  const ticketDoc = parseXml(inner);
  const lt = ticketDoc["loginTicketResponse"];
  if (!isNode(lt)) throw new ArcaTransportError("loginTicketResponse ausente");
  const header = lt["header"];
  const creds = lt["credentials"];
  const token = str(creds, "token");
  const sign = str(creds, "sign");
  const generationTime = str(header, "generationTime");
  const expirationTime = str(header, "expirationTime");
  if (!token || !sign || !generationTime || !expirationTime) {
    throw new ArcaTransportError("Ticket de acceso incompleto");
  }
  return { token, sign, generationTime, expirationTime };
}

export interface LoginParams {
  env: Environment;
  service?: string; // por defecto "wsfe"
  certPem: string;
  privateKeyPem: string;
  passphrase?: string;
  transport?: Transport;
  now?: Date;
  timeoutMs?: number;
}

export async function login(p: LoginParams): Promise<Ticket> {
  const tra = buildTra({ service: p.service ?? "wsfe", now: p.now });
  const cms = signTra(tra, p);
  const res = await (p.transport ?? fetchTransport)({
    url: URLS.wsaa[p.env],
    body: buildLoginCmsEnvelope(cms),
    soapAction: '""',
    timeoutMs: p.timeoutMs ?? 30_000,
  });
  return parseLoginResponse(res.text);
}

/**
 * Un ticket es vigente hasta que vence. El margen por defecto es 0 a propósito: ARCA no entrega un ticket nuevo mientras haya uno
 * vigente (coe.alreadyAuthenticated), así que "renovarlo antes de tiempo" es imposible y solo lograría que, en los últimos minutos,
 * un login que ARCA va a rechazar demore las emisiones. Un margen positivo solo sirve si quien lo pide sabe lo que hace.
 */
export function isTicketValid(t: Ticket, now = new Date(), marginSeconds = 0): boolean {
  return Date.parse(t.expirationTime) - now.getTime() > marginSeconds * 1000;
}

/**
 * Almacén de tickets provisto por la aplicación (una fila por organización + ambiente + servicio).
 * `withLock` debe serializar entre procesos, por ejemplo con pg_advisory_xact_lock.
 */
export interface TicketStore {
  get(): Promise<Ticket | null>;
  put(ticket: Ticket): Promise<void>;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Devuelve un ticket válido, reutilizando el guardado. Solo un proceso renueva a la vez, porque
 * WSAA rechaza (coe.alreadyAuthenticated) un nuevo pedido mientras exista un ticket vigente.
 */
export async function ensureTicket(
  store: TicketStore,
  params: LoginParams,
  opts: { marginSeconds?: number } = {},
): Promise<Ticket> {
  const margin = opts.marginSeconds ?? 0; // ver isTicketValid: con ARCA no se puede renovar antes de que venza
  const cached = await store.get();
  if (cached && isTicketValid(cached, params.now ?? new Date(), margin)) return cached;

  return store.withLock(async () => {
    const again = await store.get();
    if (again && isTicketValid(again, params.now ?? new Date(), margin)) return again;
    const fresh = await login(params);
    await store.put(fresh);
    return fresh;
  });
}
