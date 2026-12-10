import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

/** URL de un Postgres REAL con permiso para crear bases (ver scripts/pg-temporal.mjs). Sin ella, las pruebas de concurrencia se saltean. */
export const URL_PG = process.env["TEST_DATABASE_URL"];

/**
 * Una base nueva y vacía, con las migraciones aplicadas en orden, hablando con un Postgres REAL a través de un pool de conexiones:
 * lo que PGlite (una sola conexión) no puede ejercitar (FOR UPDATE, advisory locks, carreras sobre índices únicos).
 * Se conecta como el usuario que da la URL (superusuario en el clúster descartable); la aplicación igual entra con el rol
 * `app_facturacion` en cada transacción, como en producción (ver `crearEntorno`).
 */
export async function crearDbPostgres(urlAdmin: string, conexiones = 20) {
  const nombre = `arca_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = async <T>(f: (c: pg.Client) => Promise<T>) => {
    const c = new pg.Client({ connectionString: urlAdmin });
    await c.connect();
    try {
      return await f(c);
    } finally {
      await c.end();
    }
  };
  await admin((c) => c.query(`create database ${nombre}`));

  const url = new URL(urlAdmin);
  url.pathname = `/${nombre}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: conexiones });

  const dir = new URL("../../billing-db/drizzle/", import.meta.url);
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as { entries: { tag: string }[] };
  for (const e of journal.entries) {
    for (const stmt of readFileSync(new URL(`${e.tag}.sql`, dir), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await pool.query(stmt);
    }
  }
  return {
    db: drizzle(pool),
    pool,
    nombre,
    /** Cierra el pool y borra la base. */
    async cerrar() {
      await pool.end();
      await admin((c) => c.query(`drop database if exists ${nombre} with (force)`));
    },
  };
}
