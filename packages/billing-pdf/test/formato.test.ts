import { describe, expect, it } from "vitest";
import { aCentavos, esFechaISO, formatFecha, formatMoneda, formatNumero, limpiarTexto } from "../src";

describe("formatNumero / formatMoneda (es-AR, sin floats)", () => {
  it.each([
    ["1234567.5", "1.234.567,50"],
    ["0", "0,00"],
    ["0.5", "0,50"],
    ["999.99", "999,99"],
    ["1000", "1.000,00"],
    ["-1234.5", "-1.234,50"],
    ["0.005", "0,01"], // half-up
    ["0.004", "0,00"],
    ["-0.001", "0,00"], // nunca "-0,00"
    ["99999999999999.99", "99.999.999.999.999,99"], // más allá de 2^53: BigInt no pierde dígitos
  ])("formatMoneda(%s) = %s", (entrada, esperado) => {
    expect(formatMoneda(entrada)).toBe(esperado);
  });

  it("recorta ceros hasta el mínimo de decimales", () => {
    expect(formatNumero("10.0000", 2, 4)).toBe("10,00");
    expect(formatNumero("1.5000", 2, 4)).toBe("1,50");
    expect(formatNumero("1.2345", 2, 4)).toBe("1,2345");
    expect(formatNumero("65", 2, 6)).toBe("65,00");
    expect(formatNumero("1.000000", 2, 6)).toBe("1,00");
  });

  it.each(["", "1e3", "1,5", "abc", " 1", "1.", ".5", "--1"])("rechaza %j", (malo) => {
    expect(() => formatMoneda(malo)).toThrow(RangeError);
  });
});

describe("aCentavos", () => {
  it("es exacto y no redondea importes fiscales", () => {
    expect(aCentavos("10.00")).toBe(1000n);
    expect(aCentavos("10.000")).toBe(1000n);
    expect(aCentavos("0.01")).toBe(1n);
    expect(() => aCentavos("10.001")).toThrow(/más de 2 decimales/);
  });
});

describe("fechas", () => {
  it("valida calendario real", () => {
    expect(esFechaISO("2026-02-28")).toBe(true);
    expect(esFechaISO("2024-02-29")).toBe(true);
    expect(esFechaISO("2026-02-29")).toBe(false);
    expect(esFechaISO("2026-13-01")).toBe(false);
    expect(esFechaISO("20261204")).toBe(false);
  });
  it("formatea sin zona horaria", () => {
    expect(formatFecha("2020-10-13")).toBe("13/10/2020");
    expect(() => formatFecha("13/10/2020")).toThrow(RangeError);
  });
});

describe("limpiarTexto", () => {
  it("conserva el español y reemplaza lo que Helvetica no puede dibujar", () => {
    expect(limpiarTexto("Ñandú – año €5")).toBe("Ñandú – año €5");
    expect(limpiarTexto("漢字")).toBe("??");
    expect(limpiarTexto("a\u0000b\tc")).toBe("a b c");
    expect(limpiarTexto("l1\nl2")).toBe("l1 l2");
    expect(limpiarTexto("l1\nl2", { multilinea: true })).toBe("l1\nl2");
  });
});
