import { randomUUID } from "node:crypto";
import { ArcaValidationError } from "@nahuellpalacio/arca";
import { autorizaciones, comprobantes, emisores, eventosComprobante, intentosFiscales, secuenciasFiscales, solicitudesEmision, ticketsAcceso } from "@nahuellpalacio/billing-db";
import { asc, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ComprobanteInexistente,
  ConflictoIdempotencia,
  EmisorInexistente,
  EstadoInvalido,
  MARCA_HOMOLOGACION,
  conciliar,
  continuarEmision,
  crearBorrador,
  generarDocumento,
  leerDocumento,
  leerResultado,
  procesarPendientes,
  resolverRevision,
  sincronizarSecuencia,
} from "../src";
import { borrador, claveNueva, crearDb, crearEntorno, emitir, emitirPorFuera, facturaDelGrupo, pedir, type Db, type Entorno } from "./entorno";
import { leerPdf } from "./pdf";

let db: Db;
beforeAll(async () => {
  db = await crearDb();
});

// Lecturas como superusuario (saltea RLS): solo para afirmar sobre el estado real de la base.
const intentos = (e: Entorno, id: string) => e.db.select().from(intentosFiscales).where(eq(intentosFiscales.comprobanteId, id)).orderBy(asc(intentosFiscales.numeroIntento));
const eventos = async (e: Entorno, id: string) => (await e.db.select().from(eventosComprobante).where(eq(eventosComprobante.comprobanteId, id)).orderBy(asc(eventosComprobante.id))).map((x) => x.tipo);
const secuencia = async (e: Entorno, pto: number, tipo: number) =>
  (await e.db.select().from(secuenciasFiscales).where(eq(secuenciasFiscales.emisorId, e.emisorId))).find((s) => s.puntoVenta === pto && s.tipoComprobante === tipo);
const estadoDe = async (e: Entorno, id: string) => (await e.db.select().from(comprobantes).where(eq(comprobantes.id, id)))[0]!.estado;
const resumen = async (e: Entorno, id: string) => (await intentos(e, id)).map((i) => [i.numeroIntento, i.estado]);

describe("camino feliz", () => {
  it("autoriza y deja comprobante, intento, autorización, secuencia, bitácora, ticket y PDF consistentes", async () => {
    const e = await crearEntorno(db);
    const { c, r } = await emitir(e, 6);

    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 1, caeVencimiento: "2026-12-14", observaciones: [] });
    expect(r.cae).toMatch(/^\d{14}$/);
    expect(r.motivo).toBeUndefined();

    const [aut] = await e.db.select().from(autorizaciones).where(eq(autorizaciones.comprobanteId, c.id));
    expect(aut).toMatchObject({ numero: 1, cae: r.cae, resultado: "A", puntoVenta: 1, tipoComprobante: 6 });
    expect(await resumen(e, c.id)).toEqual([[1, "AUTORIZADO"]]);
    expect((await secuencia(e, 1, 6))?.ultimoNumeroAutorizado).toBe(1);
    expect((await e.db.select().from(solicitudesEmision).where(eq(solicitudesEmision.comprobanteId, c.id)))[0]!.estado).toBe("completada");
    expect(await eventos(e, c.id)).toEqual(["BORRADOR_CREADO", "EMISION_SOLICITADA", "INTENTO_INICIADO", "ARCA_AUTORIZO", "DOCUMENTO_GENERADO"]);

    // Lo enviado a ARCA se guarda sin credenciales
    const [i] = await intentos(e, c.id);
    expect(JSON.stringify(i!.payloadEnviado)).not.toMatch(/token|sign/i);
    expect(i!.payloadEnviado).toMatchObject({ cbteNro: 1, cbteTipo: 6, condicionIvaReceptorId: 5 });

    // ARCA tiene exactamente ese comprobante
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
    expect(e.sim.autorizado(e.cuit, 1, 6, 1)?.cae).toBe(r.cae);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    expect(e.sim.llamadasA("loginCms")).toHaveLength(1);

    // El ticket se guardó cifrado: el token no aparece en claro en la base
    const [t] = await e.db.select().from(ticketsAcceso).where(eq(ticketsAcceso.emisorId, e.emisorId));
    expect(Buffer.from(t!.ticketCifrado).toString("latin1")).not.toContain("token");

    // PDF
    expect(r.documento).toMatchObject({ estado: "DISPONIBLE" });
    const doc = await leerDocumento(e.ctx, e.org, c.id);
    expect(doc!.pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(doc!.sha256).toBe(r.documento!.sha256);
    expect(e.almacen.archivos.size).toBe(1);
  });

  it("numera de corrido: 1, 2, 3", async () => {
    const e = await crearEntorno(db);
    const numeros: (number | undefined)[] = [];
    for (let k = 0; k < 3; k++) numeros.push((await emitir(e, 6)).r.numero);
    expect(numeros).toEqual([1, 2, 3]);
    expect(e.sim.ultimo(e.cuit, 1, 6)).toBe(3);
    expect(e.sim.llamadasA("loginCms")).toHaveLength(1); // el ticket se reutiliza
  });

  it("cada tipo de comprobante tiene su propia secuencia", async () => {
    const e = await crearEntorno(db);
    expect((await emitir(e, 6)).r.numero).toBe(1);
    expect((await emitir(e, 1)).r.numero).toBe(1);
    expect((await emitir(e, 6)).r.numero).toBe(2);
  });

  it("aprobado con observaciones sigue siendo autorizado y las conserva", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "aprobar-con-observaciones", obs: [{ code: 10238, msg: "La CUIT receptora ingresada no existe." }] });
    const { c, r } = await emitir(e, 6);
    expect(r.estado).toBe("AUTORIZADO");
    expect(r.observaciones).toEqual([{ code: 10238, msg: "La CUIT receptora ingresada no existe." }]);
    const [aut] = await e.db.select().from(autorizaciones).where(eq(autorizaciones.comprobanteId, c.id));
    expect(aut!.observaciones).toEqual(r.observaciones);
  });
});

describe("idempotencia", () => {
  it("repetir el pedido con la misma clave devuelve lo mismo y NO vuelve a llamar a ARCA", async () => {
    const e = await crearEntorno(db);
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    const clave = claveNueva();
    const r1 = await pedir(e, c.id, clave);
    const r2 = await pedir(e, c.id, clave);
    expect(r2).toEqual(r1);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    expect(await resumen(e, c.id)).toEqual([[1, "AUTORIZADO"]]);
  });

  it("la misma clave para otro comprobante es un conflicto", async () => {
    const e = await crearEntorno(db);
    const clave = claveNueva();
    await emitir(e, 6, {}, clave);
    const otro = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    await expect(pedir(e, otro.id, clave)).rejects.toBeInstanceOf(ConflictoIdempotencia);
    expect(await estadoDe(e, otro.id)).toBe("BORRADOR");
  });

  it("otra clave para un comprobante ya pedido no emite de nuevo", async () => {
    const e = await crearEntorno(db);
    const { c } = await emitir(e, 6);
    await expect(pedir(e, c.id, claveNueva())).rejects.toBeInstanceOf(EstadoInvalido);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
  });

  it("dos pedidos simultáneos con la misma clave emiten una sola vez", async () => {
    const e = await crearEntorno(db);
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    const clave = claveNueva();
    const [a, b] = await Promise.all([pedir(e, c.id, clave), pedir(e, c.id, clave)]);
    expect([a.estado, b.estado].every((s) => s === "AUTORIZADO" || s === "ENVIANDO" || s === "PENDIENTE")).toBe(true);
    await procesarPendientes(e.ctx, e.org);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
    expect((await leerResultado(e.ctx, e.org, c.id)).estado).toBe("AUTORIZADO");
  });
});

describe("rechazo", () => {
  it("rechazo de ARCA: queda RECHAZADO con sus motivos, sin PDF y sin consumir el número", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "rechazar", obs: [{ code: 10246, msg: "Campo Condición Frente al IVA del receptor es obligatorio" }] });
    const { c, r } = await emitir(e, 6);
    expect(r.estado).toBe("RECHAZADO");
    expect(r.observaciones).toEqual([{ code: 10246, msg: "Campo Condición Frente al IVA del receptor es obligatorio" }]);
    expect(r.cae).toBeUndefined();
    expect(r.documento).toBeUndefined();
    expect(await resumen(e, c.id)).toEqual([[1, "RECHAZADO"]]);
    expect(await eventos(e, c.id)).toEqual(["BORRADOR_CREADO", "EMISION_SOLICITADA", "INTENTO_INICIADO", "ARCA_RECHAZO"]);
    expect(e.almacen.archivos.size).toBe(0);

    // El siguiente comprobante usa el número 1: el rechazado no consumió nada
    expect((await emitir(e, 6)).r.numero).toBe(1);
  });

  it("un rechazado es final: repetir el pedido devuelve lo mismo y no vuelve a ARCA", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "rechazar", obs: [{ code: 10246, msg: "x" }] });
    const clave = claveNueva();
    const { c, r } = await emitir(e, 6, {}, clave);
    expect(await pedir(e, c.id, clave)).toEqual(r);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    await expect(pedir(e, c.id, claveNueva())).rejects.toBeInstanceOf(EstadoInvalido);
  });

  it("una regla de ARCA (un monotributista no emite factura B) se refleja como rechazo", async () => {
    const e = await crearEntorno(db, { condicion: "MONOTRIBUTO" });
    const { r } = await emitir(e, 6);
    expect(r.estado).toBe("RECHAZADO");
    expect(r.observaciones!.map((o) => o.code)).toContain(90002);
  });

  it("un punto de venta no habilitado se rechaza (error de cabecera, sin arreglo)", async () => {
    const e = await crearEntorno(db, { ptosVenta: [1] });
    // ARCA real contesta 0 al consultar el último número de cualquier punto de venta: el problema aparece recién al emitir.
    const { c, r } = await emitir(e, 6, { puntoVenta: 2 });
    expect(r.estado).toBe("RECHAZADO");
    expect(r.errores!.map((x) => x.code)).toContain(90001);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    expect(await resumen(e, c.id)).toEqual([[1, "RECHAZADO"]]);
  });

  it("un borrador de un emisor que no es de la institución se rechaza con un error claro", async () => {
    const a = await crearEntorno(db);
    const b = await crearEntorno(db);
    await expect(crearBorrador(a.ctx, a.org, borrador(b, 6))).rejects.toBeInstanceOf(EmisorInexistente);
  });

  it("un borrador imposible de autorizar no llega a existir", async () => {
    const e = await crearEntorno(db);
    await expect(crearBorrador(e.ctx, e.org, borrador(e, 6, { impTotal: "1.00" }))).rejects.toBeInstanceOf(ArcaValidationError);
    expect(await e.db.select().from(comprobantes).where(eq(comprobantes.organizacionId, e.org))).toHaveLength(0);
  });

  it("un CUIT de receptor con dígito verificador incorrecto no llega a ser borrador (ARCA no lo valida)", async () => {
    const e = await crearEntorno(db);
    const base = borrador(e, 1);
    for (const docNro of ["20000000002", "11111111111", "20000000019"]) {
      await expect(crearBorrador(e.ctx, e.org, { ...base, receptor: { ...base.receptor, docTipo: 80, docNro } })).rejects.toThrow(/CUIT\/CUIL\/CDI válido/);
    }
    expect(await e.db.select().from(comprobantes).where(eq(comprobantes.organizacionId, e.org))).toHaveLength(0);
    // con un número válido sí se crea y se emite
    const c = await crearBorrador(e.ctx, e.org, { ...base, receptor: { ...base.receptor, docTipo: 80, docNro: "20000000001" } });
    expect((await pedir(e, c.id)).estado).toBe("AUTORIZADO");
  });

  it("un error de acceso (6xx) en el envío descarta el intento y deja el comprobante para reintentar", async () => {
    const e = await crearEntorno(db);
    let fallar = true;
    e.envolverGateway((real) => ({
      ...real,
      solicitarCae: async (c) =>
        fallar ? { resultado: null, observaciones: [], events: [], uncertain: false, errors: [{ code: 601, msg: "CUIT representada no incluida en token." }] } : real.solicitarCae(c),
    }));
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "ERROR_TECNICO_ARCA" });
    expect(await resumen(e, c.id)).toEqual([[1, "DESCARTADO"]]);
    fallar = false;
    const [r2] = await procesarPendientes(e.ctx, e.org);
    expect(r2).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(await resumen(e, c.id)).toEqual([[1, "DESCARTADO"], [2, "AUTORIZADO"]]);
  });
});

describe("resultado incierto", () => {
  it("timeout DESPUÉS de que ARCA autorizó: se concilia y se registra el CAE de ARCA, sin reenviar", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(r.cae).toBe(e.sim.autorizado(e.cuit, 1, 6, 1)!.cae);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1); // jamás se reenvió
    expect(e.sim.llamadasA("FECompConsultar")).toHaveLength(1);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
    expect(await resumen(e, c.id)).toEqual([[1, "AUTORIZADO"]]);
    expect(await eventos(e, c.id)).toEqual(["BORRADOR_CREADO", "EMISION_SOLICITADA", "INTENTO_INICIADO", "RESULTADO_INCIERTO", "CONCILIADO_AUTORIZADO", "DOCUMENTO_GENERADO"]);
    expect((await secuencia(e, 1, 6))?.ultimoNumeroAutorizado).toBe(1);
    expect(r.documento?.estado).toBe("DISPONIBLE");
  });

  it("502 de infraestructura pero ARCA SÍ procesó: el caso peligroso, se concilia", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "infra-despues", code: 502 });
    const { r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it.each(["http-500", "basura", "soap-fault"] as const)("%s sin procesar: ARCA no lo tiene, se descarta y se reenvía con el mismo número", async (tipo) => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo });
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "INTENTO_DESCARTADO", numero: 1 });
    expect(e.sim.todosLosAutorizados()).toHaveLength(0);
    expect(await resumen(e, c.id)).toEqual([[1, "DESCARTADO"]]);

    const [r2] = await procesarPendientes(e.ctx, e.org);
    expect(r2).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(await resumen(e, c.id)).toEqual([[1, "DESCARTADO"], [2, "AUTORIZADO"]]);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(2);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("si tampoco se puede consultar, el incierto bloquea la secuencia y el siguiente espera su turno", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
    e.sim.programar("FECompConsultar", { tipo: "timeout" });
    const a = await emitir(e, 6);
    expect(a.r).toMatchObject({ estado: "RESULTADO_INCIERTO", motivo: "ARCA_NO_DISPONIBLE", numero: 1 });
    expect(await resumen(e, a.c.id)).toEqual([[1, "INCIERTO"]]);

    // ARCA ya tiene el 1 pero la base no lo sabe: el siguiente NO debe tomarlo por inconsistencia ni numerar encima
    const b = await emitir(e, 6);
    expect(b.r).toMatchObject({ estado: "PENDIENTE", motivo: "SECUENCIA_OCUPADA" });
    expect((await secuencia(e, 1, 6))?.bloqueada).toBe(false);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);

    // Vuelve la conexión: se concilia el primero y recién ahí sale el segundo, en orden
    const resultados = await procesarPendientes(e.ctx, e.org);
    expect(resultados.map((r) => [r.estado, r.numero])).toEqual([["AUTORIZADO", 1], ["AUTORIZADO", 2]]);
    expect(e.sim.todosLosAutorizados()).toHaveLength(2);
    expect((await secuencia(e, 1, 6))?.ultimoNumeroAutorizado).toBe(2);
  });

  it("ARCA tiene en ese número un comprobante distinto: revisión humana, nunca se asume que es nuestro", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECAESolicitar", { tipo: "timeout" }); // no llega
    e.sim.programar("FECompConsultar", { tipo: "timeout" });
    const a = await emitir(e, 6);
    expect(a.r.estado).toBe("RESULTADO_INCIERTO");
    // Mientras tanto otro sistema (con su propio certificado) usó el número 1 con otro importe
    expect(await emitirPorFuera(e, 6, 1)).toBe("A");
    const r = await conciliar(e.ctx, e.org, a.c.id);
    expect(r.estado).toBe("REVISION_REQUERIDA");
    expect(r.detalle).toMatch(/ImpTotal/);
    expect(await resumen(e, a.c.id)).toEqual([[1, "INCIERTO"]]); // sigue bloqueando la secuencia
  });
});

describe("caídas de ARCA y de nuestro proceso", () => {
  it("ARCA caída al consultar el último número: queda PENDIENTE, sin intento, y se retoma", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" });
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "ARCA_NO_DISPONIBLE" });
    expect(await intentos(e, c.id)).toHaveLength(0);
    expect(await eventos(e, c.id)).toContain("ENVIO_POSPUESTO");
    const [r2] = await procesarPendientes(e.ctx, e.org);
    expect(r2).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
  });

  it("ticket vencido para ARCA pero no para nosotros: no se envía nada y al renovarlo se retoma", async () => {
    const e = await crearEntorno(db);
    await emitir(e, 6);
    e.reloj.sim = new Date(e.reloj.sim.getTime() + 13 * 3_600_000); // ARCA ya venció el ticket; nosotros todavía no lo sabemos
    const { r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "ARCA_NO_DISPONIBLE" });
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    e.reloj.ctx = new Date(e.reloj.sim); // ahora nuestro reloj también ve el ticket vencido: renueva
    const [r2] = await procesarPendientes(e.ctx, e.org);
    expect(r2).toMatchObject({ estado: "AUTORIZADO", numero: 2 });
    expect(e.sim.llamadasA("loginCms")).toHaveLength(2);
  });

  it("ticket en sus últimos minutos: se usa el que hay, sin pedir otro (ARCA rechaza un login mientras haya un ticket vigente)", async () => {
    const e = await crearEntorno(db);
    await emitir(e, 6); // primer login: ticket de 12 h
    e.avanzar(12 * 3_600_000 - 5 * 60_000); // faltan 5 minutos para que venza
    const { r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 2 });
    expect(e.sim.llamadasA("loginCms")).toHaveLength(1); // no intentó un login que ARCA iba a rechazar con coe.alreadyAuthenticated

    e.avanzar(6 * 60_000); // ahora sí venció: recién ahí se renueva
    const { r: r3 } = await emitir(e, 6);
    expect(r3).toMatchObject({ estado: "AUTORIZADO", numero: 3 });
    expect(e.sim.llamadasA("loginCms")).toHaveLength(2);
  });

  it.each([
    ["ARCA nunca lo recibió", false, "PENDIENTE", "INTENTO_DESCARTADO"],
    ["ARCA lo procesó antes de que cayera el proceso", true, "AUTORIZADO", undefined],
  ] as const)("el proceso se cae a mitad del envío y %s", async (_n, llego, estadoFinal, motivo) => {
    const e = await crearEntorno(db);
    e.envolverGateway((real) => ({
      ...real,
      solicitarCae: async (c) => {
        if (llego) await real.solicitarCae(c);
        return new Promise(() => undefined); // el proceso "muere" acá: nunca registra la respuesta
      },
    }));
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    void pedir(e, c.id); // queda colgado para siempre
    for (let k = 0; k < 200 && (await estadoDe(e, c.id)) !== "ENVIANDO"; k++) await new Promise((r) => setTimeout(r, 10));
    expect(await estadoDe(e, c.id)).toBe("ENVIANDO");

    // Mientras el intento es reciente, otro proceso no lo toca
    e.envolverGateway((real) => real);
    expect(await continuarEmision(e.ctx, e.org, c.id)).toMatchObject({ estado: "ENVIANDO", motivo: "EN_PROCESO" });

    // Pasado el plazo se lo considera abandonado, se pasa a incierto y se concilia
    e.avanzar(3 * 60_000);
    const r = await continuarEmision(e.ctx, e.org, c.id);
    expect(r.estado).toBe(estadoFinal);
    expect(r.motivo).toBe(motivo);
    if (llego) expect(r.cae).toBe(e.sim.autorizado(e.cuit, 1, 6, 1)!.cae);
    else expect((await continuarEmision(e.ctx, e.org, c.id)).estado).toBe("AUTORIZADO");
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("la gracia de conciliación evita descartar un intento demasiado reciente", async () => {
    const e = await crearEntorno(db);
    e.ctx.graciaConciliacionMs = 60_000;
    e.sim.programar("FECAESolicitar", { tipo: "timeout" });
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "RESULTADO_INCIERTO", motivo: "CONCILIACION_PREMATURA" });
    expect(await resumen(e, c.id)).toEqual([[1, "INCIERTO"]]);
    e.avanzar(2 * 60_000);
    expect((await conciliar(e.ctx, e.org, c.id)).motivo).toBe("INTENTO_DESCARTADO");
  });
});

describe("concurrencia", () => {
  it("dos comprobantes de la misma secuencia al mismo tiempo: sin duplicar ni saltear números", async () => {
    const e = await crearEntorno(db);
    const [c1, c2] = await Promise.all([crearBorrador(e.ctx, e.org, borrador(e, 6)), crearBorrador(e.ctx, e.org, borrador(e, 6))]);
    const [r1, r2] = await Promise.all([pedir(e, c1.id), pedir(e, c2.id)]);
    expect([r1.estado, r2.estado].every((s) => s === "AUTORIZADO" || s === "PENDIENTE")).toBe(true);
    await procesarPendientes(e.ctx, e.org);
    const finales = await Promise.all([leerResultado(e.ctx, e.org, c1.id), leerResultado(e.ctx, e.org, c2.id)]);
    expect(finales.map((f) => f.estado)).toEqual(["AUTORIZADO", "AUTORIZADO"]);
    expect(finales.map((f) => f.numero).sort()).toEqual([1, 2]);
    expect(e.sim.todosLosAutorizados().map((a) => a.nro).sort()).toEqual([1, 2]);
  });

  it("varias secuencias a la vez con el ticket vencido: un solo login (WSAA rechaza el segundo)", async () => {
    const e = await crearEntorno(db);
    const tipos = [1, 6, 11, 51];
    const cs = await Promise.all(tipos.map((t) => crearBorrador(e.ctx, e.org, borrador(e, t))));
    await Promise.all(cs.map((c) => pedir(e, c.id)));
    await procesarPendientes(e.ctx, e.org);
    expect(e.sim.llamadasA("loginCms")).toHaveLength(1);
  });
});

describe("numeración frente a ARCA", () => {
  it("una secuencia nueva adopta el último número que informa ARCA", async () => {
    const e = await crearEntorno(db);
    e.sim.fijarUltimo(e.cuit, 1, 6, 40);
    const { r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 41 });
    expect((await secuencia(e, 1, 6))?.ultimoNumeroAutorizado).toBe(41);
  });

  it("si otro sistema emite por fuera, la secuencia se bloquea y requiere revisión; sincronizarla y reintentar la destraba", async () => {
    const e = await crearEntorno(db);
    e.sim.fijarUltimo(e.cuit, 1, 6, 40);
    await emitir(e, 6); // 41

    e.sim.fijarUltimo(e.cuit, 1, 6, 45); // otro sistema emitió 42..45
    const b = await emitir(e, 6);
    expect(b.r.estado).toBe("REVISION_REQUERIDA");
    expect(b.r.detalle).toMatch(/45/);
    expect(b.r.detalle).toMatch(/41/);
    expect((await secuencia(e, 1, 6))).toMatchObject({ bloqueada: true });
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1); // nunca se intentó numerar encima

    // Reintentar sin sincronizar no sirve: la secuencia sigue bloqueada
    await resolverRevision(e.ctx, { org: e.org, comprobanteId: b.c.id, decision: "REINTENTAR", actor: randomUUID(), motivo: "probar" });
    expect((await procesarPendientes(e.ctx, e.org))[0]!.estado).toBe("REVISION_REQUERIDA");
    await resolverRevision(e.ctx, { org: e.org, comprobanteId: b.c.id, decision: "REINTENTAR", actor: randomUUID(), motivo: "verificado con contabilidad" });

    expect(await sincronizarSecuencia(e.ctx, { org: e.org, emisorId: e.emisorId, puntoVenta: 1, tipoComprobante: 6 })).toEqual({ ultimoAnterior: 41, ultimoNuevo: 45 });
    const [r] = await procesarPendientes(e.ctx, e.org);
    expect(r).toMatchObject({ estado: "AUTORIZADO", numero: 46 });
  });

  it("si ARCA informa un número MENOR que la base no se 'sincroniza': es una anomalía", async () => {
    const e = await crearEntorno(db);
    await emitir(e, 6);
    await emitir(e, 6); // base en 2
    e.sim.fijarUltimo(e.cuit, 1, 6, 1);
    await expect(sincronizarSecuencia(e.ctx, { org: e.org, emisorId: e.emisorId, puntoVenta: 1, tipoComprobante: 6 })).rejects.toBeInstanceOf(EstadoInvalido);
  });

  it("rechazar desde revisión deja el comprobante RECHAZADO y cierra la solicitud", async () => {
    const e = await crearEntorno(db);
    e.sim.fijarUltimo(e.cuit, 1, 6, 40);
    await emitir(e, 6);
    e.sim.fijarUltimo(e.cuit, 1, 6, 45);
    const b = await emitir(e, 6);
    const r = await resolverRevision(e.ctx, { org: e.org, comprobanteId: b.c.id, decision: "RECHAZAR", actor: randomUUID(), motivo: "duplicado" });
    expect(r.estado).toBe("RECHAZADO");
    expect(await eventos(e, b.c.id)).toContain("REVISION_RESUELTA");
    await expect(resolverRevision(e.ctx, { org: e.org, comprobanteId: b.c.id, decision: "REINTENTAR", actor: randomUUID(), motivo: "x" })).rejects.toBeInstanceOf(EstadoInvalido);
  });
});

describe("PDF", () => {
  it("si al emisor le faltan datos fiscales el comprobante igual queda autorizado y el PDF se regenera al corregirlos", async () => {
    const e = await crearEntorno(db, { sinDatosFiscales: true });
    const { c, r } = await emitir(e, 6);
    expect(r.estado).toBe("AUTORIZADO"); // lo fiscal no depende del PDF
    expect(r.documento?.estado).toBe("ERROR");
    expect(r.documento?.error).toMatch(/domicilio_comercial/);
    expect(await leerDocumento(e.ctx, e.org, c.id)).toBeNull();
    expect(await eventos(e, c.id)).toContain("DOCUMENTO_ERROR");

    await e.db.update(emisores).set({ domicilioComercial: "Calle 1", condicionIva: "IVA Responsable Inscripto" }).where(eq(emisores.id, e.emisorId));
    expect(await generarDocumento(e.ctx, e.org, c.id)).toMatchObject({ estado: "DISPONIBLE" });
    expect((await leerDocumento(e.ctx, e.org, c.id))!.pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("regenerar el PDF da exactamente el mismo archivo", async () => {
    const e = await crearEntorno(db);
    const { c, r } = await emitir(e, 1);
    const otra = await generarDocumento(e.ctx, e.org, c.id);
    expect(otra.sha256).toBe(r.documento!.sha256);
    expect(e.almacen.archivos.size).toBe(1); // misma clave: se sobrescribe con lo idéntico
  });

  it("el PDF de un emisor de homologación lleva la marca de agua; el de producción, no", async () => {
    const e = await crearEntorno(db); // el entorno de prueba es de homologación
    const { c } = await emitir(e, 6);
    const homologacion = await leerPdf((await leerDocumento(e.ctx, e.org, c.id))!.pdf);
    expect(homologacion.texto).toContain(MARCA_HOMOLOGACION);
    expect(homologacion.texto).toContain("CAE N°");

    await e.db.update(emisores).set({ ambiente: "produccion" }).where(eq(emisores.id, e.emisorId));
    expect(await generarDocumento(e.ctx, e.org, c.id)).toMatchObject({ estado: "DISPONIBLE" });
    const produccion = await leerPdf((await leerDocumento(e.ctx, e.org, c.id))!.pdf);
    expect(produccion.texto).not.toContain("SIN VALIDEZ FISCAL");
  });

  it("no se genera el PDF de un comprobante que no está autorizado", async () => {
    const e = await crearEntorno(db);
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    await expect(generarDocumento(e.ctx, e.org, c.id)).rejects.toBeInstanceOf(EstadoInvalido);
  });

  it("un documento alterado en el almacén se detecta al leerlo", async () => {
    const e = await crearEntorno(db);
    const { c } = await emitir(e, 6);
    const [clave] = [...e.almacen.archivos.keys()];
    e.almacen.archivos.set(clave!, Buffer.from("%PDF-1.3 adulterado"));
    await expect(leerDocumento(e.ctx, e.org, c.id)).rejects.toThrow(/sha256/);
  });

  it("una nota de crédito referencia la factura que corrige, en ARCA y en el PDF", async () => {
    const e = await crearEntorno(db);
    const f = await emitir(e, 1);
    const nc = await emitir(e, 3, { asociados: [{ tipo: facturaDelGrupo(3), puntoVenta: 1, numero: f.r.numero! }] });
    expect(nc.r.estado).toBe("AUTORIZADO");
    expect(e.sim.autorizado(e.cuit, 1, 3, 1)!.det.asoc).toEqual([{ tipo: 1, ptoVta: 1, nro: 1, cuit: undefined }]);
    expect(nc.r.documento?.estado).toBe("DISPONIBLE");
  });
});

describe("aislamiento entre instituciones", () => {
  it("otra institución no ve ni puede emitir un comprobante ajeno", async () => {
    const a = await crearEntorno(db);
    const b = await crearEntorno(db);
    const { c } = await emitir(a, 6);
    await expect(leerResultado(b.ctx, b.org, c.id)).rejects.toBeInstanceOf(ComprobanteInexistente);
    await expect(pedir(b, c.id)).rejects.toBeInstanceOf(ComprobanteInexistente);
    await expect(leerDocumento(b.ctx, b.org, c.id)).resolves.toBeNull();
  });
});
