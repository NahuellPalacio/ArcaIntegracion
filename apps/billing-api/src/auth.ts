/**
 * Autenticación y autorización de la API.
 *
 * La identidad (institución y usuario) sale SIEMPRE de un token verificado, nunca de lo que mande el cliente: de eso depende el
 * aislamiento entre instituciones. Sirve para cualquier proveedor OIDC/OAuth2 que emita JWT firmados (Keycloak, Cognito, Auth0,
 * Entra, un SSO propio): se configura con el emisor, la audiencia y la clave pública (o su URL JWKS).
 *
 * Reglas:
 *  - Solo algoritmos asimétricos por defecto (RS256, ES256, EdDSA): un token HS256 firmado con la clave PÚBLICA como secreto
 *    (ataque de confusión de algoritmo) y un token sin firma ("alg: none") se rechazan.
 *  - Emisor y audiencia obligatorios; vencimiento (`exp`) y `sub` obligatorios.
 *  - Al cliente se le responde un 401 genérico: el motivo real (vencido, firma mala, audiencia equivocada...) va solo al log.
 *  - Tres permisos: `facturacion:leer`, `facturacion:emitir` y `facturacion:administrar` (revisión humana, conciliación,
 *    sincronización de secuencias, reproceso). Son independientes: ninguno implica a otro.
 *  - El modo `dev` (cabeceras sin verificar) tiene que pedirse a propósito y NO arranca con NODE_ENV=production.
 */
import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { createRemoteJWKSet, importSPKI, jwtVerify, type JWTVerifyGetKey, type CryptoKey, type KeyObject } from "jose";

export type Permiso = "leer" | "emitir" | "administrar";
export interface Identidad {
  /** uuid de la institución: se usa como `app.organizacion_id` para el aislamiento (RLS). */
  org: string;
  /** uuid del usuario (queda en la bitácora). */
  usuario: string;
  permisos: ReadonlySet<Permiso>;
}
export type Autenticador = (req: FastifyRequest) => Promise<Identidad>;

/** Error de autenticación (401) o de autorización (403). El mensaje es lo único que ve el cliente. */
export class ErrorAutenticacion extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly codigo: "NO_AUTENTICADO" | "SIN_PERMISO",
    mensaje: string,
  ) {
    super(mensaje);
    this.name = "ErrorAutenticacion";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERMISO_POR_NOMBRE: Record<string, Permiso> = {
  "facturacion:leer": "leer",
  "facturacion:emitir": "emitir",
  "facturacion:administrar": "administrar",
};
const todos: ReadonlySet<Permiso> = new Set<Permiso>(["leer", "emitir", "administrar"]);

/** Exige un permiso: 403 si el token no lo trae. */
export function exigir(i: Identidad, permiso: Permiso): void {
  if (!i.permisos.has(permiso)) {
    throw new ErrorAutenticacion(403, "SIN_PERMISO", `Falta el permiso facturacion:${permiso}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Desarrollo
// ---------------------------------------------------------------------------------------------
/**
 * ⚠ SOLO DESARROLLO Y PRUEBAS. La identidad llega en cabeceras sin ninguna verificación y con todos los permisos.
 * `autenticadorDesdeEntorno` se niega a usarlo con NODE_ENV=production.
 */
export function autenticacionDev(): Autenticador {
  return async (req) => {
    const org = req.headers["x-organizacion-id"];
    const usuario = req.headers["x-usuario-id"];
    if (typeof org !== "string" || !UUID.test(org)) throw new ErrorAutenticacion(401, "NO_AUTENTICADO", "Falta la cabecera x-organizacion-id (uuid)");
    if (typeof usuario !== "string" || !UUID.test(usuario)) throw new ErrorAutenticacion(401, "NO_AUTENTICADO", "Falta la cabecera x-usuario-id (uuid)");
    return { org, usuario, permisos: todos };
  };
}

// ---------------------------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------------------------
export interface ConfigJwt {
  /** `iss` esperado. */
  issuer: string;
  /** `aud` esperado: la API de facturación, para que un token emitido para otro servicio no sirva. */
  audience: string;
  /** Clave pública, o una función que la resuelve por `kid` (un JWKS remoto). */
  clave: JWTVerifyGetKey | CryptoKey | KeyObject;
  /** Default: solo asimétricos. Agregar HS256 solo con un secreto compartido, y entonces ninguno asimétrico. */
  algoritmos?: string[];
  /** Claim con el uuid de la institución. Default `org_id`. */
  claimInstitucion?: string;
  /** Claim con los permisos: un arreglo, o un texto separado por espacios (como `scope` de OAuth2). Default `permisos`. */
  claimPermisos?: string;
  toleranciaRelojSegundos?: number;
  /** Para registrar el motivo real de un rechazo (no se le dice al cliente). */
  alRechazar?: (motivo: string) => void;
}

/** Namespace fijo para derivar el uuid de un usuario cuyo `sub` no es un uuid (UUIDv5). No cambiarlo: cambiaría todos los ids. */
const NAMESPACE_USUARIOS = "5c9a1f5e-7c4b-4d2a-9b6e-3f1d8a2b4c70";

/** UUIDv5 (SHA-1) de un nombre, a mano para no sumar una dependencia. */
export function uuidV5(nombre: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(ns).update(nombre, "utf8").digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * El uuid del usuario para la bitácora. Si el `sub` ya es un uuid, se usa tal cual; si no (Auth0 usa "auth0|123"), se deriva de
 * forma estable de (emisor, sub): el mismo usuario da siempre el mismo id y dos emisores distintos no chocan.
 */
export function usuarioDesdeSub(sub: string, issuer: string): string {
  return UUID.test(sub) ? sub.toLowerCase() : uuidV5(`${issuer}|${sub}`, NAMESPACE_USUARIOS);
}

const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

function permisosDe(valor: unknown): ReadonlySet<Permiso> {
  const nombres = typeof valor === "string" ? valor.split(/\s+/) : Array.isArray(valor) ? valor.filter((x): x is string => typeof x === "string") : [];
  return new Set(nombres.map((n) => PERMISO_POR_NOMBRE[n]).filter((p): p is Permiso => p !== undefined));
}

export function autenticacionJwt(cfg: ConfigJwt): Autenticador {
  const algoritmos = cfg.algoritmos ?? ["RS256", "ES256", "EdDSA"];
  const claimOrg = cfg.claimInstitucion ?? "org_id";
  const claimPermisos = cfg.claimPermisos ?? "permisos";
  const rechazar = (motivo: string): never => {
    cfg.alRechazar?.(motivo);
    throw new ErrorAutenticacion(401, "NO_AUTENTICADO", "Token ausente, inválido o vencido");
  };

  return async (req) => {
    const cabecera = req.headers["authorization"];
    if (typeof cabecera !== "string") return rechazar("sin cabecera Authorization");
    const m = BEARER.exec(cabecera);
    if (!m) return rechazar("la cabecera Authorization no es 'Bearer <token>'");

    let payload;
    try {
      ({ payload } = await jwtVerify(m[1]!, cfg.clave as JWTVerifyGetKey, {
        issuer: cfg.issuer,
        audience: cfg.audience,
        algorithms: algoritmos,
        clockTolerance: cfg.toleranciaRelojSegundos ?? 30,
        requiredClaims: ["exp", "sub"],
      }));
    } catch (e) {
      return rechazar(`token rechazado: ${(e as { code?: string }).code ?? (e as Error).name}`);
    }

    const org = payload[claimOrg];
    if (typeof org !== "string" || !UUID.test(org)) return rechazar(`el token no trae un uuid de institución en "${claimOrg}"`);
    const sub = payload.sub;
    if (typeof sub !== "string" || sub.length === 0 || sub.length > 255) return rechazar("el token no trae un sub válido");

    return { org: org.toLowerCase(), usuario: usuarioDesdeSub(sub, cfg.issuer), permisos: permisosDe(payload[claimPermisos]) };
  };
}

// ---------------------------------------------------------------------------------------------
// Desde variables de entorno
// ---------------------------------------------------------------------------------------------
export class ConfiguracionAuthInvalida extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = "ConfiguracionAuthInvalida";
  }
}

/**
 * Arma el autenticador desde el entorno. Falla al ARRANCAR (no al primer pedido) si la configuración es insegura o está incompleta.
 *
 *   AUTH_MODE=jwt                       obligatoria: "jwt" o "dev" (no hay valor por defecto)
 *   AUTH_ISSUER, AUTH_AUDIENCE          obligatorias con jwt
 *   AUTH_JWKS_URL                       https (http solo en localhost), o bien
 *   AUTH_PUBLIC_KEY_PEM                 clave pública SPKI (con AUTH_PUBLIC_KEY_ALG, default RS256)
 *   AUTH_CLAIM_INSTITUCION, AUTH_CLAIM_PERMISOS   nombres de los claims (default org_id y permisos)
 */
export async function autenticadorDesdeEntorno(env: Record<string, string | undefined> = process.env, alRechazar?: (m: string) => void): Promise<Autenticador> {
  const modo = env["AUTH_MODE"];
  if (modo === undefined || modo === "") throw new ConfiguracionAuthInvalida('AUTH_MODE es obligatorio: "jwt" (verifica tokens) o "dev" (solo desarrollo).');
  if (modo === "dev") {
    if (env["NODE_ENV"] === "production") throw new ConfiguracionAuthInvalida("AUTH_MODE=dev (identidad sin verificar) no se permite con NODE_ENV=production.");
    return autenticacionDev();
  }
  if (modo !== "jwt") throw new ConfiguracionAuthInvalida(`AUTH_MODE desconocido: "${modo}". Usá "jwt" o "dev".`);

  const issuer = env["AUTH_ISSUER"];
  const audience = env["AUTH_AUDIENCE"];
  if (!issuer || !audience) throw new ConfiguracionAuthInvalida("Con AUTH_MODE=jwt hacen falta AUTH_ISSUER y AUTH_AUDIENCE.");

  const jwks = env["AUTH_JWKS_URL"];
  const pem = env["AUTH_PUBLIC_KEY_PEM"];
  if (!jwks === !pem) throw new ConfiguracionAuthInvalida("Indicá la clave con AUTH_JWKS_URL o con AUTH_PUBLIC_KEY_PEM (una sola de las dos).");
  let clave: ConfigJwt["clave"];
  if (jwks) {
    const url = new URL(jwks);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new ConfiguracionAuthInvalida("AUTH_JWKS_URL tiene que ser https (http solo para localhost).");
    clave = createRemoteJWKSet(url);
  } else {
    clave = await importSPKI(pem!, env["AUTH_PUBLIC_KEY_ALG"] ?? "RS256");
  }
  return autenticacionJwt({ issuer, audience, clave, claimInstitucion: env["AUTH_CLAIM_INSTITUCION"], claimPermisos: env["AUTH_CLAIM_PERMISOS"], alRechazar });
}
