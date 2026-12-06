/**
 * El worker contra un Postgres REAL y pg-boss de verdad (la cola vive en Postgres: no hay forma de probarla con PGlite), con el
 * ARCA simulado. Se saltean si no hay TEST_DATABASE_URL; para correrlas: `pnpm test:pg` en packages/billing-core levanta un
 * clúster descartable, o TEST_DATABASE_URL=postgres://… pnpm test aquí.
 */
import { randomUUID } from "node:crypto";
import { PgBoss } from "pg-boss";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Contexto } from "@app/billing-core";
import { leerResultado } from "@app/billing-core";
import { crearEntorno, emitir, emitirPorFuera, type Entorno } from "../../billing-core/test/entorno";
import { URL_PG, crearDbPostgres } from "../../billing-core/test/entorno-pg";
import { COLA_BARRIDO, COLA_REPROCESO, crearWorker, type Atrasado, type InfoTrabajo, type OpcionesWorker, type Worker } from "../src";

describe.skipIf(!URL_PG)("worker contra Postgres real + pg-boss", () => {
  let banco: Awaited<ReturnType<typeof crearDbPostgres>>;
  let urlBase: string; // la base de ESTA corrida
  let poolApp: pg.Pool; // conecta como un usuario de login de la aplicación (miembro de app_facturacion, sin BYPASSRLS)
  const rolLogin = `app_login_${randomUUID().replace(/-/g, "").slice(0, 8)}`; // los roles son del clúster, no de la base: uno por corrida
  const abiertos: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    banco = await crearDbPostgres(URL_PG!);
    const u = new URL(URL_PG!);
    u.pathname = `/${banco.nombre}`;
    urlBase = u.toString();
    await banco.pool.query(`create role ${rolLogin} login in role app_facturacion`);
    const ua = new URL(urlBase);
    ua.username = rolLogin;
    poolApp = new pg.Pool({ connectionString: ua.toString(), max: 4 });
  });
  afterEach(async () => {
    for (const f of abiertos.splice(0)) await f();
  });
  afterAll(async () => {
    await poolApp?.end();
    await banco?.cerrar();
    const admin = new pg.Client({ connectionString: URL_PG });
    await admin.connect();
    await admin.query(`drop role if exists ${rolLogin}`).finally(() => admin.end());
  });

  /** Como la aplicación real: un usuario de login (no un superusuario con SET ROLE), llamando a la función del barrido. */
  const listarAtrasados = async (limite: number, antiguedad: number): Promise<Atrasado[]> =>
    (await poolApp.query("select * from facturacion.comprobantes_para_reprocesar($1, $2)", [limite, antiguedad])).rows.map((r) => ({ org: r.organizacion_id, comprobanteId: r.comprobante_id, estado: r.estado }));

  const ctxMulti = (es: Entorno[]): Contexto => {
    const porOrg = new Map(es.map((e) => [e.org, e]));
    return { ...es[0]!.ctx, gateway: (emisor) => porOrg.get(emisor.organizacionId)!.ctx.gateway(emisor) };
  };

  interface Armado { worker: Worker; boss: PgBoss; avisos: { revisar: InfoTrabajo[]; fallar: Array<InfoTrabajo & { razon: string }> }; registros: string[] }
  const REINTENTA = /se reintenta/; // "el reproceso falló, se reintenta" y "el comprobante todavía no terminó, se reintenta"
  async function armar(ctx: Contexto, o: Partial<OpcionesWorker> = {}, schema = `pgboss_${randomUUID().replace(/-/g, "").slice(0, 10)}`): Promise<Armado> {
    const boss = new PgBoss({ connectionString: urlBase, schema });
    const avisos: Armado["avisos"] = { revisar: [], fallar: [] };
    const registros: string[] = []; // lo que dice el worker, para afirmar sobre el CAMINO que siguió y no solo sobre el resultado final
    const worker = crearWorker({
      boss,
      ctx,
      log: { info: (m) => void registros.push(m), warn: (m) => void registros.push(m), error: (m) => void registros.push(m) },
      listarAtrasados,
      sondeoSegundos: 0.5,
      reintentos: { limite: 2, demoraSegundos: 1, demoraMaximaSegundos: 2 },
      barrido: { cron: "0 0 1 1 *", antiguedadSegundos: 0 }, // el barrido en la prueba se dispara a mano
      alRevisar: (i) => void avisos.revisar.push(i),
      alFallar: (i) => void avisos.fallar.push(i),
      ...o,
    });
    await worker.iniciar();
    abiertos.push(() => worker.detener(5_000));
    return { worker, boss, avisos, registros };
  }

  const esperar = async <T>(f: () => Promise<T | false | undefined>, ms = 25_000, que = "la condición"): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const r = await f();
      if (r) return r;
      if (Date.now() - t0 > ms) throw new Error(`pasaron ${ms} ms y no se cumplió: ${que}`);
      await new Promise((r2) => setTimeout(r2, 150));
    }
  };
  const estadoDe = (e: Entorno, id: string) => leerResultado(e.ctx, e.org, id);
  const pendiente = async (e: Entorno) => {
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" }); // ARCA no contesta una vez: el comprobante queda PENDIENTE
    const { c, r } = await emitir(e, 6);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "ARCA_NO_DISPONIBLE" });
    return c;
  };

  it("retoma un comprobante que quedó pendiente y lo autoriza", async () => {
    const e = await crearEntorno(banco.db);
    const c = await pendiente(e);
    const { worker } = await armar(e.ctx);
    expect(await worker.encolar(e.org, c.id)).toBeTypeOf("string");
    const r = await esperar(async () => (await estadoDe(e, c.id)).estado === "AUTORIZADO" && (await estadoDe(e, c.id)), 25_000, "que se autorice");
    expect(r.numero).toBe(1);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
  });

  it("un rechazo de ARCA también termina el trabajo: sin reintentos y sin alarma", async () => {
    const e = await crearEntorno(banco.db); // emisor RI: el simulador rechaza una Factura C
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" });
    const { c, r } = await emitir(e, 11);
    expect(r).toMatchObject({ estado: "PENDIENTE", motivo: "ARCA_NO_DISPONIBLE" });
    const { worker, avisos, registros } = await armar(e.ctx, { reintentos: { limite: 3, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await worker.encolar(e.org, c.id);
    await esperar(async () => (await estadoDe(e, c.id)).estado === "RECHAZADO", 25_000, "que ARCA lo rechace");
    await esperar(async () => registros.includes("comprobante terminado"), 10_000, "que el worker lo dé por terminado");
    await new Promise((r2) => setTimeout(r2, 3_000)); // si lo tratara como falla, reintentaría o avisaría
    expect(registros.filter((m) => m === "comprobante terminado")).toHaveLength(1);
    expect(registros.filter((m) => REINTENTA.test(m))).toEqual([]); // el trabajo terminó a la primera: ningún reintento
    expect(avisos.fallar).toHaveLength(0);
    expect(avisos.revisar).toHaveLength(0);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1); // se mandó una sola vez
  });

  it("si la cola ya existía con otra política, frena al arrancar en vez de seguir con una deduplicación distinta de la que se cree", async () => {
    const e = await crearEntorno(banco.db);
    const schema = `pgboss_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const previa = new PgBoss({ connectionString: urlBase, schema });
    await previa.start();
    await previa.createQueue(COLA_REPROCESO, { policy: "standard" });
    await previa.stop({ graceful: true, timeout: 3_000 });
    const boss = new PgBoss({ connectionString: urlBase, schema });
    const w = crearWorker({ boss, ctx: e.ctx, listarAtrasados, sondeoSegundos: 0.5 });
    await expect(w.iniciar()).rejects.toThrow(/política "standard"/);
    await boss.stop({ graceful: false, timeout: 3_000 });
  });

  it("no encola dos veces lo mismo mientras el primero espera (un trabajo por comprobante)", async () => {
    const e = await crearEntorno(banco.db);
    const c = await pendiente(e);
    const { worker } = await armar(e.ctx, { concurrencia: 1 });
    const a = await worker.encolar(e.org, c.id, { demoraSegundos: 60 }); // queda esperando
    const b = await worker.encolar(e.org, c.id, { demoraSegundos: 60 });
    expect(a).toBeTypeOf("string");
    expect(b).toBeNull();
    // y otro comprobante sí
    expect(await worker.encolar(e.org, randomUUID(), { demoraSegundos: 60 })).toBeTypeOf("string");
  });

  it("el barrido encuentra, en VARIAS instituciones, lo que nadie encoló (con un usuario de login de la aplicación)", async () => {
    const e1 = await crearEntorno(banco.db);
    const e2 = await crearEntorno(banco.db);
    const c1 = await pendiente(e1);
    const c2 = await pendiente(e2);
    const { worker } = await armar(ctxMulti([e1, e2]));
    expect(await worker.barrer()).toBeGreaterThanOrEqual(2);
    await esperar(async () => (await estadoDe(e1, c1.id)).estado === "AUTORIZADO" && (await estadoDe(e2, c2.id)).estado === "AUTORIZADO", 25_000, "que se autoricen los dos");
    expect(e1.sim.todosLosAutorizados()).toHaveLength(1);
    expect(e2.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("el barrido no toca lo que cambió hace muy poco", async () => {
    const e = await crearEntorno(banco.db);
    await pendiente(e);
    const { worker } = await armar(e.ctx, { barrido: { cron: "0 0 1 1 *", antiguedadSegundos: 3600 } });
    expect(await worker.barrer()).toBe(0);
  });

  it("la pasada programada del barrido (el trabajo de la cola) también encola y se procesa", async () => {
    const e = await crearEntorno(banco.db);
    const c = await pendiente(e);
    const { boss } = await armar(e.ctx);
    await boss.send(COLA_BARRIDO, {});
    await esperar(async () => (await estadoDe(e, c.id)).estado === "AUTORIZADO", 25_000, "que el barrido lo encole y se autorice");
  });

  it("si ARCA sigue caída reintenta con espera, y apenas vuelve lo autoriza", async () => {
    const e = await crearEntorno(banco.db);
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" }, { veces: 2 }); // la 1.ª la gasta emitir(); la 2.ª, el primer intento del worker
    const { c } = await emitir(e, 6);
    expect((await estadoDe(e, c.id)).estado).toBe("PENDIENTE");
    const { worker } = await armar(e.ctx, { reintentos: { limite: 3, demoraSegundos: 1, demoraMaximaSegundos: 2 } });
    await worker.encolar(e.org, c.id);
    await esperar(async () => (await estadoDe(e, c.id)).estado === "AUTORIZADO", 30_000, "que se autorice en un reintento");
    expect(e.sim.llamadasA("FECompUltimoAutorizado").length).toBeGreaterThanOrEqual(3); // emitir + intento fallido + reintento
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1); // y aun así se envió UNA sola vez
  });

  it("si se agotan los reintentos: pasa a la cola de fallidos, avisa, el comprobante NO se pierde y el barrido lo retoma", async () => {
    const e = await crearEntorno(banco.db);
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" }, { veces: 100 });
    const { c } = await emitir(e, 6);
    const { worker, avisos } = await armar(e.ctx, { reintentos: { limite: 1, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await worker.encolar(e.org, c.id);
    const fallo = await esperar(async () => avisos.fallar[0], 30_000, "el aviso de reintentos agotados");
    expect(fallo).toMatchObject({ org: e.org, comprobanteId: c.id });
    expect((await estadoDe(e, c.id)).estado).toBe("PENDIENTE"); // sigue pendiente en la base: no se perdió
    // ARCA vuelve; el barrido lo encuentra de nuevo
    e.sim.limpiarFallas();
    expect(await worker.barrer()).toBeGreaterThanOrEqual(1);
    await esperar(async () => (await estadoDe(e, c.id)).estado === "AUTORIZADO", 30_000, "que el barrido lo recupere");
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("un comprobante que espera a una persona (REVISION_REQUERIDA) no se reintenta: avisa una sola vez", async () => {
    const e = await crearEntorno(banco.db);
    // El pedido queda incierto (ARCA no contestó ni al envío ni a la consulta) y, mientras tanto, otro sistema usa ese mismo número
    // con otro importe: al conciliar, el worker encuentra un comprobante DISTINTO y lo deja para una persona.
    e.sim.programar("FECAESolicitar", { tipo: "timeout" });
    e.sim.programar("FECompConsultar", { tipo: "timeout" });
    const { c, r } = await emitir(e, 6);
    expect(r.estado).toBe("RESULTADO_INCIERTO");
    expect(await emitirPorFuera(e, 6, 1)).toBe("A");
    const { worker, avisos } = await armar(e.ctx, { reintentos: { limite: 3, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await worker.encolar(e.org, c.id);
    await esperar(async () => avisos.revisar.length > 0, 20_000, "el aviso de revisión");
    await new Promise((r2) => setTimeout(r2, 4_000)); // si reintentara, avisaría de nuevo
    expect(avisos.revisar).toHaveLength(1);
    expect(avisos.revisar[0]).toMatchObject({ org: e.org, comprobanteId: c.id, intentos: 1 });
    expect(avisos.fallar).toHaveLength(0);
    expect((await estadoDe(e, c.id)).estado).toBe("REVISION_REQUERIDA"); // el worker no lo decide
    // Dos envíos en total: el original, que se perdió, y el del otro sistema (emitirPorFuera también pasa por el simulador).
    // Si el worker hubiera reenviado a ciegas al mismo número habría un tercero.
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(2);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1); // solo el del otro sistema
  });

  it("un comprobante inexistente va directo a fallidos, sin reintentar", async () => {
    const e = await crearEntorno(banco.db);
    const { worker, avisos, registros } = await armar(e.ctx, { reintentos: { limite: 5, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    const fantasma = randomUUID();
    await worker.encolar(e.org, fantasma);
    const f = await esperar(async () => avisos.fallar[0], 20_000, "el aviso de fallido");
    expect(f).toMatchObject({ org: e.org, comprobanteId: fantasma });
    await new Promise((r2) => setTimeout(r2, 3_000));
    expect(avisos.fallar).toHaveLength(1);
    // el camino: UNA sola pasada del worker, que lo mandó directo a fallidos; con 5 reintentos disponibles no se gastó ninguno
    expect(registros.filter((m) => m.startsWith("reproceso sin arreglo"))).toHaveLength(1);
    expect(registros.filter((m) => REINTENTA.test(m))).toEqual([]);
  });

  it("un pedido mal formado en la cola va directo a fallidos", async () => {
    const e = await crearEntorno(banco.db);
    const { boss, avisos, registros } = await armar(e.ctx, { reintentos: { limite: 5, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await boss.send(COLA_REPROCESO, { org: "no-es-un-uuid", comprobanteId: 42 });
    await esperar(async () => avisos.fallar[0], 20_000, "el aviso de fallido");
    await new Promise((r2) => setTimeout(r2, 2_500));
    // el pedido se descarta por mal formado ANTES de tocar la base, y de una vez: ningún reintento
    expect(registros.filter((m) => m.startsWith("pedido de reproceso mal formado"))).toHaveLength(1);
    expect(registros.filter((m) => REINTENTA.test(m))).toEqual([]);
    expect(avisos.fallar).toHaveLength(1);
  });

  it("dos workers (dos procesos) sobre la misma cola: cada comprobante se envía a ARCA una sola vez", async () => {
    const e = await crearEntorno(banco.db);
    const cs: Array<{ id: string }> = [];
    e.sim.programar("FECompUltimoAutorizado", { tipo: "timeout" }, { veces: 6 });
    for (let i = 0; i < 6; i++) cs.push((await emitir(e, 6)).c);
    const schema = `pgboss_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const a = await armar(e.ctx, {}, schema);
    const b = await armar(e.ctx, {}, schema);
    for (const c of cs) await (Math.random() < 0.5 ? a.worker : b.worker).encolar(e.org, c.id);
    await esperar(async () => (await Promise.all(cs.map((c) => estadoDe(e, c.id)))).every((r) => r.estado === "AUTORIZADO"), 40_000, "que se autoricen los seis");
    expect(a.avisos.fallar.length + b.avisos.fallar.length).toBe(0); // esperar el turno de la secuencia no es una falla
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(6);
    expect(new Set((await Promise.all(cs.map((c) => estadoDe(e, c.id)))).map((r) => r.numero)).size).toBe(6);
  });

  it("esperar el turno de la secuencia no gasta reintentos ni da falsas alarmas, y cuando se libera sigue", async () => {
    const e = await crearEntorno(banco.db);
    // A: ARCA lo procesó pero no lo sabemos (incierto): bloquea la numeración. B: espera su turno.
    e.sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
    e.sim.programar("FECompConsultar", { tipo: "timeout" });
    const a = await emitir(e, 6);
    expect(a.r.estado).toBe("RESULTADO_INCIERTO");
    const b = await emitir(e, 6);
    expect(b.r).toMatchObject({ estado: "PENDIENTE", motivo: "SECUENCIA_OCUPADA" });

    // Sin NINGÚN reintento disponible: si esperar contara como falla, B iría a la cola de fallidos en el primer intento.
    const { worker, avisos } = await armar(e.ctx, { reintentos: { limite: 0, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await worker.encolar(e.org, b.c.id);
    await new Promise((r2) => setTimeout(r2, 5_000)); // varias vueltas esperando el turno
    expect(avisos.fallar).toHaveLength(0);
    expect((await estadoDe(e, b.c.id)).estado).toBe("PENDIENTE");

    // Se libera la numeración (A se concilia) y B sigue solo, sin que nadie lo vuelva a encolar
    await worker.encolar(e.org, a.c.id);
    await esperar(async () => (await estadoDe(e, a.c.id)).estado === "AUTORIZADO" && (await estadoDe(e, b.c.id)).estado === "AUTORIZADO", 40_000, "que se autoricen A y B");
    expect([(await estadoDe(e, a.c.id)).numero, (await estadoDe(e, b.c.id)).numero]).toEqual([1, 2]);
    expect(avisos.fallar).toHaveLength(0);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(2); // uno por comprobante
  });

  it("si un comprobante lleva demasiado esperando su turno, cuenta como falla y avisa (algo está trabado de verdad)", async () => {
    const e = await crearEntorno(banco.db);
    e.sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
    e.sim.programar("FECompConsultar", { tipo: "timeout" }, { veces: 100 }); // A queda incierto y NO se puede conciliar: la numeración no se libera
    const a = await emitir(e, 6);
    expect(a.r.estado).toBe("RESULTADO_INCIERTO");
    const b = await emitir(e, 6);
    expect(b.r.motivo).toBe("SECUENCIA_OCUPADA");
    const { worker, avisos } = await armar(e.ctx, { maxEsperas: 2, reintentos: { limite: 0, demoraSegundos: 1, demoraMaximaSegundos: 1 } });
    await worker.encolar(e.org, b.c.id);
    const f = await esperar(async () => avisos.fallar[0], 40_000, "el aviso de que lleva demasiado esperando");
    expect(f).toMatchObject({ org: e.org, comprobanteId: b.c.id });
    expect((await estadoDe(e, b.c.id)).estado).toBe("PENDIENTE"); // sigue sin perderse
  });

  it("la conexión real de la aplicación ve el trabajo de todos pero ninguna fila directamente, y no puede convertirse en el rol del barrido", async () => {
    const e = await crearEntorno(banco.db);
    await pendiente(e);
    const directo = await poolApp.query("select count(*)::int as n from facturacion.comprobantes");
    expect(directo.rows[0].n).toBe(0); // RLS: sin institución no ve nada
    expect((await listarAtrasados(100, 0)).length).toBeGreaterThanOrEqual(1); // pero la función sí
    await expect(poolApp.query("set role facturacion_barrido")).rejects.toThrow(/permission denied|permiso denegado/i); // SET ROLE se verifica contra el usuario de la sesión
    await expect(poolApp.query("select * from facturacion.emisores")).resolves.toMatchObject({ rows: [] }); // y de otras tablas, nada
    // una función con search_path propio: un usuario no puede secuestrarla con un esquema suyo
    const c = await poolApp.connect();
    try {
      await c.query("create temp table comprobantes (organizacion_id uuid, id uuid, estado text, creado_en timestamptz, actualizado_en timestamptz)");
      await c.query("set search_path = pg_temp, public");
      const r = await c.query("select count(*)::int as n from facturacion.comprobantes_para_reprocesar(100, 0)");
      expect(r.rows[0].n).toBeGreaterThanOrEqual(1); // usó la tabla real, no la temporal vacía
    } finally {
      c.release();
    }
  });

  it("iniciar dos veces no duplica los trabajadores, y detener() deja de procesar", async () => {
    const e = await crearEntorno(banco.db);
    const c = await pendiente(e);
    const { worker } = await armar(e.ctx);
    await worker.iniciar(); // idempotente
    await worker.detener(5_000);
    await worker.encolar(e.org, c.id).catch(() => undefined); // ya cerrado: puede fallar, y está bien
    await new Promise((r2) => setTimeout(r2, 2_500));
    expect((await estadoDe(e, c.id)).estado).toBe("PENDIENTE"); // nadie lo procesó
  });

  it("encolar rechaza ids que no son uuid, sin tocar la cola", async () => {
    const e = await crearEntorno(banco.db);
    const { worker } = await armar(e.ctx);
    await expect(worker.encolar("x", randomUUID())).rejects.toThrow(/uuid/);
    await expect(worker.encolar(e.org, "'; drop table x;--")).rejects.toThrow(/uuid/);
  });
});
