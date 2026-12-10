import { SERVICIO_CONSTANCIA_INSCRIPCION, SERVICIO_PADRON_A13 } from "@nahuellpalacio/arca";
import { ticketsAcceso } from "@nahuellpalacio/billing-db";
import { beforeAll, describe, expect, it } from "vitest";
import { consultarPadron } from "../src";
import { crearDb, crearEntorno, type Db } from "./entorno";

let db: Db;
beforeAll(async () => {
  db = await crearDb();
});

describe("consultarPadron", () => {
  it("trae razón social, domicilios (el fiscal primero) y la condición de IVA sugerida", async () => {
    const e = await crearEntorno(db);
    const r = await consultarPadron(e.ctx, e.org, e.emisorId, "30111111118");
    expect(r).toEqual({
      cuit: "30111111118",
      nombre: "OBRA SOCIAL DE PRUEBA (SIMULADA)",
      tipoPersona: "JURIDICA",
      estadoClave: "ACTIVO",
      domicilios: [
        { tipo: "FISCAL", texto: "AV CORRIENTES 1234 Piso:5, CP 1043, CIUDAD AUTONOMA BUENOS AIRES" },
        { tipo: "LEGAL/REAL", texto: "AV RIVADAVIA 5000, CP 1424, CIUDAD AUTONOMA BUENOS AIRES" },
      ],
      condicionIva: 4,
      avisos: [],
    });
    expect((await consultarPadron(e.ctx, e.org, e.emisorId, "30222222229")).condicionIva).toBe(1);
    expect((await consultarPadron(e.ctx, e.org, e.emisorId, "20333333334")).condicionIva).toBe(6);
  });

  it("guarda un ticket por servicio (sin tocar el de wsfe) y lo reutiliza", async () => {
    const e = await crearEntorno(db);
    await consultarPadron(e.ctx, e.org, e.emisorId, "30111111118");
    await consultarPadron(e.ctx, e.org, e.emisorId, "30222222229");
    const servicios = await e.transaccion(e.org, (tx) => tx.select({ s: ticketsAcceso.servicio }).from(ticketsAcceso));
    expect(servicios.map((x) => x.s).sort()).toEqual([SERVICIO_CONSTANCIA_INSCRIPCION, SERVICIO_PADRON_A13].sort());
    expect(e.sim.llamadasA("loginCms")).toHaveLength(2);
  });

  it("CUIT inválida, inexistente o inactiva: ArcaPadronError", async () => {
    const e = await crearEntorno(db);
    await expect(consultarPadron(e.ctx, e.org, e.emisorId, "30111111119")).rejects.toMatchObject({ name: "ArcaPadronError", motivo: "invalida" });
    await expect(consultarPadron(e.ctx, e.org, e.emisorId, "20444444445")).rejects.toMatchObject({ motivo: "inexistente" });
    await expect(consultarPadron(e.ctx, e.org, e.emisorId, "30444444440")).rejects.toMatchObject({ motivo: "inactiva" });
  });

  it("sin la constancia autorizada, sigue sin sugerencia y con un aviso", async () => {
    const e = await crearEntorno(db, { servicios: ["wsfe", SERVICIO_PADRON_A13] });
    const r = await consultarPadron(e.ctx, e.org, e.emisorId, "30111111118");
    expect(r.nombre).toBe("OBRA SOCIAL DE PRUEBA (SIMULADA)");
    expect(r.domicilios).toHaveLength(2);
    expect(r.condicionIva).toBeUndefined();
    expect(r.avisos).toEqual([expect.stringMatching(/ws_sr_constancia_inscripcion/)]);
  });

  it("sin el A13 autorizado, usa el nombre y el domicilio fiscal de la constancia", async () => {
    const e = await crearEntorno(db, { servicios: ["wsfe", SERVICIO_CONSTANCIA_INSCRIPCION] });
    const r = await consultarPadron(e.ctx, e.org, e.emisorId, "30222222229");
    expect(r.nombre).toBe("PREPAGA DE PRUEBA SA (SIMULADA)");
    expect(r.domicilios).toEqual([{ tipo: "FISCAL", texto: "AV DEL LIBERTADOR 7000, CP 1429, CIUDAD AUTONOMA BUENOS AIRES" }]);
    expect(r.condicionIva).toBe(1);
    expect(r.avisos).toEqual([expect.stringMatching(/ws_sr_padron_a13/)]);
  });

  it("sin ningún servicio de padrón autorizado: no-autorizado", async () => {
    const e = await crearEntorno(db, { servicios: ["wsfe"] });
    await expect(consultarPadron(e.ctx, e.org, e.emisorId, "30111111118")).rejects.toMatchObject({ name: "ArcaPadronError", motivo: "no-autorizado" });
  });

  it("si la constancia no responde, se sigue con lo del A13", async () => {
    const e = await crearEntorno(db);
    e.sim.programar("getPersona_v2", { tipo: "timeout" });
    const r = await consultarPadron(e.ctx, e.org, e.emisorId, "30111111118");
    expect(r.domicilios).toHaveLength(2);
    expect(r.avisos).toEqual([expect.stringMatching(/no respondió/)]);
  }, 60_000);
});
