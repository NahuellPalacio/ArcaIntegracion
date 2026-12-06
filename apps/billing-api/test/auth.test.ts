import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { comprobantes } from "@app/billing-db";
import { SignJWT, exportJWK, exportSPKI, generateKeyPair, type CryptoKey, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crearApp } from "../src/app";
import {
  ConfiguracionAuthInvalida,
  ErrorAutenticacion,
  autenticacionDev,
  autenticacionJwt,
  autenticadorDesdeEntorno,
  usuarioDesdeSub,
  uuidV5,
} from "../src/auth";
import { cuerpoDeMuestra } from "../src/cuerpo-muestra";
import { crearBanco, type Banco } from "./helpers";

const ISS = "https://idp.ejemplo.test/";
const AUD = "facturacion-api";
const TODOS = ["facturacion:leer", "facturacion:emitir", "facturacion:administrar"];

let b: Banco;
let privada: CryptoKey;
let publica: CryptoKey;
let ajena: CryptoKey; // la clave privada de un atacante
const motivos: string[] = [];
let app: ReturnType<typeof crearApp>;

beforeAll(async () => {
  b = await crearBanco();
  ({ privateKey: privada, publicKey: publica } = await generateKeyPair("ES256"));
  ({ privateKey: ajena } = await generateKeyPair("ES256"));
  app = crearApp({ ctx: b.ctx, auth: autenticacionJwt({ issuer: ISS, audience: AUD, clave: publica, alRechazar: (m) => motivos.push(m) }) });
});
afterAll(async () => {
  await app?.close();
  await b?.cerrar();
});

interface Opciones { clave?: CryptoKey; alg?: string; iss?: string; aud?: string; exp?: string | number | null; nbf?: string | number; sub?: string | null; kid?: string }
async function token(claims: Record<string, unknown> = {}, o: Opciones = {}): Promise<string> {
  const t = new SignJWT({ org_id: b.org, permisos: TODOS, ...claims })
    .setProtectedHeader({ alg: o.alg ?? "ES256", kid: o.kid ?? "k1" })
    .setIssuer(o.iss ?? ISS)
    .setAudience(o.aud ?? AUD)
    .setIssuedAt();
  if (o.sub !== null) t.setSubject(o.sub ?? randomUUID());
  if (o.exp !== null) t.setExpirationTime(o.exp ?? "5m");
  if (o.nbf !== undefined) t.setNotBefore(o.nbf);
  return t.sign(o.clave ?? privada);
}
const conToken = (t: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${t}`, ...extra });
const pedir = (headers: Record<string, string>, method: "GET" | "POST" = "GET", url = `/comprobantes/${randomUUID()}`, payload?: unknown) =>
  app.inject({ method, url, headers, payload: payload as never });

describe("token válido: el camino feliz con identidad verificada", () => {
  it("crear, emitir, leer y bajar el PDF con un token que trae los permisos", async () => {
    const h = conToken(await token());
    const c = await pedir(h, "POST", "/comprobantes", cuerpoDeMuestra(b.emisorId, 6));
    expect(c.statusCode).toBe(201);
    const id = c.json().id as string;
    const e = await app.inject({ method: "POST", url: `/comprobantes/${id}/emitir`, headers: { ...h, "idempotency-key": `k-${randomUUID()}` } });
    expect(e.statusCode).toBe(200);
    expect(e.json().estado).toBe("AUTORIZADO");
    expect((await pedir(h, "GET", `/comprobantes/${id}`)).statusCode).toBe(200);
    const pdf = await pedir(h, "GET", `/comprobantes/${id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
  });

  it("/health no pide autenticación", async () => {
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});

describe("sin token válido: 401 genérico, con el motivo real solo en el log", () => {
  const malos: Array<[string, () => Promise<Record<string, string>>]> = [
    ["sin cabecera Authorization", async () => ({})],
    ["esquema Basic", async () => ({ authorization: "Basic dXNlcjpwYXNz" })],
    ["Bearer sin token", async () => ({ authorization: "Bearer" })],
    ["Bearer con dos espacios", async () => ({ authorization: `Bearer  ${await token()}` })],
    ["dos tokens", async () => ({ authorization: `Bearer ${await token()} ${await token()}` })],
    ["texto que no es un JWT", async () => ({ authorization: "Bearer no.es.un.jwt" })],
    ["las cabeceras de desarrollo sin token (el modo dev no existe en jwt)", async () => ({ "x-organizacion-id": b.org, "x-usuario-id": randomUUID() })],
  ];
  it.each(malos)("%s", async (_n, f) => {
    const r = await pedir(await f());
    expect(r.statusCode).toBe(401);
    expect(r.json().codigo).toBe("NO_AUTENTICADO");
    expect(r.headers["www-authenticate"]).toContain("Bearer");
  });

  const invalidos: Array<[string, () => Promise<string>, RegExp]> = [
    ["vencido", () => token({}, { exp: Math.floor(Date.now() / 1000) - 3600 }), /ERR_JWT_EXPIRED/],
    ["todavía no válido (nbf en el futuro)", () => token({}, { nbf: Math.floor(Date.now() / 1000) + 3600 }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
    ["emisor equivocado", () => token({}, { iss: "https://otro-idp.test/" }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
    ["audiencia equivocada (un token para otro servicio)", () => token({}, { aud: "otro-servicio" }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
    ["firmado con otra clave", () => token({}, { clave: ajena }), /ERR_JWS_SIGNATURE_VERIFICATION_FAILED/],
    ["sin vencimiento", () => token({}, { exp: null }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
    ["sin sub", () => token({}, { sub: null }), /ERR_JWT_CLAIM_VALIDATION_FAILED/],
  ];
  it.each(invalidos)("%s", async (_n, f, motivo) => {
    motivos.length = 0;
    const r = await pedir(conToken(await f()));
    expect(r.statusCode).toBe(401);
    expect(motivos.join(" ")).toMatch(motivo); // el motivo real quedó en el log
    expect(r.body).not.toMatch(/ERR_JW|signature|expired|audience|issuer|claim/i); // y no se le dijo al cliente
  });

  it("un token sin firma (alg none) se rechaza", async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const sinFirma = `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: ISS, aud: AUD, sub: randomUUID(), org_id: b.org, permisos: TODOS, exp: Math.floor(Date.now() / 1000) + 300 })}.`;
    expect((await pedir(conToken(sinFirma))).statusCode).toBe(401);
  });

  it("confusión de algoritmo: un HS256 firmado con la clave PÚBLICA como secreto se rechaza", async () => {
    const secreto = new TextEncoder().encode(await exportSPKI(publica));
    const hs = await new SignJWT({ org_id: b.org, permisos: TODOS }).setProtectedHeader({ alg: "HS256" }).setIssuer(ISS).setAudience(AUD).setSubject(randomUUID()).setExpirationTime("5m").sign(secreto);
    motivos.length = 0;
    expect((await pedir(conToken(hs))).statusCode).toBe(401);
    expect(motivos.join(" ")).toMatch(/ERR_JOSE_ALG_NOT_ALLOWED|ERR_JOSE_NOT_SUPPORTED|ERR_JWS_INVALID/);
  });
});

describe("la institución sale del token verificado y nada más", () => {
  it.each([
    ["sin el claim de institución", { org_id: undefined }],
    ["con una institución que no es un uuid", { org_id: "mi-institucion" }],
    ["con un número en vez de un uuid", { org_id: 12345 }],
  ])("token %s: 401", async (_n, claims) => {
    expect((await pedir(conToken(await token(claims as Record<string, unknown>)))).statusCode).toBe(401);
  });

  it("otra institución no ve lo de la primera, aunque conozca el id (404, como si no existiera)", async () => {
    const hA = conToken(await token());
    const id = (await pedir(hA, "POST", "/comprobantes", cuerpoDeMuestra(b.emisorId, 6))).json().id as string;
    const hB = conToken(await token({ org_id: randomUUID() }));
    expect((await pedir(hB, "GET", `/comprobantes/${id}`)).statusCode).toBe(404);
    expect((await pedir(hA, "GET", `/comprobantes/${id}`)).statusCode).toBe(200);
  });

  it("las cabeceras x-organizacion-id y x-usuario-id NO pueden cambiar la institución de un token válido", async () => {
    const otra = randomUUID();
    const hA = conToken(await token(), { "x-organizacion-id": otra, "x-usuario-id": randomUUID() });
    const creado = await pedir(hA, "POST", "/comprobantes", cuerpoDeMuestra(b.emisorId, 6));
    expect(creado.statusCode).toBe(201); // el emisor es de la institución del TOKEN: con la de la cabecera daría 404
    const id = creado.json().id as string;
    expect((await pedir(conToken(await token({ org_id: otra })), "GET", `/comprobantes/${id}`)).statusCode).toBe(404); // no quedó en la cabecera
    expect((await pedir(hA, "GET", `/comprobantes/${id}`)).statusCode).toBe(200);
  });

  it("el nombre del claim de institución es configurable", async () => {
    const appTenant = crearApp({ ctx: b.ctx, auth: autenticacionJwt({ issuer: ISS, audience: AUD, clave: publica, claimInstitucion: "tenant", claimPermisos: "scope" }) });
    const t = await token({ tenant: b.org, org_id: undefined, scope: "facturacion:leer facturacion:emitir", permisos: undefined });
    expect((await appTenant.inject({ method: "POST", url: "/comprobantes", headers: conToken(t), payload: cuerpoDeMuestra(b.emisorId, 6) })).statusCode).toBe(201);
    await appTenant.close();
  });
});

describe("permisos: tres, independientes, y 403 (no 401) cuando falta uno", () => {
  const llamadas = {
    leer: (h: Record<string, string>) => pedir(h, "GET", `/comprobantes/${randomUUID()}`),
    emitir: (h: Record<string, string>) => pedir(h, "POST", "/comprobantes", cuerpoDeMuestra(b.emisorId, 6)),
    administrar: (h: Record<string, string>) => pedir(h, "POST", "/procesar-pendientes", {}),
  };
  const rutasAdmin: Array<[string, "GET" | "POST", string]> = [
    ["revisión humana", "POST", `/comprobantes/${randomUUID()}/revision`],
    ["procesar pendientes", "POST", "/procesar-pendientes"],
    ["sincronizar secuencias", "POST", "/secuencias/sincronizar"],
  ];

  it("cada permiso abre solo lo suyo", async () => {
    for (const permiso of ["leer", "emitir", "administrar"] as const) {
      const h = conToken(await token({ permisos: [`facturacion:${permiso}`] }));
      for (const otro of ["leer", "emitir", "administrar"] as const) {
        const r = await llamadas[otro](h);
        if (otro === permiso) expect(r.statusCode, `${permiso} -> ${otro}`).not.toBe(403);
        else {
          expect(r.statusCode, `${permiso} -> ${otro}`).toBe(403);
          expect(r.json()).toMatchObject({ codigo: "SIN_PERMISO", mensaje: `Falta el permiso facturacion:${otro}` });
        }
      }
    }
  });

  it.each(rutasAdmin)("%s exige administrar, aunque el token pueda emitir", async (_n, metodo, url) => {
    const r = await pedir(conToken(await token({ permisos: ["facturacion:leer", "facturacion:emitir"] })), metodo, url, {});
    expect(r.statusCode).toBe(403);
  });

  it("sin claim de permisos no se puede nada", async () => {
    const h = conToken(await token({ permisos: undefined }));
    for (const f of Object.values(llamadas)) expect((await f(h)).statusCode).toBe(403);
  });

  it("los nombres que no son de este servicio se ignoran (no dan permisos)", async () => {
    const h = conToken(await token({ permisos: ["admin", "facturacion:borrar", "facturacion:*", "leer", "FACTURACION:LEER"] }));
    expect((await llamadas.leer(h)).statusCode).toBe(403);
  });

  it("los permisos también pueden venir como texto separado por espacios, como el scope de OAuth2", async () => {
    const appScope = crearApp({ ctx: b.ctx, auth: autenticacionJwt({ issuer: ISS, audience: AUD, clave: publica, claimPermisos: "scope" }) });
    const t = await token({ permisos: undefined, scope: "openid facturacion:leer" });
    const r = await appScope.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: conToken(t) });
    expect(r.statusCode).toBe(404); // autenticado y autorizado: el comprobante no existe
    await appScope.close();
  });
});

describe("el usuario que queda en la bitácora", () => {
  it("un sub que ya es uuid se usa tal cual; si no, se deriva de forma estable y distinta por emisor", () => {
    const u = randomUUID();
    expect(usuarioDesdeSub(u, ISS)).toBe(u);
    expect(usuarioDesdeSub(u.toUpperCase(), ISS)).toBe(u);
    const d = usuarioDesdeSub("auth0|abc123", ISS);
    expect(d).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(usuarioDesdeSub("auth0|abc123", ISS)).toBe(d); // estable
    expect(usuarioDesdeSub("auth0|abc124", ISS)).not.toBe(d);
    expect(usuarioDesdeSub("auth0|abc123", "https://otro-idp.test/")).not.toBe(d);
  });

  it("UUIDv5 coincide con el vector de referencia (RFC 4122: python.org en el namespace DNS)", () => {
    expect(uuidV5("python.org", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe("886313e1-3b8a-5372-9b90-0c9aee199e5d");
  });

  it("el creado_por del comprobante es el usuario del token, no uno que mande el cliente", async () => {
    const sub = `auth0|${randomUUID()}`;
    const intento = randomUUID();
    const h = conToken(await token({}, { sub }), { "x-usuario-id": intento });
    const id = (await pedir(h, "POST", "/comprobantes", cuerpoDeMuestra(b.emisorId, 6))).json().id as string;
    const [fila] = (await b.db.select().from(comprobantes)).filter((c) => c.id === id);
    expect(fila!.creadoPor).toBe(usuarioDesdeSub(sub, ISS));
    expect(fila!.creadoPor).not.toBe(intento);
  });
});

describe("modo dev explícito y arranque seguro", () => {
  it("el modo dev sigue sirviendo para pruebas, con todos los permisos", async () => {
    const appDev = crearApp({ ctx: b.ctx, auth: autenticacionDev() });
    const r = await appDev.inject({ method: "POST", url: "/procesar-pendientes", headers: b.headers, payload: {} });
    expect(r.statusCode).toBe(200);
    await appDev.close();
  });

  it("AUTH_MODE es obligatorio y no tiene valor por defecto", async () => {
    await expect(autenticadorDesdeEntorno({})).rejects.toThrow(/AUTH_MODE es obligatorio/);
    await expect(autenticadorDesdeEntorno({ AUTH_MODE: "" })).rejects.toThrow(ConfiguracionAuthInvalida);
    await expect(autenticadorDesdeEntorno({ AUTH_MODE: "cualquiera" })).rejects.toThrow(/desconocido/);
  });

  it("AUTH_MODE=dev no arranca con NODE_ENV=production", async () => {
    await expect(autenticadorDesdeEntorno({ AUTH_MODE: "dev", NODE_ENV: "production" })).rejects.toThrow(/NODE_ENV=production/);
    expect(await autenticadorDesdeEntorno({ AUTH_MODE: "dev", NODE_ENV: "test" })).toBeTypeOf("function");
  });

  it("jwt exige emisor, audiencia y exactamente una fuente de clave", async () => {
    const base = { AUTH_MODE: "jwt", AUTH_ISSUER: ISS, AUTH_AUDIENCE: AUD };
    await expect(autenticadorDesdeEntorno({ AUTH_MODE: "jwt", AUTH_AUDIENCE: AUD })).rejects.toThrow(/AUTH_ISSUER/);
    await expect(autenticadorDesdeEntorno({ AUTH_MODE: "jwt", AUTH_ISSUER: ISS })).rejects.toThrow(/AUTH_AUDIENCE/);
    await expect(autenticadorDesdeEntorno(base)).rejects.toThrow(/una sola de las dos/);
    await expect(autenticadorDesdeEntorno({ ...base, AUTH_JWKS_URL: "https://idp.test/jwks", AUTH_PUBLIC_KEY_PEM: "x" })).rejects.toThrow(/una sola de las dos/);
  });

  it("el JWKS tiene que ser https (http solo en localhost)", async () => {
    const base = { AUTH_MODE: "jwt", AUTH_ISSUER: ISS, AUTH_AUDIENCE: AUD };
    await expect(autenticadorDesdeEntorno({ ...base, AUTH_JWKS_URL: "http://idp.test/jwks" })).rejects.toThrow(/https/);
    expect(await autenticadorDesdeEntorno({ ...base, AUTH_JWKS_URL: "https://idp.test/jwks" })).toBeTypeOf("function");
    expect(await autenticadorDesdeEntorno({ ...base, AUTH_JWKS_URL: "http://localhost:9/jwks" })).toBeTypeOf("function");
  });

  it("con una clave pública en PEM, verifica los tokens firmados con su par", async () => {
    const auth = await autenticadorDesdeEntorno({ AUTH_MODE: "jwt", AUTH_ISSUER: ISS, AUTH_AUDIENCE: AUD, AUTH_PUBLIC_KEY_PEM: await exportSPKI(publica), AUTH_PUBLIC_KEY_ALG: "ES256" });
    const appPem = crearApp({ ctx: b.ctx, auth });
    const ok = await appPem.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: conToken(await token()) });
    expect(ok.statusCode).toBe(404); // autenticado: el comprobante no existe
    const mala = await appPem.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: conToken(await token({}, { clave: ajena })) });
    expect(mala.statusCode).toBe(401);
    await appPem.close();
  });

  it("el ARCA simulado (/dev/sim/*, sin autenticación) no se monta con NODE_ENV=production", () => {
    const antes = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    try {
      expect(() => crearApp({ ctx: b.ctx, auth: autenticacionDev(), sim: b.sim })).toThrow(/NODE_ENV=production/);
      expect(() => crearApp({ ctx: b.ctx, auth: autenticacionDev() })).not.toThrow();
    } finally {
      if (antes === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = antes;
    }
  });
});

describe("JWKS remoto", () => {
  let servidor: Server;
  let url: string;
  let jwk: JWK;
  beforeAll(async () => {
    jwk = { ...(await exportJWK(publica)), kid: "k1", alg: "ES256", use: "sig" };
    servidor = createServer((req, res) => {
      if (req.url === "/jwks") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] }));
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/jwks`;
  });
  afterAll(() => new Promise<void>((r) => servidor.close(() => r())));

  it("busca la clave por kid en la URL JWKS: el kid conocido entra, uno desconocido o de otra clave no", async () => {
    const auth = await autenticadorDesdeEntorno({ AUTH_MODE: "jwt", AUTH_ISSUER: ISS, AUTH_AUDIENCE: AUD, AUTH_JWKS_URL: url });
    const appRemoto = crearApp({ ctx: b.ctx, auth });
    const ir = async (t: string) => (await appRemoto.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: conToken(t) })).statusCode;
    expect(await ir(await token())).toBe(404); // autenticado
    expect(await ir(await token({}, { kid: "desconocido" }))).toBe(401);
    expect(await ir(await token({}, { clave: ajena }))).toBe(401);
    await appRemoto.close();
  });

  it("si el JWKS no responde, nadie entra (falla cerrado)", async () => {
    const auth = await autenticadorDesdeEntorno({ AUTH_MODE: "jwt", AUTH_ISSUER: ISS, AUTH_AUDIENCE: AUD, AUTH_JWKS_URL: "http://127.0.0.1:1/jwks" });
    const appCaido = crearApp({ ctx: b.ctx, auth });
    const r = await appCaido.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: conToken(await token()) });
    expect(r.statusCode).toBe(401);
    await appCaido.close();
  });
});

it("ErrorAutenticacion distingue 401 y 403", () => {
  expect(new ErrorAutenticacion(401, "NO_AUTENTICADO", "x").status).toBe(401);
  expect(new ErrorAutenticacion(403, "SIN_PERMISO", "x").status).toBe(403);
});
