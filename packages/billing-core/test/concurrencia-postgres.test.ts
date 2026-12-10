/**
 * Concurrencia contra un Postgres REAL, con un pool de conexiones. PGlite tiene una sola conexión, así que no puede ejercitar el
 * bloqueo entre conexiones (FOR UPDATE, advisory locks, carreras sobre índices únicos): estas pruebas sí.
 *
 * Se saltean si no hay TEST_DATABASE_URL. Para correrlas con un Postgres descartable:
 *   node scripts/pg-temporal.mjs start
 *   TEST_DATABASE_URL=postgres://postgres@localhost:54329/postgres pnpm test
 *
 * Qué NO prueban: a ARCA (es el simulador, en el mismo proceso). Lo que se ejercita es la base y el orquestador.
 */
import { autorizaciones, comprobantes, intentosFiscales, solicitudesEmision } from "@nahuellpalacio/billing-db";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crearBorrador, leerResultado, procesarPendientes } from "../src";
import { borrador, claveNueva, crearEntorno, pedir, type Db, type Entorno } from "./entorno";
import { URL_PG, crearDbPostgres } from "./entorno-pg";

describe.skipIf(!URL_PG)("concurrencia contra un Postgres REAL (varias conexiones)", () => {
  let banco: Awaited<ReturnType<typeof crearDbPostgres>>;
  let db: Db;
  beforeAll(async () => {
    banco = await crearDbPostgres(URL_PG!);
    db = banco.db;
  });
  afterAll(async () => banco?.cerrar());

  const autorizadasDe = (e: Entorno) => db.select().from(autorizaciones).where(eq(autorizaciones.emisorId, e.emisorId));
  const n = (xs: Array<{ numero: number }>) => xs.map((x) => x.numero).sort((a, b) => a - b);

  /** Lo que haría un worker: reprocesar hasta que todos terminen (con tope, para que un bloqueo no cuelgue la prueba). */
  async function terminar(e: Entorno, ids: string[], workers = 1) {
    let rs: Array<{ estado: string; motivo?: string; observaciones?: Array<{ code: number; msg: string }>; errores?: Array<{ code: number; msg: string }> }> = [];
    for (let ronda = 0; ronda < 25; ronda++) {
      rs = await Promise.all(ids.map((id) => leerResultado(e.ctx, e.org, id)));
      if (rs.every((r) => r.estado === "AUTORIZADO")) return;
      await Promise.all(Array.from({ length: workers }, () => procesarPendientes(e.ctx, e.org)));
    }
    const resumen = rs.map((r) => `${r.estado}${r.motivo ? `/${r.motivo}` : ""}${[...(r.observaciones ?? []), ...(r.errores ?? [])].map((o) => ` [${o.code}: ${o.msg.slice(0, 70)}]`).join("")}`);
    throw new Error(`no terminaron todos tras 25 rondas de procesarPendientes. Estados: ${JSON.stringify(resumen)}`);
  }

  it("el pool usa conexiones distintas de verdad (si no, nada de lo demás probaría concurrencia)", async () => {
    const pids = await Promise.all(Array.from({ length: 10 }, () => banco.pool.query("select pg_backend_pid() as pid, pg_sleep(0.1)")));
    expect(new Set(pids.map((r) => r.rows[0].pid)).size).toBeGreaterThanOrEqual(5);
  });

  it("8 comprobantes de la misma secuencia pedidos a la vez: sin duplicar ni saltear números, un envío a ARCA por comprobante", async () => {
    const e = await crearEntorno(db);
    const cs = await Promise.all(Array.from({ length: 8 }, () => crearBorrador(e.ctx, e.org, borrador(e, 6))));
    await Promise.all(cs.map((c) => pedir(e, c.id)));
    await terminar(e, cs.map((c) => c.id), 2);

    expect(n(await autorizadasDe(e))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(e.sim.todosLosAutorizados().map((a) => a.nro).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(8); // ninguno se envió dos veces
  });

  it("el mismo comprobante y la misma clave de idempotencia desde 6 conexiones a la vez: se emite una sola vez", async () => {
    const e = await crearEntorno(db);
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    const clave = claveNueva();
    const resultados = await Promise.allSettled(Array.from({ length: 6 }, () => pedir(e, c.id, clave)));
    expect(resultados.filter((r) => r.status === "rejected")).toEqual([]); // ninguna conexión perdedora debe terminar en error
    await terminar(e, [c.id]);

    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(1);
    expect(await autorizadasDe(e)).toHaveLength(1);
    expect(await db.select().from(solicitudesEmision).where(eq(solicitudesEmision.comprobanteId, c.id))).toHaveLength(1);
  });

  it("el mismo comprobante con claves distintas a la vez: una sola emisión (los índices únicos deciden la carrera)", async () => {
    const e = await crearEntorno(db);
    const c = await crearBorrador(e.ctx, e.org, borrador(e, 6));
    const resultados = await Promise.allSettled(Array.from({ length: 5 }, () => pedir(e, c.id, claveNueva())));
    // las que pierden la carrera pueden devolver el estado actual o un error de estado inválido, pero NUNCA emitir otra vez
    for (const r of resultados) {
      if (r.status === "rejected") expect((r.reason as Error).name).toBe("EstadoInvalido");
    }
    await terminar(e, [c.id]);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
    expect(await autorizadasDe(e)).toHaveLength(1);
    expect(await db.select().from(intentosFiscales).where(eq(intentosFiscales.comprobanteId, c.id))).toHaveLength(1);
  });

  it("varias secuencias y muchas conexiones sin ticket: un solo login (el advisory lock serializa a través de conexiones)", async () => {
    const e = await crearEntorno(db);
    const tipos = [1, 6, 51, 1, 6, 51, 1, 6]; // tres secuencias, facturas que un emisor RI puede emitir según el simulador
    const cs = await Promise.all(tipos.map((t) => crearBorrador(e.ctx, e.org, borrador(e, t))));
    await Promise.all(cs.map((c) => pedir(e, c.id)));
    await terminar(e, cs.map((c) => c.id), 2);
    expect(e.sim.llamadasA("loginCms")).toHaveLength(1); // ARCA rechaza el segundo login: de haberlo, el sim lo habría contado igual
    expect(await autorizadasDe(e)).toHaveLength(8);
  });

  it("3 workers de procesarPendientes a la vez: ningún comprobante se envía dos veces", async () => {
    const e = await crearEntorno(db);
    const cs = await Promise.all(Array.from({ length: 6 }, () => crearBorrador(e.ctx, e.org, borrador(e, 6))));
    // se piden todos a la vez y los que no pudieron avanzar quedan pendientes, que es lo que los workers retoman
    await Promise.all(cs.map((c) => pedir(e, c.id)));
    await Promise.all([procesarPendientes(e.ctx, e.org), procesarPendientes(e.ctx, e.org), procesarPendientes(e.ctx, e.org)]);
    await terminar(e, cs.map((c) => c.id), 3);

    expect(n(await autorizadasDe(e))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(e.sim.llamadasA("FECAESolicitar")).toHaveLength(6);
    expect(new Set(e.sim.todosLosAutorizados().map((a) => a.cae)).size).toBe(6);
  });

  it("dos instituciones a la vez sobre las mismas conexiones: cada una ve solo lo suyo y la identidad no se filtra entre transacciones", async () => {
    const a = await crearEntorno(db);
    const b = await crearEntorno(db);
    for (const e of [a, b]) {
      const cs = await Promise.all(Array.from({ length: 3 }, () => crearBorrador(e.ctx, e.org, borrador(e, 6))));
      await Promise.all(cs.map((c) => pedir(e, c.id)));
      await terminar(e, cs.map((c) => c.id), 1);
    }
    // 60 lecturas alternadas, concurrentes, que reutilizan las conexiones del pool
    const lecturas = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const e = i % 2 === 0 ? a : b;
        return e.transaccion(e.org, (tx) => tx.select().from(comprobantes)).then((filas) => ({ org: e.org, filas }));
      }),
    );
    for (const l of lecturas) {
      expect(l.filas).toHaveLength(3);
      expect(l.filas.every((f) => f.organizacionId === l.org)).toBe(true);
    }
    // sin transacción de la aplicación, ninguna conexión del pool conserva la institución de una transacción anterior
    const sobrantes = await Promise.all(Array.from({ length: 20 }, () => banco.pool.query("select current_setting('app.organizacion_id', true) as org, pg_sleep(0.05)")));
    expect(sobrantes.every((r) => !r.rows[0].org)).toBe(true);
    // y, como superusuario, se ve todo: lo anterior fue RLS, no ausencia de datos
    expect((await db.select().from(comprobantes).where(inArray(comprobantes.organizacionId, [a.org, b.org])))).toHaveLength(6);
  });
});
