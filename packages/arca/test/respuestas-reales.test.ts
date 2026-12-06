/**
 * Respuestas REALES de ARCA homologación, capturadas con scripts/emitir-homologacion (CUIT, Token y Sign redactados).
 * Son la referencia: los fixtures reconstruidos "de memoria del manual" ya fallaron una vez (el detalle de FECAESolicitar
 * se llama FECAEDetResponse, no FEDetResponse, y el parser y el simulador compartían el error).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Wsfev1Client } from "../src/wsfev1";
import { facturaC, fakeTransport } from "./helpers";

const fixture = (nombre: string) => readFileSync(new URL(`./fixtures/${nombre}`, import.meta.url), "utf8");

const clienteCon = (respuesta: string) =>
  new Wsfev1Client({
    env: "homologacion",
    cuit: "20111111112",
    getAuth: async () => ({ token: "T", sign: "S" }),
    transport: fakeTransport([respuesta]).transport,
  });

describe("FECompConsultar: el mismo comprobante, consultado en ARCA real", () => {
  it("se lee el comprobante registrado: CAE (CodAutorizacion), vencimiento (FchVto), importes sin decimales y la condición IVA del receptor", async () => {
    const c = await clienteCon(fixture("fecompconsultar-aprobado-homologacion.xml")).compConsultar(11, 1, 1);
    expect(c).toMatchObject({
      resultado: "A",
      cae: "86491144666249",
      caeFchVto: "20261216",
      cbteDesde: "1",
      cbteFch: "20261206",
      docTipo: "99",
      docNro: "0",
      concepto: "1",
      impTotal: "1000", // ARCA devuelve los importes sin decimales ("1000", no "1000.00")
      impNeto: "1000",
      impIVA: "0",
      monId: "PES",
      condicionIvaReceptorId: "5",
      fchProceso: "20261206145055",
      observaciones: [],
    });
  });

  it("coincide con la aprobación de FECAESolicitar: mismo CAE, vencimiento, número y fecha de proceso", async () => {
    const sol = await clienteCon(fixture("fecaesolicitar-aprobado-homologacion.xml")).caeSolicitar(facturaC);
    const con = await clienteCon(fixture("fecompconsultar-aprobado-homologacion.xml")).compConsultar(11, 1, 1);
    expect(con).toMatchObject({ cae: sol.cae, caeFchVto: sol.caeFchVto, cbteDesde: sol.cbteDesde, fchProceso: sol.fchProceso });
  });
});

describe("FECAESolicitar: rechazos reales de homologación (2026-12-06)", () => {
  it("rechazo con <Errors> FUERA del detalle (10016, fecha del comprobante 60 días atrás): R, sin CAE, y el error se lee", async () => {
    const r = await clienteCon(fixture("fecaesolicitar-rechazado-errors-10016-homologacion.xml")).caeSolicitar(facturaC);
    expect(r.resultado).toBe("R");
    expect(r.cae).toBeUndefined(); // viene como <CAE /> vacío
    expect(r.caeFchVto).toBeUndefined();
    expect(r.observaciones).toEqual([]);
    expect(r.errors).toEqual([{ code: 10016, msg: "El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado." }]);
    expect(r.cbteDesde).toBe("3");
    expect(r.cbteFch).toBe("20261007");
    expect(r.uncertain).toBe(false);
  });

  it("rechazo con <Observaciones><Obs> DENTRO del detalle (10242, CondicionIVAReceptorId inexistente): R, sin CAE, y la observación se lee", async () => {
    const r = await clienteCon(fixture("fecaesolicitar-rechazado-obs-10242-homologacion.xml")).caeSolicitar(facturaC);
    expect(r.resultado).toBe("R");
    expect(r.cae).toBeUndefined();
    expect(r.errors).toEqual([]);
    expect(r.observaciones).toEqual([{ code: 10242, msg: "El campo Condicion IVA receptor no es un valor permitido. Consular metodo FEParamGetCondicionIvaReceptor" }]);
    expect(r.uncertain).toBe(false);
  });

  it("aprobación CON observaciones (10017, Factura A cuyo receptor no está en los padrones): A, con CAE, y la observación se lee", async () => {
    const r = await clienteCon(fixture("fecaesolicitar-aprobado-con-observaciones-10017-homologacion.xml")).caeSolicitar(facturaC);
    expect(r).toMatchObject({ resultado: "A", cae: "86491144668474", caeFchVto: "20261216", cbteDesde: "1", errors: [], uncertain: false });
    expect(r.observaciones).toEqual([
      { code: 10017, msg: "Factura individual, DocTipo: 80, DocNro 20000000001 no se encuentra registrado en los padrones de AFIP o se encuentra inactivo." },
    ]);
  });

  it("ARCA aprobó un DocTipo 80 con CUIT de dígito verificador inválido (11111111111), sin observaciones", async () => {
    const r = await clienteCon(fixture("fecaesolicitar-aprobado-cuit-receptor-invalido-homologacion.xml")).caeSolicitar(facturaC);
    expect(r).toMatchObject({ resultado: "A", cae: "86491144667473", caeFchVto: "20261216", cbteDesde: "3", observaciones: [], errors: [] });
  });
});

describe("FECAESolicitar: aprobación real de homologación (Factura C, 2026-12-06)", () => {
  it("se lee el CAE, su vencimiento, el número y la fecha de proceso", async () => {
    const r = await clienteCon(fixture("fecaesolicitar-aprobado-homologacion.xml")).caeSolicitar(facturaC);
    expect(r).toEqual({
      resultado: "A",
      cae: "86491144666249",
      caeFchVto: "20261216",
      cbteDesde: "1",
      cbteHasta: "1",
      cbteFch: "20261206",
      fchProceso: "20261206145055",
      observaciones: [], // una aprobación sin observaciones NO trae el elemento <Observaciones>
      errors: [],
      events: [],
      uncertain: false,
    });
    expect(r.cae).toMatch(/^\d{14}$/);
    expect(r.caeFchVto).toMatch(/^\d{8}$/);
  });
});
