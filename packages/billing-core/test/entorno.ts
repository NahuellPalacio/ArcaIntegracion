import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Wsfev1Client, login } from "@nahuellpalacio/arca";
import { ArcaSim, PADRON_PRUEBA, crearCertificadoPrueba, type CondicionEmisor } from "@nahuellpalacio/arca-sim";
import { emisores, withOrg, type KeyRing } from "@nahuellpalacio/billing-db";
import { facturaDelGrupo } from "@nahuellpalacio/billing-pdf";
import { muestra } from "@nahuellpalacio/billing-pdf/muestras";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import {
  AlmacenMemoria,
  crearBorrador,
  crearFabricaGateway,
  crearFabricaPadron,
  emitirComprobante,
  registrarCredencial,
  type ArcaGateway,
  type Contexto,
  type DatosBorrador,
  type Tx,
} from "../src";

/** Cualquier Postgres vía Drizzle: PGlite (una sola conexión, para la mayoría de las pruebas) o un Postgres real con un pool de conexiones. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = PgDatabase<any, any, any>;

/** Postgres real (WASM) con las migraciones de @nahuellpalacio/billing-db aplicadas en orden, como en producción. */
export async function crearDb() {
  const pg = new PGlite();
  const dir = new URL("../../billing-db/drizzle/", import.meta.url);
  const journal = JSON.parse(readFileSync(new URL("meta/_journal.json", dir), "utf8")) as { entries: { tag: string }[] };
  for (const e of journal.entries) {
    for (const stmt of readFileSync(new URL(`${e.tag}.sql`, dir), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await pg.exec(stmt);
    }
  }
  return drizzle(pg);
}

let certCompartido: ReturnType<typeof crearCertificadoPrueba> | undefined;
/** Generar una clave RSA cuesta: todos los emisores de prueba comparten certificado (cada simulador es independiente). */
const cert = () => (certCompartido ??= crearCertificadoPrueba({ cuit: "30000000007" }));

const cuitAleatorio = () => String(Math.floor(10_000_000_000 + Math.random() * 89_999_999_999));
export const HOY = new Date("2026-12-04T15:00:00Z"); // 12:00 hora argentina

export interface Entorno {
  db: Db;
  org: string;
  cuit: string;
  emisorId: string;
  sim: ArcaSim;
  /** Reloj del sistema bajo prueba y del simulador. Se pueden mover por separado. */
  reloj: { ctx: Date; sim: Date };
  avanzar(ms: number): void;
  ctx: Contexto;
  almacen: AlmacenMemoria;
  keyring: KeyRing;
  transaccion: Contexto["transaccion"];
  /** Reemplaza el gateway para inyectar fallas del lado del orquestador (cuelgues, etc.). */
  envolverGateway(f: (real: ArcaGateway) => ArcaGateway): void;
}

export interface OpcionesEntorno {
  condicion?: CondicionEmisor;
  /** Emisor sin domicilio ni condición de IVA (para probar que el PDF falla sin afectar lo fiscal). */
  sinDatosFiscales?: boolean;
  /** Puntos de venta habilitados en el simulador. */
  ptosVenta?: number[];
  /** Servicios que el certificado tiene autorizados en el WSAA simulado (default: wsfe y los dos de padrón). */
  servicios?: string[];
}

export async function crearEntorno(db: Db, o: OpcionesEntorno = {}): Promise<Entorno> {
  const org = randomUUID();
  const cuit = cuitAleatorio();
  const reloj = { ctx: new Date(HOY), sim: new Date(HOY) };
  const sim = new ArcaSim({ ahora: () => reloj.sim, padron: PADRON_PRUEBA });
  const { certPem, privateKeyPem } = cert();
  sim.registrarEmisor({ cuit, condicion: o.condicion ?? "RI", ptosVenta: o.ptosVenta ?? [1, 2], certPem, servicios: o.servicios });

  // Igual que en producción: el rol de la aplicación (sin BYPASSRLS) y la institución fijada en cada transacción.
  const transaccion: Contexto["transaccion"] = (organizacion, fn) =>
    withOrg(db, organizacion, async (tx) => {
      await tx.execute(sql`set local role app_facturacion`);
      return fn(tx as Tx);
    });
  const keyring: KeyRing = { currentVersion: 1, keys: { 1: randomBytes(32) } };

  const [emisor] = await transaccion(org, (tx) =>
    tx
      .insert(emisores)
      .values({
        organizacionId: org,
        cuit,
        razonSocial: "Institución de prueba S.A.",
        ambiente: "homologacion",
        ...(o.sinDatosFiscales
          ? {}
          : { domicilioComercial: "Av. de Mayo 525, CABA", condicionIva: "IVA Responsable Inscripto", ingresosBrutos: "901-000000-1", inicioActividades: "2015-03-01" }),
      })
      .returning(),
  );
  await registrarCredencial(transaccion, { org, emisorId: emisor!.id, certPem, privateKeyPem, keyring });

  const almacen = new AlmacenMemoria();
  const base = crearFabricaGateway({ transaccion, keyring, transport: sim.transport, ahora: () => reloj.ctx });
  let envoltura: ((real: ArcaGateway) => ArcaGateway) | undefined;
  const ctx: Contexto = {
    transaccion,
    gateway: async (e) => {
      const real = await base(e);
      return envoltura ? envoltura(real) : real;
    },
    padron: crearFabricaPadron({ transaccion, keyring, transport: sim.transport, ahora: () => reloj.ctx }),
    almacen,
    ahora: () => reloj.ctx,
  };
  return {
    db, org, cuit, emisorId: emisor!.id, sim, reloj, ctx, almacen, keyring, transaccion,
    avanzar: (ms) => {
      reloj.ctx = new Date(reloj.ctx.getTime() + ms);
      reloj.sim = new Date(reloj.sim.getTime() + ms);
    },
    envolverGateway: (f) => void (envoltura = f),
  };
}

/** Un borrador coherente para el tipo, a partir de los datos de muestra del paquete de PDF. */
export function borrador(e: Pick<Entorno, "emisorId">, codigo: number, over: Partial<DatosBorrador> = {}): DatosBorrador {
  const m = muestra(codigo);
  const c = m.comprobante;
  return {
    emisorId: e.emisorId,
    puntoVenta: 1,
    tipoComprobante: codigo,
    concepto: c.concepto,
    receptor: { docTipo: m.receptor.docTipo, docNro: m.receptor.docNro, nombre: m.receptor.nombre, domicilio: m.receptor.domicilio, condicionIvaId: m.receptor.condicionIva.id },
    fechaComprobante: c.fechaComprobante,
    fechaServicioDesde: c.fechaServicioDesde,
    fechaServicioHasta: c.fechaServicioHasta,
    fechaVtoPago: c.fechaVtoPago,
    moneda: c.moneda,
    cotizacion: c.cotizacion,
    impTotal: c.impTotal,
    impTotConc: c.impTotConc,
    impNeto: c.impNeto,
    impOpEx: c.impOpEx,
    impTrib: c.impTrib,
    impIva: c.impIva,
    lineas: c.lineas,
    iva: c.iva,
    tributos: c.tributos,
    asociados: [],
    condicionVenta: c.condicionVenta,
    fce: c.fce,
    creadoPor: randomUUID(),
    ...over,
  };
}

/**
 * Otro sistema emite directamente en ARCA por el mismo CUIT, con su propio certificado (y por lo tanto su propio ticket).
 * Importe distinto del que usan las muestras, para que se pueda distinguir de lo nuestro. Devuelve el resultado de ARCA.
 */
export async function emitirPorFuera(e: Pick<Entorno, "sim" | "cuit" | "reloj">, tipo: number, nro: number): Promise<string | null> {
  const propio = crearCertificadoPrueba({ cuit: e.cuit });
  e.sim.registrarEmisor({ cuit: e.cuit, condicion: "RI", ptosVenta: [1, 2], certPem: propio.certPem });
  const t = await login({ env: "homologacion", ...propio, transport: e.sim.transport, now: e.reloj.sim });
  const cliente = new Wsfev1Client({ env: "homologacion", cuit: e.cuit, getAuth: async () => ({ token: t.token, sign: t.sign }), transport: e.sim.transport });
  const r = await cliente.caeSolicitar({
    ptoVta: 1, cbteTipo: tipo, concepto: 1, docTipo: 99, docNro: "0", cbteNro: nro,
    impTotal: "2420.00", impTotConc: "0.00", impNeto: "2000.00", impOpEx: "0.00", impTrib: "0.00", impIVA: "420.00",
    monId: "PES", monCotiz: "1", condicionIvaReceptorId: 5, iva: [{ id: 5, baseImp: "2000.00", importe: "420.00" }],
  });
  return r.resultado;
}

export { facturaDelGrupo };

export const claveNueva = () => `clave-${randomUUID()}`;

export const pedir = (e: Pick<Entorno, "ctx" | "org">, comprobanteId: string, clave = claveNueva()) =>
  emitirComprobante(e.ctx, { org: e.org, comprobanteId, claveIdempotencia: clave, solicitadoPor: randomUUID() });

/** Crea el borrador y pide la emisión. */
export async function emitir(e: Pick<Entorno, "ctx" | "org" | "emisorId">, codigo: number, over: Partial<DatosBorrador> = {}, clave?: string) {
  const c = await crearBorrador(e.ctx, e.org, borrador(e, codigo, over));
  const r = await pedir(e, c.id, clave);
  return { c, r };
}
