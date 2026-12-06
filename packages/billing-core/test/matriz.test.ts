import { TIPOS, TIPOS_POR_CONDICION, type CondicionEmisor } from "@nahuellpalacio/arca-sim";
import { autorizaciones, documentosComprobante } from "@nahuellpalacio/billing-db";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { leerDocumento } from "../src";
import { borrador, crearDb, crearEntorno, emitir, facturaDelGrupo, type Db, type Entorno } from "./entorno";
import { datosDelQr, leerPdf } from "./pdf";

/**
 * Cada condición de emisor × cada uno de los 27 tipos, de punta a punta: borrador en la base -> WSAA (firma CMS real) ->
 * WSFEv1 -> autorización en la base -> PDF -> QR.
 *
 * ⚠ Qué tipos admite cada condición lo decide el SIMULADOR (modelo en arca-sim/catalogos.ts). Esto prueba que el
 * sistema se comporta bien frente a cada decisión; la tabla real de ARCA se contrasta en la fase C.
 */
let db: Db;
beforeAll(async () => {
  db = await crearDb();
});

describe.each(["RI", "MONOTRIBUTO", "EXENTO"] as CondicionEmisor[])("emisor %s × cada tipo de comprobante", (condicion) => {
  let e: Entorno;
  beforeAll(async () => {
    e = await crearEntorno(db, { condicion });
  });

  it.each(TIPOS.map((t) => [t.id, t.desc] as const))("tipo %i (%s)", async (id) => {
    const t = TIPOS.find((x) => x.id === id)!;
    const permitido = TIPOS_POR_CONDICION[condicion].includes(id);
    // Las notas de crédito y débito referencian la factura del grupo, que ya se emitió antes (1 por tipo, número 1).
    const asociados = t.nota === "NC" || t.nota === "ND" ? [{ tipo: facturaDelGrupo(id), puntoVenta: 1, numero: 1 }] : [];
    const { c, r } = await emitir(e, id, { asociados });

    if (!permitido) {
      expect(r.estado).toBe("RECHAZADO");
      expect(r.cae).toBeUndefined();
      expect(r.documento).toBeUndefined();
      expect(r.observaciones!.map((o) => o.code)).toContain(90002);
      expect(e.sim.autorizado(e.cuit, 1, id, 1)).toBeUndefined();
      return;
    }

    expect(r, JSON.stringify(r)).toMatchObject({ estado: "AUTORIZADO", numero: 1, documento: { estado: "DISPONIBLE" } });
    expect(r.cae).toMatch(/^\d{14}$/);
    const enArca = e.sim.autorizado(e.cuit, 1, id, 1)!;
    expect(enArca.cae).toBe(r.cae);

    // El PDF generado desde la base: su QR se decodifica del propio PDF y coincide con lo que ARCA tiene registrado.
    const doc = (await leerDocumento(e.ctx, e.org, c.id))!;
    const leido = await leerPdf(doc.pdf);
    expect(leido.qr).toHaveLength(1);
    const qr = datosDelQr(leido.qr[0]!);
    expect(qr).toMatchObject({
      ver: 1,
      fecha: "2026-12-04",
      cuit: Number(e.cuit),
      ptoVta: 1,
      tipoCmp: id,
      nroCmp: 1,
      importe: Number(enArca.det.impTotal),
      moneda: "PES",
      ctz: 1,
      tipoDocRec: enArca.det.docTipo,
      nroDocRec: Number(enArca.det.docNro),
      tipoCodAut: "E",
      codAut: Number(enArca.cae),
    });
    expect(leido.texto).toContain(`CAE N°: ${r.cae}`);
    expect(leido.texto).toContain(`Comp. Nro: 00000001`);
    if (t.leyenda) expect(leido.texto).toContain("OPERACIÓN SUJETA A RETENCIÓN"); // códigos 51 a 54: A con leyenda, no clase M
    expect(leido.texto).toContain(t.desc.includes("FCE") ? "MiPyMEs" : t.nota === "F" ? "FACTURA" : t.nota === "ND" ? "NOTA DE DÉBITO" : t.nota === "NC" ? "NOTA DE CRÉDITO" : t.nota === "R" ? "RECIBO" : "NOTA DE VENTA");
  });

  it("autorizó exactamente los tipos que le corresponden, y cada uno con su PDF", async () => {
    const esperados = TIPOS_POR_CONDICION[condicion];
    const auts = await e.db.select().from(autorizaciones).where(eq(autorizaciones.emisorId, e.emisorId));
    expect(auts.map((a) => a.tipoComprobante).sort((a, b) => a - b)).toEqual([...esperados].sort((a, b) => a - b));
    expect(e.sim.todosLosAutorizados()).toHaveLength(esperados.length);
    const docs = await e.db.select().from(documentosComprobante).where(eq(documentosComprobante.estado, "DISPONIBLE"));
    expect(docs.filter((d) => auts.some((a) => a.comprobanteId === d.comprobanteId))).toHaveLength(esperados.length);
  });
});
