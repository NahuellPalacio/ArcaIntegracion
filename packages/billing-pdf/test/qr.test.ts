import { describe, expect, it } from "vitest";
import { PdfInputError, QR_URL_BASE, buildQrJson, buildQrUrl, type PdfInput } from "../src";
import { muestra } from "../src/muestras";

/**
 * Ejemplo literal de https://www.arca.gob.ar/fe/qr/documentos/QRespecificaciones.pdf (página 2).
 * El PDF lo parte en renglones; acá se concatenan.
 */
const ESPEC_JSON =
  '{"ver":1,"fecha":"2020-10-13","cuit":30000000007,"ptoVta":10,"tipoCmp":1,"nroCmp":94,"importe":12100,"moneda":"DOL","ctz":65,"tipoDocRec":80,"nroDocRec":20000000001,"tipoCodAut":"E","codAut":70417054367476}';
const ESPEC_BASE64 =
  "eyJ2ZXIiOjEsImZlY2hhIjoiMjAyMC0xMC0xMyIsImN1" +
  "aXQiOjMwMDAwMDAwMDA3LCJwdG9WdGEiOjEwLCJ0aXBvQ21wIjoxLCJucm9DbXAiO" +
  "jk0LCJpbXBvcnRlIjoxMjEwMCwibW9uZWRhIjoiRE9MIiwiY3R6Ijo2NSwidGlwb0RvY1JlYyI" +
  "6ODAsIm5yb0RvY1JlYyI6MjAwMDAwMDAwMDEsInRpcG9Db2RBdXQiOiJFIiwiY29kQXV" +
  "0Ijo3MDQxNzA1NDM2NzQ3Nn0=";

/** La entrada que produce el ejemplo de la especificación. */
function ejemploEspec(): PdfInput {
  const i = muestra(1);
  return {
    ...i,
    emisor: { ...i.emisor, cuit: "30000000007" },
    receptor: { ...i.receptor, docTipo: 80, docNro: "20000000001" },
    comprobante: {
      ...i.comprobante,
      fechaComprobante: "2020-10-13",
      puntoVenta: 10,
      tipoComprobante: 1,
      numero: 94,
      moneda: "DOL",
      cotizacion: "65.000000",
      impTotal: "12100.00",
    },
    autorizacion: { cae: "70417054367476", caeVencimiento: "2020-10-23", tipoCodAut: "E" },
  };
}

describe("QR de ARCA", () => {
  it("reproduce exactamente el ejemplo de la especificación oficial", () => {
    expect(buildQrJson(ejemploEspec())).toBe(ESPEC_JSON);
    expect(Buffer.from(ESPEC_BASE64, "base64").toString("utf8")).toBe(ESPEC_JSON);
    expect(buildQrUrl(ejemploEspec())).toBe(`https://www.arca.gob.ar/fe/qr/?p=${ESPEC_BASE64}`);
    // El ejemplo del PDF usa el dominio anterior: con la base configurable da el mismo texto que allí.
    expect(buildQrUrl(ejemploEspec(), "https://www.afip.gob.ar/fe/qr/")).toBe(`https://www.afip.gob.ar/fe/qr/?p=${ESPEC_BASE64}`);
  });

  it("la base por defecto es la que fija la especificación", () => {
    expect(QR_URL_BASE).toBe("https://www.arca.gob.ar/fe/qr/");
  });

  it("serializa los decimales sin floats ni ceros sobrantes", () => {
    const i = ejemploEspec();
    const json = buildQrJson({ ...i, comprobante: { ...i.comprobante, impTotal: "1234.50", cotizacion: "1.000000" } });
    expect(json).toContain('"importe":1234.5,');
    expect(json).toContain('"ctz":1,');
    const j = buildQrJson({ ...i, comprobante: { ...i.comprobante, impTotal: "0.05", cotizacion: "1161.250000" } });
    expect(j).toContain('"importe":0.05,');
    expect(j).toContain('"ctz":1161.25,');
  });

  it("consumidor final sin identificar: tipoDocRec 99 y nroDocRec 0", () => {
    const i = muestra(6);
    const datos = JSON.parse(buildQrJson(i));
    expect(datos).toMatchObject({ tipoDocRec: 99, nroDocRec: 0, tipoCmp: 6 });
  });

  it("CAEA se informa con tipoCodAut A", () => {
    const i = ejemploEspec();
    const datos = JSON.parse(buildQrJson({ ...i, autorizacion: { ...i.autorizacion, tipoCodAut: "A" } }));
    expect(datos.tipoCodAut).toBe("A");
  });

  it("los campos salen en el orden de la especificación y con los tipos pedidos", () => {
    const datos = JSON.parse(buildQrJson(ejemploEspec()));
    expect(Object.keys(datos)).toEqual([
      "ver", "fecha", "cuit", "ptoVta", "tipoCmp", "nroCmp", "importe", "moneda", "ctz", "tipoDocRec", "nroDocRec", "tipoCodAut", "codAut",
    ]);
    expect(typeof datos.cuit).toBe("number");
    expect(typeof datos.fecha).toBe("string");
    expect(typeof datos.moneda).toBe("string");
    expect(typeof datos.tipoCodAut).toBe("string");
  });

  it.each([
    ["CAE corto", (i: PdfInput) => ({ ...i, autorizacion: { ...i.autorizacion, cae: "123" } })],
    ["fecha mal formada", (i: PdfInput) => ({ ...i, comprobante: { ...i.comprobante, fechaComprobante: "13/10/2020" } })],
    ["importe negativo", (i: PdfInput) => ({ ...i, comprobante: { ...i.comprobante, impTotal: "-1.00" } })],
    ["importe con 14 enteros", (i: PdfInput) => ({ ...i, comprobante: { ...i.comprobante, impTotal: "12345678901234.00" } })],
    ["punto de venta de 6 dígitos", (i: PdfInput) => ({ ...i, comprobante: { ...i.comprobante, puntoVenta: 100000 } })],
    ["CUIT de 10 dígitos", (i: PdfInput) => ({ ...i, emisor: { ...i.emisor, cuit: "3000000000" } })],
  ])("rechaza: %s", (_nombre, rompe) => {
    expect(() => buildQrJson(rompe(ejemploEspec()))).toThrow(PdfInputError);
  });
});
