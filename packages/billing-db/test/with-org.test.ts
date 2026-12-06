import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { withOrg } from "../src/with-org";
import { crearDb } from "./helpers";

describe("withOrg", () => {
  it("rechaza un identificador que no sea uuid, antes de tocar la base", async () => {
    const db = await crearDb();
    await expect(withOrg(db, "1'; drop table x;--", async () => 1)).rejects.toThrow(/inválido/);
  });

  it("el valor no se filtra fuera de la transacción", async () => {
    const db = await crearDb();
    const org = "11111111-1111-4111-8111-111111111111";
    await withOrg(db, org, async (tx) => {
      const r = await tx.execute(sql`select current_setting('app.organizacion_id', true) as v`);
      expect((r.rows[0] as { v: string }).v).toBe(org);
    });
    const fuera = await db.execute(sql`select nullif(current_setting('app.organizacion_id', true), '') as v`);
    expect((fuera.rows[0] as { v: string | null }).v).toBeNull();
  });
});
