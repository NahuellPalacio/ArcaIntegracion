import {
  ArcaPadronError,
  ConstanciaInscripcionClient,
  PadronA13Client,
  SERVICIO_CONSTANCIA_INSCRIPCION,
  SERVICIO_PADRON_A13,
  condicionIvaSugerida,
  esCuitValido,
  login,
  textoDomicilio,
  type Ticket,
} from "@nahuellpalacio/arca";
import { describe, expect, it } from "vitest";
import { ArcaSim, PADRON_PRUEBA, type EmisorSim } from "../src";
import { CUIT, HOY, certDe } from "./helpers";

async function conPadron(extra: Partial<EmisorSim> = {}) {
  const sim = new ArcaSim({ ahora: () => HOY, padron: PADRON_PRUEBA });
  const cert = certDe(CUIT);
  sim.registrarEmisor({ cuit: CUIT, condicion: "MONOTRIBUTO", ptosVenta: [1], certPem: cert.certPem, ...extra });
  const ticket = (service: string) => login({ env: "homologacion", ...cert, service, transport: sim.transport, now: HOY });
  const cliente = (t: Promise<Ticket>, cuitRepresentada = CUIT) => {
    const o = { env: "homologacion" as const, cuitRepresentada, transport: sim.transport, getAuth: async () => t };
    return { a13: new PadronA13Client(o), constancia: new ConstanciaInscripcionClient(o) };
  };
  return { sim, ticket, cliente };
}

describe("padrón simulado", () => {
  it("las personas de prueba tienen CUIT válida", () => {
    expect(PADRON_PRUEBA.every((p) => esCuitValido(p.cuit))).toBe(true);
  });

  it("A13 devuelve razón social y domicilios; la constancia sugiere la condición de IVA", async () => {
    const { ticket, cliente } = await conPadron();
    const { a13 } = cliente(ticket(SERVICIO_PADRON_A13));
    const { constancia } = cliente(ticket(SERVICIO_CONSTANCIA_INSCRIPCION));

    const obra = await a13.getPersona("30111111118");
    expect(obra.nombre).toBe("OBRA SOCIAL DE PRUEBA (SIMULADA)");
    expect(obra.domicilios.map(textoDomicilio)).toEqual([
      "AV CORRIENTES 1234 Piso:5, CP 1043, CIUDAD AUTONOMA BUENOS AIRES",
      "AV RIVADAVIA 5000, CP 1424, CIUDAD AUTONOMA BUENOS AIRES",
    ]);
    expect(condicionIvaSugerida(await constancia.getPersona("30111111118"))).toBe(4);
    expect(condicionIvaSugerida(await constancia.getPersona("30222222229"))).toBe(1);
    const mono = await constancia.getPersona("20333333334");
    expect(mono.nombre).toBe("GOMEZ JUAN (SIMULADO)");
    expect(condicionIvaSugerida(mono)).toBe(6);
  });

  it("errores del manual: inexistente, inactiva, id inválido", async () => {
    const { ticket, cliente } = await conPadron();
    const { a13 } = cliente(ticket(SERVICIO_PADRON_A13));
    const { constancia } = cliente(ticket(SERVICIO_CONSTANCIA_INSCRIPCION));
    await expect(a13.getPersona("20444444445")).rejects.toMatchObject({ motivo: "inexistente" });
    await expect(a13.getPersona("30444444440")).rejects.toMatchObject({ motivo: "inactiva" });
    await expect(constancia.getPersona("20444444445")).rejects.toMatchObject({ motivo: "inexistente" });
    const inactiva = await constancia.getPersona("30444444440");
    expect(inactiva.estadoClave).toBe("INACTIVO");
    expect(inactiva.errores[0]).toMatch(/inactiva/);
  });

  it("cada servicio exige su propio ticket y la CUIT representada del ticket", async () => {
    const { ticket, cliente } = await conPadron();
    const deWsfe = cliente(ticket("wsfe"));
    await expect(deWsfe.a13.getPersona("30111111118")).rejects.toMatchObject({ name: "ArcaPadronError", motivo: "no-autorizado" });
    const otraCuit = cliente(ticket(SERVICIO_PADRON_A13), "20111111112");
    const err = await otraCuit.a13.getPersona("30111111118").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArcaPadronError);
    expect((err as ArcaPadronError).message).toMatch(/representacion de la CUIT 20111111112/);
  });

  it("un certificado sin el servicio autorizado no consigue ticket", async () => {
    const { ticket, cliente } = await conPadron({ servicios: ["wsfe"] });
    const t = ticket(SERVICIO_PADRON_A13);
    t.catch(() => undefined);
    await expect(cliente(t).a13.getPersona("30111111118")).rejects.toMatchObject({ motivo: "no-autorizado" });
  });

  it("también responde por HTTP", async () => {
    const { sim, ticket } = await conPadron();
    const srv = await sim.listen();
    try {
      const t = await ticket(SERVICIO_PADRON_A13);
      const a13 = new PadronA13Client({ env: "homologacion", cuitRepresentada: CUIT, transport: ArcaSim.transportHacia(srv.url), getAuth: async () => t });
      expect((await a13.getPersona("30222222229")).nombre).toBe("PREPAGA DE PRUEBA SA (SIMULADA)");
      expect(await a13.dummy()).toEqual({ appserver: "OK", authserver: "OK", dbserver: "OK" });
    } finally {
      await srv.close();
    }
  });
});
