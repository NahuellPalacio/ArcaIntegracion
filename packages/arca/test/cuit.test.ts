import { describe, expect, it } from "vitest";
import { ArcaValidationError } from "../src/errors";
import { esCuitValido } from "../src/cuit";
import { assertComprobante } from "../src/wsfev1";
import { facturaB, facturaC } from "./helpers";

describe("esCuitValido: dígito verificador (módulo 11)", () => {
  it.each([
    ["30000000139", "sintético de persona jurídica (resto 2, dígito 9)"],
    ["30000000007", "persona jurídica de las muestras (dígito 7)"],
    ["20000000001", "persona humana de las muestras (dígito 1)"],
    ["20111111112", "otra de las muestras (dígito 2)"],
    ["20000000060", "resto 0: el dígito verificador es 0"],
  ])("%s es válido (%s)", (cuit) => expect(esCuitValido(cuit)).toBe(true));

  it.each([
    ["20000000002", "último dígito equivocado"],
    ["11111111111", "dígito verificador incorrecto (el caso que ARCA homologación aprobó sin observar)"],
    ["30123456789", "dígito verificador incorrecto"],
    ["20000000019", "resto 1: el dígito sería 10, ningún dígito sirve (con 9)"],
    ["20000000010", "resto 1: el dígito sería 10, ningún dígito sirve (con 0)"],
    ["00000000000", "todo ceros cierra el módulo pero no es un CUIT"],
  ])("%s es inválido (%s)", (cuit) => expect(esCuitValido(cuit)).toBe(false));

  it.each([
    ["", "vacío"],
    ["2000000000", "10 dígitos"],
    ["200000000011", "12 dígitos"],
    ["20-00000000-1", "con guiones"],
    ["2000000000a", "con letras"],
    [" 20000000001", "con espacio"],
  ])("%j no tiene el formato (%s)", (cuit) => expect(esCuitValido(cuit)).toBe(false));

  it("de los diez dígitos posibles para la última posición, solo el verificador correcto valida", () => {
    const valido = "30000000139";
    for (let d = 0; d <= 9; d++) {
      const otro = valido.slice(0, 10) + String(d);
      expect(esCuitValido(otro)).toBe(d === 9);
    }
  });
});

describe("assertComprobante: el receptor identificado con CUIT, CUIL o CDI debe tener un número válido", () => {
  const conReceptor = (docTipo: number, docNro: string) => ({ ...facturaB, docTipo, docNro });

  it.each([80, 86, 87])("DocTipo %i con dígito verificador incorrecto se rechaza antes de llegar a ARCA", (tipo) => {
    expect(() => assertComprobante(conReceptor(tipo, "11111111111"))).toThrow(ArcaValidationError);
    expect(() => assertComprobante(conReceptor(tipo, "20000000002"))).toThrow(/CUIT\/CUIL\/CDI válido/);
  });

  it.each([80, 86, 87])("DocTipo %i con un número válido pasa", (tipo) => {
    expect(() => assertComprobante(conReceptor(tipo, "20000000001"))).not.toThrow();
  });

  it("el mensaje de error no incluye el número del receptor (es un dato personal y los errores terminan en logs)", () => {
    try {
      assertComprobante(conReceptor(80, "20000000002"));
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("20000000002");
    }
  });

  it("los demás documentos no llevan dígito verificador: DNI cualquiera y consumidor final (99, 0) pasan", () => {
    expect(() => assertComprobante(conReceptor(96, "12345678"))).not.toThrow();
    expect(() => assertComprobante(conReceptor(99, "0"))).not.toThrow();
    expect(() => assertComprobante(facturaC)).not.toThrow();
  });

  it("el CUIT de un comprobante asociado también se valida", () => {
    const asoc = (cuit: string) => ({ ...facturaB, cbtesAsoc: [{ tipo: 1, ptoVta: 2, nro: 4, cuit }] });
    expect(() => assertComprobante(asoc("20000000001"))).not.toThrow();
    expect(() => assertComprobante(asoc("20000000002"))).toThrow(/comprobante asociado/);
  });
});
