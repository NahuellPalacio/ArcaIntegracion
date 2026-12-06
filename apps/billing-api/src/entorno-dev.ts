import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ArcaSim, crearCertificadoPrueba, type CondicionEmisor } from "@app/arca-sim";
import { emisores, withOrg, type KeyRing } from "@app/billing-db";
import { AlmacenMemoria, crearFabricaGateway, registrarCredencial, type Contexto, type Tx } from "@app/billing-core";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

/** Postgres real (WASM) con las migraciones de @app/billing-db aplicadas en orden. */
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

export interface OpcionesEntornoDev {
  cuit?: string;
  condicion?: CondicionEmisor;
  ptosVenta?: number[];
  /** Si se da, el simulador atiende por HTTP en ese puerto (0 = cualquiera) y la app le habla por la red. */
  http?: { puerto: number };
  ahora?: () => Date;
  /** Emisor sin datos fiscales, para probar que el PDF falla sin afectar lo fiscal. */
  sinDatosFiscales?: boolean;
}

/**
 * Todo lo necesario para probar de punta a punta SIN ARCA: base Postgres, ARCA simulado (WSAA + WSFEv1), un emisor con su
 * certificado cifrado en la base, y el contexto del orquestador. Es el mismo cableado que usaría producción, con el
 * transporte de ARCA y el almacén de PDF cambiados.
 */
export async function crearEntornoDev(o: OpcionesEntornoDev = {}) {
  const db = await crearDbPglite();
  const org = randomUUID();
  const cuit = o.cuit ?? "30000000007";
  const cert = crearCertificadoPrueba({ cuit });
  const sim = new ArcaSim({ ahora: o.ahora });
  sim.registrarEmisor({ cuit, condicion: o.condicion ?? "RI", ptosVenta: o.ptosVenta ?? [1, 2], certPem: cert.certPem });

  let cerrarSim = async () => {};
  let transport = sim.transport;
  let urlSim: string | undefined;
  if (o.http) {
    const srv = await sim.listen(o.http.puerto);
    urlSim = srv.url;
    transport = ArcaSim.transportHacia(srv.url);
    cerrarSim = srv.close;
  }

  // El rol de la aplicación (sin BYPASSRLS) y la institución fijada en cada transacción, como en producción.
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
          : { domicilioComercial: "Av. de Mayo 525, Ciudad Autónoma de Buenos Aires", condicionIva: o.condicion === "MONOTRIBUTO" ? "Responsable Monotributo" : o.condicion === "EXENTO" ? "IVA Sujeto Exento" : "IVA Responsable Inscripto", ingresosBrutos: "901-000000-1", inicioActividades: "2015-03-01" }),
      })
      .returning(),
  );
  await registrarCredencial(transaccion, { org, emisorId: emisor!.id, certPem: cert.certPem, privateKeyPem: cert.privateKeyPem, keyring });

  const almacen = new AlmacenMemoria();
  const ctx: Contexto = {
    transaccion,
    gateway: crearFabricaGateway({ transaccion, keyring, transport, ahora: o.ahora }),
    almacen,
    ahora: o.ahora ?? (() => new Date()),
  };
  return { db, org, cuit, emisorId: emisor!.id, sim, urlSim, ctx, almacen, keyring, cerrar: cerrarSim };
}
