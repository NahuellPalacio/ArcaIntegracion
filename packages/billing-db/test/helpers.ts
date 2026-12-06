import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { expect } from "vitest";
import * as s from "../src/schema";
import { withOrg } from "../src/with-org";

export type Db = Awaited<ReturnType<typeof crearDb>>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Postgres real (WASM) con las migraciones de /drizzle aplicadas en orden, como en producción. */
export async function crearDb() {
  const pg = new PGlite();
  const dir = new URL("../drizzle/", import.meta.url);
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as { entries: { tag: string }[] };
  for (const e of journal.entries) {
    const text = readFileSync(new URL(`${e.tag}.sql`, dir), "utf8");
    for (const stmt of text.split("--> statement-breakpoint")) {
      if (stmt.trim()) await pg.exec(stmt);
    }
  }
  return drizzle(pg);
}

/** Opera como la aplicación: rol sin BYPASSRLS y con la institución fijada. */
export function conOrg<T>(db: Db, org: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withOrg(db, org, async (tx) => {
    await tx.execute(sql`set local role app_facturacion`);
    return fn(tx as Tx);
  });
}

/** Opera como la aplicación pero SIN institución fijada. */
export function sinOrg<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local role app_facturacion`);
    return fn(tx);
  });
}

/** Afirma que la promesa falla con un error de Postgres cuyo texto (o el de su causa) coincide. */
export async function falla(p: Promise<unknown>, patron: RegExp) {
  let error: unknown;
  try {
    await p;
  } catch (e) {
    error = e;
  }
  expect(error, "se esperaba un error de la base").toBeDefined();
  const e = error as { message?: string; cause?: { message?: string } };
  expect(`${e.message ?? ""} ${e.cause?.message ?? ""}`).toMatch(patron);
}

export const nuevaOrg = () => randomUUID();
export const cuitAleatorio = () => String(Math.floor(10_000_000_000 + Math.random() * 89_999_999_999));

export const datosEmisor = (org: string, over: Partial<typeof s.emisores.$inferInsert> = {}) => ({
  organizacionId: org,
  cuit: cuitAleatorio(),
  razonSocial: "Institución de prueba",
  ambiente: "homologacion" as const,
  ...over,
});

export const datosComprobante = (
  org: string,
  emisorId: string,
  over: Partial<typeof s.comprobantes.$inferInsert> = {},
): typeof s.comprobantes.$inferInsert => ({
  organizacionId: org,
  emisorId,
  puntoVenta: 2,
  tipoComprobante: 11,
  concepto: 1,
  docTipo: 99,
  docNro: "0",
  condicionIvaReceptorId: 5,
  fechaComprobante: "2026-12-01",
  impTotal: "1500.00",
  impTotConc: "0.00",
  impNeto: "1500.00",
  impOpEx: "0.00",
  impTrib: "0.00",
  impIva: "0.00",
  payloadCongelado: {},
  hashContenido: "a".repeat(64),
  creadoPor: randomUUID(),
  ...over,
});

export async function crearEmisor(tx: Tx, org: string) {
  const [e] = await tx.insert(s.emisores).values(datosEmisor(org)).returning();
  return e!;
}

export async function crearComprobante(tx: Tx, org: string, emisorId: string, over = {}) {
  const [c] = await tx.insert(s.comprobantes).values(datosComprobante(org, emisorId, over)).returning();
  return c!;
}

const pasar = (tx: Tx, id: string, estado: (typeof s.estadoComprobanteEnum.enumValues)[number]) =>
  tx.update(s.comprobantes).set({ estado }).where(eq(s.comprobantes.id, id));

export async function crearSolicitud(tx: Tx, org: string, emisorId: string, comprobanteId: string, over = {}) {
  const [r] = await tx
    .insert(s.solicitudesEmision)
    .values({
      organizacionId: org,
      comprobanteId,
      emisorId,
      claveIdempotencia: randomUUID(),
      hashContenido: "a".repeat(64),
      solicitadoPor: randomUUID(),
      ...over,
    })
    .returning();
  return r!;
}

export async function crearIntento(
  tx: Tx,
  org: string,
  p: { emisorId: string; comprobanteId: string; solicitudId: string; numero: number; over?: object },
) {
  const [r] = await tx
    .insert(s.intentosFiscales)
    .values({
      organizacionId: org,
      emisorId: p.emisorId,
      comprobanteId: p.comprobanteId,
      solicitudId: p.solicitudId,
      puntoVenta: 2,
      tipoComprobante: 11,
      numeroCandidato: p.numero,
      numeroIntento: 1,
      payloadEnviado: {},
      ...p.over,
    })
    .returning();
  return r!;
}

/** Recorre el camino feliz completo: BORRADOR -> PENDIENTE -> ENVIANDO -> AUTORIZADO, con su autorización. */
export async function emitir(tx: Tx, org: string, emisorId: string, comprobanteId: string, numero: number) {
  await pasar(tx, comprobanteId, "PENDIENTE");
  const sol = await crearSolicitud(tx, org, emisorId, comprobanteId);
  await pasar(tx, comprobanteId, "ENVIANDO");
  const intento = await crearIntento(tx, org, { emisorId, comprobanteId, solicitudId: sol.id, numero });
  await tx.update(s.intentosFiscales).set({ estado: "AUTORIZADO" }).where(eq(s.intentosFiscales.id, intento.id));
  const [aut] = await tx
    .insert(s.autorizaciones)
    .values({
      organizacionId: org,
      comprobanteId,
      intentoId: intento.id,
      emisorId,
      puntoVenta: 2,
      tipoComprobante: 11,
      numero,
      cae: "70123456789012",
      caeVencimiento: "2026-12-11",
      resultado: "A",
    })
    .returning();
  await pasar(tx, comprobanteId, "AUTORIZADO");
  return { solicitud: sol, intento, autorizacion: aut! };
}

export { pasar };
