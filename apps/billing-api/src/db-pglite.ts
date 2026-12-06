import { readFileSync } from "node:fs";
import { withOrg } from "@nahuellpalacio/billing-db";
import type { Contexto, Tx } from "@nahuellpalacio/billing-core";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

/** Postgres real (WASM) con las migraciones de @nahuellpalacio/billing-db aplicadas en orden. */
export async function crearDbPglite() {
  const pg = new PGlite();
  const dir = new URL("../../../packages/billing-db/drizzle/", import.meta.url);
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as { entries: { tag: string }[] };
  for (const e of journal.entries) {
    for (const stmt of readFileSync(new URL(`${e.tag}.sql`, dir), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await pg.exec(stmt);
    }
  }
  return drizzle(pg);
}

/** El rol de la aplicación (sin BYPASSRLS) y la institución fijada en cada transacción, como en producción. */
export function crearTransaccion(db: Awaited<ReturnType<typeof crearDbPglite>>): Contexto["transaccion"] {
  return (organizacion, fn) =>
    withOrg(db, organizacion, async (tx) => {
      await tx.execute(sql`set local role app_facturacion`);
      return fn(tx as Tx);
    });
}
