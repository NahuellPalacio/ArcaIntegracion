import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as s from "../src/schema";
import { conOrg, crearComprobante, crearDb, crearEmisor, falla, nuevaOrg, sinOrg, type Db } from "./helpers";

/**
 * La función de barrido es el único agujero en el aislamiento (RLS con FORCE) y existe para que un worker sepa qué instituciones tienen
 * trabajo atrasado. Estas pruebas verifican que funciona Y que no abre más de lo debido.
 *
 * Límite de PGlite: `SET LOCAL SESSION AUTHORIZATION` no se revierte al terminar la transacción (queda el usuario cambiado), así que
 * "la aplicación no puede convertirse en el rol del barrido" se prueba acá por el catálogo (membresías) y de verdad contra Postgres
 * real en las pruebas del worker.
 */
let db: Db;
const orgA = nuevaOrg();
const orgB = nuevaOrg();
const ids: Record<string, string> = {};
const denegado = /permission denied|permiso denegado/i;

type Estado = (typeof s.estadoComprobanteEnum.enumValues)[number];
async function nuevo(org: string, nombre: string, estado: Estado, over: Partial<typeof s.comprobantes.$inferInsert> = {}) {
  const c = await conOrg(db, org, async (tx) => {
    const [e] = await tx.select().from(s.emisores).limit(1);
    const emisor = e ?? (await crearEmisor(tx, org));
    return crearComprobante(tx, org, emisor.id, { estado, ...over });
  });
  ids[nombre] = c.id;
  return c;
}

const listar = (limite = 100, antiguedad = 0) =>
  sinOrg(db, async (tx) => (await tx.execute(sql`select * from facturacion.comprobantes_para_reprocesar(${limite}, ${antiguedad})`)).rows as Array<{ organizacion_id: string; comprobante_id: string; estado: string }>);

beforeAll(async () => {
  db = await crearDb();
  // creados en orden: la lista tiene que salir en este orden
  await nuevo(orgA, "a-pendiente-1", "PENDIENTE");
  await nuevo(orgB, "b-pendiente", "PENDIENTE");
  await nuevo(orgA, "a-incierto", "RESULTADO_INCIERTO");
  await nuevo(orgB, "b-enviando", "ENVIANDO");
  await nuevo(orgA, "a-pendiente-2", "PENDIENTE");
  // (un disparador reescribe actualizado_en en cada UPDATE: el comprobante viejo se crea ya con su fecha)
  await nuevo(orgA, "a-viejo", "PENDIENTE", { actualizadoEn: new Date(Date.now() - 2 * 3_600_000) });
  // los que NO se reprocesan solos
  await nuevo(orgA, "a-borrador", "BORRADOR");
  await nuevo(orgB, "b-revision", "REVISION_REQUERIDA");
});

describe("comprobantes_para_reprocesar", () => {
  it("la aplicación, sin institución fijada, ve el trabajo atrasado de TODAS las instituciones, en orden de creación", async () => {
    const r = await listar();
    expect(r.map((x) => x.comprobante_id)).toEqual([ids["a-pendiente-1"], ids["b-pendiente"], ids["a-incierto"], ids["b-enviando"], ids["a-pendiente-2"], ids["a-viejo"]]);
    expect(new Set(r.map((x) => x.organizacion_id))).toEqual(new Set([orgA, orgB]));
  });

  it("devuelve la institución y el estado de cada uno, y nada más (sin importes ni datos del receptor)", async () => {
    const [primero] = await listar();
    expect(Object.keys(primero!).sort()).toEqual(["comprobante_id", "estado", "organizacion_id"]);
    expect(primero).toMatchObject({ organizacion_id: orgA, comprobante_id: ids["a-pendiente-1"], estado: "PENDIENTE" });
  });

  it("solo los estados que procesarPendientes retoma: PENDIENTE, ENVIANDO y RESULTADO_INCIERTO", async () => {
    const r = await listar();
    expect([...new Set(r.map((x) => x.estado))].sort()).toEqual(["ENVIANDO", "PENDIENTE", "RESULTADO_INCIERTO"]);
    const lista = r.map((x) => x.comprobante_id);
    expect(lista).not.toContain(ids["a-borrador"]); // sin pedir emisión
    expect(lista).not.toContain(ids["b-revision"]); // espera a una persona
  });

  it("respeta el límite, y lo acota entre 1 y 1000 aunque pidan otra cosa", async () => {
    expect(await listar(2)).toHaveLength(2);
    expect(await listar(0)).toHaveLength(1);
    expect(await listar(-5)).toHaveLength(1);
    expect(await listar(1_000_000)).toHaveLength(6);
  });

  it("no toca lo que cambió hace muy poco (puede estar en vuelo en otro proceso)", async () => {
    expect((await listar(100, 3600)).map((x) => x.comprobante_id)).toEqual([ids["a-viejo"]]); // solo el de hace 2 horas
    expect(await listar(100, 0)).toHaveLength(6);
    expect(await listar(100, -100)).toHaveLength(6); // un valor negativo se trata como 0
    expect(await listar(100, 3 * 3600)).toHaveLength(0); // ni el de hace 2 horas, con 3 de antigüedad
  });
});

describe("el aislamiento sigue intacto", () => {
  it("la aplicación sin institución sigue sin ver NINGUNA fila directamente (la función no cambia eso)", async () => {
    const r = await sinOrg(db, async (tx) => (await tx.execute(sql`select count(*)::int as n from facturacion.comprobantes`)).rows[0] as { n: number });
    expect(r.n).toBe(0);
  });

  it("con institución fijada, la aplicación sigue viendo solo lo suyo", async () => {
    const r = await conOrg(db, orgA, async (tx) => (await tx.select().from(s.comprobantes)).map((c) => c.organizacionId));
    expect(r.length).toBeGreaterThan(0);
    expect(new Set(r)).toEqual(new Set([orgA]));
  });

  it("la aplicación puede EJECUTAR la función, y ningún rol de la aplicación es miembro del rol del barrido (no puede usarlo con SET ROLE)", async () => {
    const f = (await db.execute(sql`select has_function_privilege('app_facturacion', 'facturacion.comprobantes_para_reprocesar(integer,integer)', 'execute') as ejecuta`)).rows[0] as { ejecuta: boolean };
    expect(f.ejecuta).toBe(true);
    const miembros = (
      await db.execute(sql`
        select m.rolname as miembro from pg_auth_members am
        join pg_roles r on r.oid = am.roleid join pg_roles m on m.oid = am.member
        where r.rolname = 'facturacion_barrido'`)
    ).rows.map((x) => (x as { miembro: string }).miembro);
    expect(miembros).not.toContain("app_facturacion");
    expect(miembros.every((m) => m === "postgres")).toBe(true); // solo quien corrió la migración
    for (const rol of ["app_facturacion"]) {
      const r = (await db.execute(sql`select pg_has_role(${rol}, 'facturacion_barrido', 'member') as miembro, pg_has_role(${rol}, 'facturacion_barrido', 'usage') as usa`)).rows[0] as { miembro: boolean; usa: boolean };
      expect(r).toEqual({ miembro: false, usa: false });
    }
  });

  it("un rol cualquiera (PUBLIC) no puede ejecutarla", async () => {
    await db.execute(sql`do $$ begin if not exists (select 1 from pg_roles where rolname = 'intruso') then create role intruso nologin; end if; end $$`);
    await db.execute(sql`grant usage on schema facturacion to intruso`);
    await falla(
      db.transaction(async (tx) => {
        await tx.execute(sql`set local role intruso`);
        await tx.execute(sql`select * from facturacion.comprobantes_para_reprocesar()`);
      }),
      denegado,
    );
  });

  it("el rol del barrido lee solo cinco columnas de comprobantes y no escribe nada ni lee otras tablas", async () => {
    const comoBarrido = (consulta: ReturnType<typeof sql>) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local role facturacion_barrido`);
        return tx.execute(consulta);
      });
    expect((await comoBarrido(sql`select organizacion_id, id, estado, creado_en, actualizado_en from facturacion.comprobantes`)).rows.length).toBeGreaterThan(0);
    await falla(comoBarrido(sql`select payload_congelado from facturacion.comprobantes`), denegado);
    await falla(comoBarrido(sql`select imp_total from facturacion.comprobantes`), denegado);
    await falla(comoBarrido(sql`select doc_nro from facturacion.comprobantes`), denegado);
    await falla(comoBarrido(sql`select * from facturacion.comprobantes`), denegado);
    await falla(comoBarrido(sql`select * from facturacion.emisores`), denegado);
    await falla(comoBarrido(sql`select * from facturacion.credenciales_arca`), denegado);
    await falla(comoBarrido(sql`select * from facturacion.autorizaciones`), denegado);
    await falla(comoBarrido(sql`update facturacion.comprobantes set estado = 'RECHAZADO'`), denegado);
    await falla(comoBarrido(sql`delete from facturacion.comprobantes`), denegado);
  });
});

describe("la definición de la función", () => {
  it("es SECURITY DEFINER, de un rol sin login y sin BYPASSRLS, con search_path fijo y sin EXECUTE público", async () => {
    const f = (
      await db.execute(sql`
        select p.prosecdef as definer, r.rolname as dueno, r.rolcanlogin as login, r.rolbypassrls as bypass, r.rolsuper as superusuario,
               p.proconfig as config, has_function_privilege('public', p.oid, 'execute') as publico,
               has_function_privilege('app_facturacion', p.oid, 'execute') as app
        from pg_proc p join pg_roles r on r.oid = p.proowner
        where p.proname = 'comprobantes_para_reprocesar'`)
    ).rows[0] as { definer: boolean; dueno: string; login: boolean; bypass: boolean; superusuario: boolean; config: string[]; publico: boolean; app: boolean };
    expect(f).toMatchObject({ definer: true, dueno: "facturacion_barrido", login: false, bypass: false, superusuario: false, publico: false, app: true });
    expect(f.config.join(" ")).toMatch(/search_path=pg_catalog, pg_temp/);
  });

  it("el dueño no puede crear objetos en el esquema (el CREATE temporal de la migración se revocó)", async () => {
    const r = (await db.execute(sql`select has_schema_privilege('facturacion_barrido', 'facturacion', 'create') as puede`)).rows[0] as { puede: boolean };
    expect(r.puede).toBe(false);
  });
});
