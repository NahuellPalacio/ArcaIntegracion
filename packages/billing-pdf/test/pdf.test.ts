import { describe, expect, it } from "vitest";
import { PdfInputError, VERSION_PLANTILLA, formatMoneda, renderComprobantePdf, type PdfInput } from "../src";
import { TODOS_LOS_TIPOS, lineasGravadas, muestra } from "../src/muestras";
import { leerPdf, plano } from "./helpers";

describe("PDF de cada tipo de comprobante", () => {
  it("cubre los 27 tipos del catálogo", () => {
    expect(TODOS_LOS_TIPOS).toHaveLength(27);
  });

  it.each(TODOS_LOS_TIPOS.map((t) => [t.codigo, `${t.titulo} ${t.letra}`] as const))(
    "tipo %i (%s): se genera y el QR del PDF coincide con el comprobante",
    async (codigo) => {
      const tipo = TODOS_LOS_TIPOS.find((t) => t.codigo === codigo)!;
      const input = muestra(codigo);
      const r = await renderComprobantePdf(input);

      expect(r.pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(r.versionPlantilla).toBe(VERSION_PLANTILLA);
      expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);

      const [pagina, ...resto] = await leerPdf(r.pdf);
      expect(resto).toHaveLength(0);
      const texto = plano(pagina!.texto);

      expect(texto).toContain(tipo.titulo);
      expect(texto).toContain("ORIGINAL");
      expect(texto).toContain(`COD. ${String(codigo).padStart(2, "0")}`);
      expect(texto).toContain("Punto de Venta: 0003");
      expect(texto).toContain("Comp. Nro: 00000042");
      expect(texto).toContain("Fecha de Emisión: 04/12/2026");
      expect(texto).toContain("CAE N°: 70417054367476");
      expect(texto).toContain("Fecha de Vto. de CAE: 14/12/2026");
      expect(texto).toContain(`Importe Total: $ ${formatMoneda(input.comprobante.impTotal)}`);

      // El QR se decodifica DESDE el PDF (no desde la función que lo arma) y es el que se calculó.
      expect(pagina!.qr).toEqual([r.qrUrl]);
      const datos = JSON.parse(Buffer.from(new URL(r.qrUrl).searchParams.get("p")!, "base64").toString("utf8"));
      expect(datos).toMatchObject({
        ver: 1,
        fecha: "2026-12-04",
        cuit: Number(input.emisor.cuit),
        ptoVta: 3,
        tipoCmp: codigo,
        nroCmp: 42,
        moneda: "PES",
        ctz: 1,
        tipoCodAut: "E",
        codAut: 70417054367476,
      });
      expect(datos.importe).toBe(Number(input.comprobante.impTotal));
    },
  );

  it("el tratamiento del IVA depende de la letra", async () => {
    const leer = async (codigo: number) => plano((await leerPdf((await renderComprobantePdf(muestra(codigo))).pdf))[0]!.texto);

    for (const codigo of [1, 51, 201]) {
      const t = await leer(codigo);
      expect(t, `tipo ${codigo}`).toContain("Importe Neto Gravado: $ 1.500,00");
      expect(t).toContain("IVA 21%: $ 210,00");
      expect(t).toContain("IVA 10,5%: $ 52,50");
      expect(t).toContain("Importe Otros Tributos: $ 30,00");
      expect(t).toContain("Alícuota IVA");
      expect(t).toContain("Percepción Ingresos Brutos");
      expect(t).not.toContain("IVA Contenido");
    }
    for (const codigo of [6, 206]) {
      const t = await leer(codigo);
      expect(t, `tipo ${codigo}`).toContain("Régimen de Transparencia Fiscal al Consumidor");
      expect(t).toContain("IVA Contenido: $ 210,00");
      expect(t).not.toContain("Neto Gravado");
      expect(t).not.toContain("Alícuota IVA");
      expect(t).toContain("Consumidor Final");
    }
    for (const codigo of [11, 211]) {
      const t = await leer(codigo);
      expect(t, `tipo ${codigo}`).not.toContain("IVA Contenido");
      expect(t).not.toContain("Neto Gravado");
      expect(t).not.toContain("Alícuota IVA");
      expect(t).toContain("Importe Total: $ 1.000,00");
    }
  });

  it("51 a 54 son comprobantes A con la leyenda de retención (ARCA no tiene clase M), y la leyenda se imprime", async () => {
    // Hallazgo contra ARCA real: 51 = 'Factura A con Leyenda "Operación Sujeta a Retención"', etc.
    expect(new Set(TODOS_LOS_TIPOS.map((t) => t.letra))).toEqual(new Set(["A", "B", "C"]));
    for (const codigo of [51, 52, 53, 54]) {
      const tipo = TODOS_LOS_TIPOS.find((t) => t.codigo === codigo)!;
      expect(tipo).toMatchObject({ letra: "A", iva: "discrimina", leyenda: "Operación Sujeta a Retención" });
      const [p] = await leerPdf((await renderComprobantePdf(muestra(codigo))).pdf);
      const t = plano(p!.texto);
      expect(t, `tipo ${codigo}`).toContain("OPERACIÓN SUJETA A RETENCIÓN");
      expect(t).toContain(`COD. ${codigo}`);
      expect(t).toContain("Importe Neto Gravado"); // se discrimina el IVA como en cualquier A
    }
    // Y los demás no la llevan
    expect(plano((await leerPdf((await renderComprobantePdf(muestra(1))).pdf))[0]!.texto)).not.toContain("SUJETA A RETENCIÓN");
  });

  it("las notas de crédito y débito muestran el comprobante que corrigen", async () => {
    const r = await leerPdf((await renderComprobantePdf(muestra(3))).pdf);
    expect(plano(r[0]!.texto)).toContain("Comprobantes asociados: Factura A 0003-00000041 (20/11/2026)");
    const fce = await leerPdf((await renderComprobantePdf(muestra(213))).pdf);
    expect(plano(fce[0]!.texto)).toContain("Comprobantes asociados: Factura de crédito FCE C 0003-00000041");
  });

  it("FCE: período, vencimiento de pago y CBU", async () => {
    const t = plano((await leerPdf((await renderComprobantePdf(muestra(201))).pdf))[0]!.texto);
    expect(t).toContain("Período Facturado Desde: 01/11/2026");
    expect(t).toContain("Hasta: 30/11/2026");
    expect(t).toContain("Fecha de Vto. para el pago: 30/12/2026");
    expect(t).toContain("CBU del emisor: 0170099220000067797370");
    expect(t).toContain("Alias CBU: demo.mipyme.cobros");
  });

  it("moneda extranjera: símbolo y cotización", async () => {
    const i = muestra(1);
    const dol: PdfInput = { ...i, comprobante: { ...i.comprobante, moneda: "DOL", cotizacion: "1161.25" } };
    const r = await renderComprobantePdf(dol);
    const [p] = await leerPdf(r.pdf);
    expect(plano(p!.texto)).toContain("Moneda / Cotización: DOL / 1.161,25");
    expect(plano(p!.texto)).toContain("Importe Total: U$S 1.792,50");
    expect(JSON.parse(Buffer.from(new URL(r.qrUrl).searchParams.get("p")!, "base64").toString())).toMatchObject({ moneda: "DOL", ctz: 1161.25 });
  });

  it("copias, logo opcional y observaciones", async () => {
    const i = muestra(11);
    const r = await renderComprobantePdf({
      ...i,
      copia: "DUPLICADO",
      comprobante: { ...i.comprobante, observaciones: "Línea uno\nLínea dos" },
    });
    const t = plano((await leerPdf(r.pdf))[0]!.texto);
    expect(t).toContain("DUPLICADO");
    expect(t).not.toContain("ORIGINAL");
    expect(t).toContain("Observaciones Línea uno Línea dos");
  });

  it("el texto que Helvetica no puede dibujar se reemplaza en vez de romper el PDF", async () => {
    const i = muestra(11);
    const r = await renderComprobantePdf({
      ...i,
      comprobante: { ...i.comprobante, lineas: [{ ...i.comprobante.lineas[0]!, descripcion: "Servicio 漢字 ñandú" }] },
    });
    const t = plano((await leerPdf(r.pdf))[0]!.texto);
    expect(t).toContain("Servicio ?? ñandú");
  });

  it("con muchas líneas pagina: el CAE y el QR salen en cada página", async () => {
    const g = lineasGravadas(70);
    const base = muestra(1, { lineas: 70 });
    expect(base.comprobante.impTotal).toBe(g.total);
    const r = await renderComprobantePdf(base);
    const paginas = await leerPdf(r.pdf);
    expect(paginas.length).toBeGreaterThan(1);
    paginas.forEach((p, k) => {
      expect(plano(p.texto), `página ${k + 1}`).toContain("CAE N°: 70417054367476");
      expect(plano(p.texto)).toContain(`Pág. ${k + 1}/${paginas.length}`);
      expect(p.qr, `QR de la página ${k + 1}`).toEqual([r.qrUrl]);
    });
    // El total aparece una sola vez, en la última página, y no se corta entre páginas.
    const ultimo = plano(paginas.at(-1)!.texto);
    expect(ultimo).toContain(`Importe Total: $ ${formatMoneda(g.total)}`);
    // Encabezado de la tabla repetido en cada página
    paginas.forEach((p) => expect(plano(p.texto)).toContain("Producto / Servicio"));
  });
});

describe("reproducibilidad", () => {
  it("el mismo comprobante da el mismo PDF byte a byte (sha256 estable)", async () => {
    const a = await renderComprobantePdf(muestra(1));
    const b = await renderComprobantePdf(muestra(1));
    expect(b.sha256).toBe(a.sha256);
    expect(b.pdf.equals(a.pdf)).toBe(true);
  });

  it("un dato distinto cambia el PDF", async () => {
    const a = await renderComprobantePdf(muestra(1));
    const i = muestra(1);
    const b = await renderComprobantePdf({ ...i, autorizacion: { ...i.autorizacion, cae: "70417054367477" } });
    expect(b.sha256).not.toBe(a.sha256);
  });
});

describe("no imprime un comprobante fiscal con datos inconsistentes", () => {
  const casos: Array<[string, (i: PdfInput) => PdfInput, RegExp]> = [
    ["tipo sin plantilla", (i) => ({ ...i, comprobante: { ...i.comprobante, tipoComprobante: 19 } }), /sin plantilla/],
    ["CAE de 13 dígitos", (i) => ({ ...i, autorizacion: { ...i.autorizacion, cae: "7041705436747" } }), /14 dígitos/],
    ["CUIT inválido", (i) => ({ ...i, emisor: { ...i.emisor, cuit: "30-0000000-7" } }), /CUIT/],
    ["ImpTotal que no suma", (i) => ({ ...i, comprobante: { ...i.comprobante, impTotal: "1792.51" } }), /ImpTotal/],
    ["IVA que no coincide con su detalle", (i) => ({ ...i, comprobante: { ...i.comprobante, iva: [{ alicuotaId: 5, baseImp: "1500.00", importe: "262.50" }, { alicuotaId: 4, baseImp: "0.00", importe: "0.01" }] } }), /ImpIVA/],
    ["tributos que no coinciden", (i) => ({ ...i, comprobante: { ...i.comprobante, tributos: [] } }), /ImpTrib/],
    ["servicios sin fechas", (i) => ({ ...i, comprobante: { ...i.comprobante, concepto: 2 } }), /fechaServicioDesde/],
    ["sin líneas", (i) => ({ ...i, comprobante: { ...i.comprobante, lineas: [] } }), /líneas/],
    ["moneda PES con cotización distinta de 1", (i) => ({ ...i, comprobante: { ...i.comprobante, cotizacion: "2" } }), /cotización/i],
    ["importe con 3 decimales", (i) => ({ ...i, comprobante: { ...i.comprobante, impNeto: "1500.001" } }), /decimales/],
  ];
  it.each(casos)("%s", async (_n, rompe, patron) => {
    await expect(renderComprobantePdf(rompe(muestra(1)))).rejects.toThrow(patron);
  });

  it("los errores de datos son PdfInputError", async () => {
    await expect(renderComprobantePdf({ ...muestra(1), autorizacion: { cae: "x", caeVencimiento: "2026-12-14" } })).rejects.toBeInstanceOf(PdfInputError);
  });

  it("falla si falta la descripción de una condición IVA que no está en el catálogo", async () => {
    const i = muestra(1);
    await expect(renderComprobantePdf({ ...i, receptor: { ...i.receptor, condicionIva: { id: 999 } } })).rejects.toThrow(/sin descripción/);
    const ok = await renderComprobantePdf({ ...i, receptor: { ...i.receptor, condicionIva: { id: 999, descripcion: "Condición nueva" } } });
    expect(plano((await leerPdf(ok.pdf))[0]!.texto)).toContain("Condición nueva");
  });
});

describe("marca de agua", () => {
  const MARCA = "HOMOLOGACIÓN · SIN VALIDEZ FISCAL";

  it("aparece en cada página cuando se pide, y el resto del comprobante no cambia", async () => {
    const r = await renderComprobantePdf({ ...muestra(11), marcaAgua: MARCA });
    const paginas = await leerPdf(r.pdf);
    paginas.forEach((p) => expect(plano(p.texto)).toContain(MARCA));
    const texto = plano(paginas[0]!.texto);
    expect(texto).toContain("CAE N°: 70417054367476");
    expect(paginas[0]!.qr).toEqual([r.qrUrl]);
  });

  it("sin la opción no hay marca, y con ella el PDF es otro", async () => {
    const sin = await renderComprobantePdf(muestra(11));
    const con = await renderComprobantePdf({ ...muestra(11), marcaAgua: MARCA });
    expect(plano((await leerPdf(sin.pdf))[0]!.texto)).not.toContain("SIN VALIDEZ FISCAL");
    expect(con.sha256).not.toBe(sin.sha256);
  });

  it("vacía o de más de 60 caracteres es un error de datos", async () => {
    await expect(renderComprobantePdf({ ...muestra(11), marcaAgua: "  " })).rejects.toThrow(/marca de agua/);
    await expect(renderComprobantePdf({ ...muestra(11), marcaAgua: "x".repeat(61) })).rejects.toBeInstanceOf(PdfInputError);
  });
});
