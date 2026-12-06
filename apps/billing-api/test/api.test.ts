import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crearApp } from "../src/app";
import { crear, crearBanco, cuerpoDe, emitir, facturaDelGrupo, type Banco } from "./helpers";

let b: Banco;
beforeAll(async () => {
  b = await crearBanco();
});
afterAll(async () => b.cerrar());

const get = (url: string, headers: Record<string, string> = b.headers) => b.app.inject({ method: "GET", url, headers });
const post = (url: string, payload?: unknown, headers: Record<string, string> = b.headers) => b.app.inject({ method: "POST", url, headers, payload: payload as never });

describe("identidad", () => {
  it("sin cabeceras de identidad no se atiende nada", async () => {
    const r = await b.app.inject({ method: "POST", url: "/comprobantes", payload: cuerpoDe(b.emisorId, 6) });
    expect(r.statusCode).toBe(401);
    expect(r.json().codigo).toBe("SIN_IDENTIDAD");
    expect((await get("/comprobantes/" + randomUUID(), { "x-organizacion-id": "no-es-uuid", "x-usuario-id": randomUUID() })).statusCode).toBe(401);
  });

  it("/health no requiere identidad", async () => {
    expect((await b.app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
  });
});

describe("flujo completo por HTTP", () => {
  it("crear, emitir, consultar y bajar el PDF", async () => {
    const id = await crear(b, 6);

    // sin Idempotency-Key no se emite
    const sinClave = await b.app.inject({ method: "POST", url: `/comprobantes/${id}/emitir`, headers: b.headers });
    expect(sinClave.statusCode).toBe(400);

    const clave = `k-${randomUUID()}`;
    const r = await emitir(b, id, clave);
    expect(r.statusCode).toBe(200);
    const cuerpo = r.json();
    expect(cuerpo).toMatchObject({ estado: "AUTORIZADO", comprobanteId: id, documento: { estado: "DISPONIBLE" } });
    expect(cuerpo.cae).toMatch(/^\d{14}$/);

    // reintentar con la misma clave devuelve exactamente lo mismo, sin volver a ARCA
    const antes = b.sim.llamadasA("FECAESolicitar").length;
    const otra = await emitir(b, id, clave);
    expect(otra.statusCode).toBe(200);
    expect(otra.json()).toEqual(cuerpo);
    expect(b.sim.llamadasA("FECAESolicitar").length).toBe(antes);

    expect((await get(`/comprobantes/${id}`)).json()).toEqual(cuerpo);

    const pdf = await get(`/comprobantes/${id}/pdf`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.headers["etag"]).toBe(`"${cuerpo.documento.sha256}"`);

    // regenerar da el mismo archivo
    expect((await post(`/comprobantes/${id}/pdf`)).json()).toMatchObject({ estado: "DISPONIBLE", sha256: cuerpo.documento.sha256 });
  });

  it("una nota de crédito referencia la factura que corrige", async () => {
    const f = (await emitir(b, await crear(b, 1))).json();
    const nc = await emitir(b, await crear(b, 3, { asociados: [{ tipo: facturaDelGrupo(3), puntoVenta: 1, numero: f.numero }] }));
    expect(nc.json()).toMatchObject({ estado: "AUTORIZADO" });
  });

  it("un comprobante sin PDF disponible da 404 claro", async () => {
    const id = await crear(b, 6);
    const r = await get(`/comprobantes/${id}/pdf`);
    expect(r.statusCode).toBe(404);
    expect(r.json().codigo).toBe("SIN_DOCUMENTO");
  });
});

describe("validación y errores", () => {
  it("un cuerpo inválido da 400 y dice qué campo", async () => {
    const r = await post("/comprobantes", cuerpoDe(b.emisorId, 6, { impTotal: "1210.001", campoInventado: 1 }));
    expect(r.statusCode).toBe(400);
    expect(r.json().codigo).toBe("PEDIDO_INVALIDO");
    expect(r.json().detalle.map((d: { campo: string }) => d.campo)).toContain("impTotal");
  });

  it("importes que no cierran dan 422 y no se crea nada", async () => {
    const r = await post("/comprobantes", cuerpoDe(b.emisorId, 6, { impTotal: "1.00" }));
    expect(r.statusCode).toBe(422);
    expect(r.json().codigo).toBe("VALIDACION");
  });

  it("un CUIT de receptor con dígito verificador incorrecto da 422, sin repetir el número en el mensaje", async () => {
    const r = await post("/comprobantes", cuerpoDe(b.emisorId, 1, { receptor: { docTipo: 80, docNro: "20000000002", nombre: "Cliente", condicionIvaId: 1 } }));
    expect(r.statusCode).toBe(422);
    expect(r.json().codigo).toBe("VALIDACION");
    expect(r.json().mensaje).toMatch(/CUIT\/CUIL\/CDI válido/);
    expect(r.body).not.toContain("20000000002");
  });

  it("emisor inexistente da 404", async () => {
    const r = await post("/comprobantes", cuerpoDe(randomUUID(), 6));
    expect(r.statusCode).toBe(404);
  });

  it("JSON mal formado e ids que no son uuid dan 400", async () => {
    const mal = await b.app.inject({ method: "POST", url: "/comprobantes", headers: { ...b.headers, "content-type": "application/json" }, payload: "{no es json" });
    expect(mal.statusCode).toBe(400);
    expect((await get("/comprobantes/123")).statusCode).toBe(400);
  });

  it("los errores internos no filtran detalles", async () => {
    const app = crearApp({ ctx: { ...b.ctx, transaccion: async () => { throw new Error("clave-secreta-de-la-base"); } } });
    const r = await app.inject({ method: "GET", url: `/comprobantes/${randomUUID()}`, headers: b.headers });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ codigo: "ERROR_INTERNO", mensaje: "Error interno" });
    expect(r.body).not.toContain("clave-secreta");
  });

  it("la misma clave de idempotencia para otro comprobante da 409; otra clave para el mismo, también", async () => {
    const clave = `k-${randomUUID()}`;
    const a = await crear(b, 6);
    await emitir(b, a, clave);
    const otro = await crear(b, 6);
    const conflicto = await emitir(b, otro, clave);
    expect(conflicto.statusCode).toBe(409);
    expect(conflicto.json().codigo).toBe("CONFLICTO_IDEMPOTENCIA");
    expect((await emitir(b, a)).statusCode).toBe(409);
  });
});

describe("aislamiento entre instituciones", () => {
  it("otra institución no ve el comprobante ni su PDF", async () => {
    const id = await crear(b, 6);
    await emitir(b, id);
    const ajeno = { "x-organizacion-id": randomUUID(), "x-usuario-id": randomUUID() };
    expect((await get(`/comprobantes/${id}`, ajeno)).statusCode).toBe(404);
    expect((await get(`/comprobantes/${id}/pdf`, ajeno)).statusCode).toBe(404);
    expect((await post(`/comprobantes/${id}/emitir`, undefined, { ...ajeno, "idempotency-key": "x" })).statusCode).toBe(404);
  });
});

describe("fallas de ARCA a través de la API", () => {
  const falla = (metodo: string, f: object, veces = 1) => post("/dev/sim/fallas", { metodo, falla: f, veces });

  it("rechazo de ARCA: 200 con estado RECHAZADO y sus motivos", async () => {
    await falla("FECAESolicitar", { tipo: "rechazar", obs: [{ code: 10246, msg: "Falta la condición frente al IVA" }] });
    const r = await emitir(b, await crear(b, 6));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ estado: "RECHAZADO", observaciones: [{ code: 10246 }] });
  });

  it("timeout después de que ARCA autorizó: se concilia solo y devuelve AUTORIZADO sin duplicar", async () => {
    const antes = b.sim.todosLosAutorizados().length;
    await falla("FECAESolicitar", { tipo: "timeout-despues" });
    const r = await emitir(b, await crear(b, 6));
    expect(r.statusCode).toBe(200);
    expect(r.json().estado).toBe("AUTORIZADO");
    expect(b.sim.todosLosAutorizados().length).toBe(antes + 1);
  });

  it("incierto y ARCA inaccesible: 202, y el worker lo resuelve después", async () => {
    await falla("FECAESolicitar", { tipo: "timeout-despues" });
    await falla("FECompConsultar", { tipo: "timeout" });
    const id = await crear(b, 6);
    const r = await emitir(b, id);
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ estado: "RESULTADO_INCIERTO", motivo: "ARCA_NO_DISPONIBLE" });

    const resueltos = (await post("/procesar-pendientes", {})).json();
    expect(resueltos.find((x: { comprobanteId: string }) => x.comprobanteId === id)).toMatchObject({ estado: "AUTORIZADO" });
  });

  it("un pedido de falla inválido da 400", async () => {
    expect((await post("/dev/sim/fallas", { metodo: "FECAESolicitar", falla: { tipo: "inventada" } })).statusCode).toBe(400);
  });

  it("se puede ver qué recibió ARCA y qué autorizó", async () => {
    const llamadas = (await get("/dev/sim/llamadas")).json();
    expect(llamadas.some((l: { metodo: string }) => l.metodo === "FECAESolicitar")).toBe(true);
    const aut = (await get("/dev/sim/autorizados")).json();
    expect(aut.length).toBeGreaterThan(0);
    expect(aut[0]).toMatchObject({ cuit: b.cuit });
  });

  it("sin simulador las rutas /dev no existen", async () => {
    const sinSim = crearApp({ ctx: b.ctx });
    expect((await sinSim.inject({ method: "GET", url: "/dev/sim/llamadas" })).statusCode).toBe(404);
  });
});
