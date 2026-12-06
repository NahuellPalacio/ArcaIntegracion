import { beforeAll, describe, expect, it } from "vitest";
import { COD, TIPOS, TIPOS_POR_CONDICION, type CondicionEmisor } from "../src";
import { entorno, solicitud, type Entorno } from "./helpers";

/**
 * ⚠ Estas pruebas verifican que el SISTEMA maneja bien lo que el simulador decide. Qué tipos admite cada condición
 * es un modelo (ver catalogos.ts); la tabla real de ARCA se contrasta en la fase C con homologación.
 */
describe.each(["RI", "MONOTRIBUTO", "EXENTO"] as CondicionEmisor[])("matriz de tipos: emisor %s", (condicion) => {
  let e: Entorno;
  beforeAll(async () => {
    e = await entorno(condicion);
  });

  it.each(TIPOS.map((t) => [t.id, t.desc] as const))("tipo %i (%s)", async (id) => {
    const permitido = TIPOS_POR_CONDICION[condicion].includes(id);
    const r = await e.wsfe.caeSolicitar(solicitud(id, 1));
    if (permitido) {
      expect(r.observaciones, "no debería traer observaciones").toEqual([]);
      expect(r.resultado).toBe("A");
      expect(r.cae).toMatch(/^\d{14}$/);
      expect(e.sim.autorizado(e.emisor.cuit, 1, id, 1)?.cae).toBe(r.cae);
    } else {
      expect(r.resultado).toBe("R");
      expect(r.cae).toBeUndefined();
      expect(r.observaciones.map((o) => o.code)).toContain(COD.TIPO_NO_PERMITIDO);
      expect(e.sim.autorizado(e.emisor.cuit, 1, id, 1)).toBeUndefined();
    }
  });

  it("cada tipo permitido quedó autorizado y los demás no", () => {
    const esperado = TIPOS_POR_CONDICION[condicion].length;
    expect(e.sim.todosLosAutorizados()).toHaveLength(esperado);
  });
});

describe("reglas de rechazo", () => {
  let e: Entorno;
  beforeAll(async () => {
    e = await entorno("RI");
  });
  const codigos = (r: { observaciones: { code: number }[] }) => r.observaciones.map((o) => o.code);

  it("ventana de fecha: hasta 5 días para productos, 10 para servicios", async () => {
    expect((await e.wsfe.caeSolicitar(solicitud(6, 1, { cbteFch: "20261128" }))).resultado).toBe("R"); // 6 días antes
    expect((await e.wsfe.caeSolicitar(solicitud(6, 1, { cbteFch: "20261129" }))).resultado).toBe("A"); // 5 días antes
    const serv = { concepto: 2 as const, fchServDesde: "20261101", fchServHasta: "20261130", fchVtoPago: "20261215" };
    expect((await e.wsfe.caeSolicitar(solicitud(6, 2, { ...serv, cbteFch: "20261123" }))).resultado).toBe("R"); // 11 días antes
    expect((await e.wsfe.caeSolicitar(solicitud(6, 2, { ...serv, cbteFch: "20261124" }))).resultado).toBe("A"); // 10 días antes: el límite
  });

  it("IVA que no corresponde a la alícuota", async () => {
    const r = await e.wsfe.caeSolicitar(
      solicitud(1, 1, { impTotal: "1200.00", impIVA: "200.00", iva: [{ id: 5, baseImp: "1000.00", importe: "200.00" }] }),
    );
    expect(r.resultado).toBe("R");
    expect(codigos(r)).toContain(COD.IVA_INCONSISTENTE);
  });

  it("factura A/B sin detalle de IVA", async () => {
    const r = await e.wsfe.caeSolicitar(solicitud(1, 1, { impTotal: "1000.00", impIVA: "0.00", iva: undefined }));
    expect(codigos(r)).toContain(COD.IVA_INCONSISTENTE);
  });

  it("comprobante A a un receptor sin CUIT", async () => {
    const r = await e.wsfe.caeSolicitar(solicitud(1, 1, { docTipo: 96, docNro: "30111222" }));
    expect(codigos(r)).toContain(COD.DOCUMENTO_INVALIDO);
  });

  it("condición de IVA del receptor que no corresponde a la clase", async () => {
    const r = await e.wsfe.caeSolicitar(solicitud(1, 1, { condicionIvaReceptorId: 5 })); // consumidor final en una A
    expect(codigos(r)).toContain(COD.CONDICION_IVA_INCOMPATIBLE);
  });

  it("notas de crédito y débito: exigen comprobante asociado y que exista", async () => {
    const sin = await e.wsfe.caeSolicitar(solicitud(3, 1, { cbtesAsoc: undefined }));
    expect(codigos(sin)).toContain(COD.FALTAN_ASOCIADOS);
    const inexistente = await e.wsfe.caeSolicitar(solicitud(3, 1, { cbtesAsoc: [{ tipo: 1, ptoVta: 1, nro: 99 }] }));
    expect(codigos(inexistente)).toContain(COD.ASOCIADO_INEXISTENTE);
    await e.wsfe.caeSolicitar(solicitud(1, 1));
    expect((await e.wsfe.caeSolicitar(solicitud(3, 1))).resultado).toBe("A");
  });

  it("FCE: la factura exige el CBU del emisor", async () => {
    const r = await e.wsfe.caeSolicitar(solicitud(201, 1, { opcionales: undefined }));
    expect(codigos(r)).toContain(COD.FCE_SIN_CBU);
    const malo = await e.wsfe.caeSolicitar(solicitud(201, 1, { opcionales: [{ id: "2101", valor: "123" }] }));
    expect(codigos(malo)).toContain(COD.FCE_SIN_CBU);
  });

  it("junta todos los motivos, como ARCA, en vez de cortar en el primero", async () => {
    const r = await e.wsfe.caeSolicitar(solicitud(1, 7, { docTipo: 96, condicionIvaReceptorId: 5, cbteFch: "20260101" }));
    expect(new Set(codigos(r))).toEqual(
      new Set([COD.NUMERACION, COD.DOCUMENTO_INVALIDO, COD.CONDICION_IVA_INCOMPATIBLE, COD.FECHA_FUERA_DE_RANGO]),
    );
  });

  it("un rechazo no consume número ni deja rastro en ARCA", async () => {
    const e2 = await entorno("RI");
    await e2.wsfe.caeSolicitar(solicitud(1, 1, { docTipo: 96 }));
    expect(await e2.wsfe.compUltimoAutorizado(1, 1)).toBe(0);
    expect(await e2.wsfe.compConsultar(1, 1, 1)).toBeNull();
  });
});
