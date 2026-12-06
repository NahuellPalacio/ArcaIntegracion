import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ejecuta `fn` dentro de una transacción con la institución fijada para RLS.
 * `set_config(..., true)` vale solo hasta el final de la transacción, así que el valor no se filtra
 * a otra conexión del pool. Los workers de pg-boss deben llamar a esto con la organización del trabajo.
 */
export async function withOrg<TQueryResult extends PgQueryResultHKT, TSchema extends Record<string, unknown>, T>(
  db: PgDatabase<TQueryResult, TSchema>,
  organizacionId: string,
  fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(organizacionId)) throw new Error("organizacionId inválido");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organizacion_id', ${organizacionId}, true)`);
    return fn(tx);
  });
}
