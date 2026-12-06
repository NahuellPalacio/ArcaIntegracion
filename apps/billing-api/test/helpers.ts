import { randomUUID } from "node:crypto";
import { crearApp } from "../src/app";
import { autenticacionDev } from "../src/auth";
import { cuerpoDeMuestra, facturaDelGrupo } from "../src/cuerpo-muestra";
import { crearEntornoDev, type OpcionesEntornoDev } from "../src/entorno-dev";

export { facturaDelGrupo };
export const cuerpoDe = cuerpoDeMuestra;

/** 12:00 hora argentina del 4/12/2026: dentro de la ventana de fechas de los datos de muestra. */
export const HOY = new Date("2026-12-04T15:00:00Z");

export async function crearBanco(o: OpcionesEntornoDev = {}, conSim = true) {
  const e = await crearEntornoDev({ ahora: () => HOY, ...o });
  const app = crearApp({ ctx: e.ctx, auth: autenticacionDev(), sim: conSim ? e.sim : undefined });
  const headers = { "x-organizacion-id": e.org, "x-usuario-id": randomUUID() };
  return { ...e, app, headers };
}
export type Banco = Awaited<ReturnType<typeof crearBanco>>;

export async function crear(b: Banco, codigo: number, over: Record<string, unknown> = {}): Promise<string> {
  const r = await b.app.inject({ method: "POST", url: "/comprobantes", headers: b.headers, payload: cuerpoDeMuestra(b.emisorId, codigo, over) });
  if (r.statusCode !== 201) throw new Error(`No se pudo crear el borrador: ${r.statusCode} ${r.body}`);
  return r.json().id as string;
}

export const emitir = (b: Banco, id: string, clave = `k-${randomUUID()}`) =>
  b.app.inject({ method: "POST", url: `/comprobantes/${id}/emitir`, headers: { ...b.headers, "idempotency-key": clave } });
