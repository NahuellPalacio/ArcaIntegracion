import { describe, expect, it } from "vitest";
import { ArcaBusinessError, ArcaUncertainResultError, Wsfev1Client } from "@nahuellpalacio/arca";
import { CAPTURA, COD, TIPOS, TIPO_POR_ID } from "../src";
import { CUIT, entorno, solicitud } from "./helpers";

describe("consultas y catálogos", () => {
  it("FEDummy responde sin autenticación", async () => {
    const e = await entorno();
    expect(await e.wsfe.feDummy()).toEqual({ appServer: "OK", dbServer: "OK", authServer: "OK" });
  });

  it("puntos de venta y catálogos con el formato que parsea el cliente", async () => {
    const e = await entorno();
    expect((await e.wsfe.getPtosVenta()).map((p) => p["Nro"])).toEqual(["1", "2"]);
    expect(await e.wsfe.getTiposCbte()).toHaveLength(CAPTURA.tiposCbte.length); // los 36 reales, no solo los 27 emitibles
    expect((await e.wsfe.getTiposDoc()).some((d) => d["Id"] === "80" && d["Desc"] === "CUIT")).toBe(true);
    expect((await e.wsfe.getTiposIva()).map((d) => d["Id"])).toContain("5");
    expect((await e.wsfe.getTiposMonedas()).map((d) => d["Id"]).slice(0, 2)).toEqual(["PES", "DOL"]);
    expect((await e.wsfe.getTiposTributos()).length).toBeGreaterThan(0);
    expect((await e.wsfe.getTiposConcepto()).map((d) => d["Id"])).toEqual(["1", "2", "3"]);
    const claseA = await e.wsfe.getCondicionIvaReceptor("A");
    expect(claseA.every((r) => r["Cmp_Clase"] === "A")).toBe(true);
    expect(claseA.map((r) => r["Id"])).toContain("1");
  });

  it("el catálogo de tipos es el REAL de ARCA: 51 a 54 son comprobantes A con leyenda, NO la clase M", async () => {
    const e = await entorno();
    const tipos = await e.wsfe.getTiposCbte();
    expect(tipos.find((t) => t["Id"] === "51")!["Desc"]).toBe('Factura A con Leyenda "Operación Sujeta a Retención"');
    expect(tipos.some((t) => /\bM\b/.test(t["Desc"]!))).toBe(false); // ARCA no lista ninguna clase M
    for (const id of [51, 52, 53, 54]) {
      expect(TIPO_POR_ID.get(id)).toMatchObject({ clase: "A", leyenda: true });
    }
    // Los 9 tipos de uso especial se pueden consultar pero el simulador no los emite
    const sinReglas = tipos.map((t) => Number(t["Id"])).filter((id) => !TIPO_POR_ID.has(id));
    expect(sinReglas.sort((a, b) => a - b)).toEqual([34, 35, 39, 40, 49, 60, 61, 63, 64]);
  });

  it("último autorizado arranca en 0 y avanza con cada aprobación", async () => {
    const e = await entorno();
    expect(await e.wsfe.compUltimoAutorizado(1, 6)).toBe(0);
    await e.wsfe.caeSolicitar(solicitud(6, 1));
    expect(await e.wsfe.compUltimoAutorizado(1, 6)).toBe(1);
    expect(await e.wsfe.compUltimoAutorizado(1, 1)).toBe(0); // otra secuencia
  });

  it("fijarUltimo simula emisiones hechas por fuera de nuestro sistema", async () => {
    const e = await entorno();
    e.sim.fijarUltimo(CUIT, 1, 6, 40);
    expect(await e.wsfe.compUltimoAutorizado(1, 6)).toBe(40);
  });

  it("un CUIT sin puntos de venta: ARCA responde 602 y el cliente lo entiende como lista vacía", async () => {
    const e = await entorno();
    e.emisor.ptosVenta.length = 0;
    expect(await e.wsfe.getPtosVenta()).toEqual([]);
  });

  it("como ARCA real, el último autorizado responde 0 para CUALQUIER punto de venta y para los 36 tipos del catálogo", async () => {
    // Capturado de homologación: no valida el punto de venta ni dice nada de qué puede emitir el CUIT.
    const e = await entorno();
    for (const pto of [1, 9, 99, 12345]) expect(await e.wsfe.compUltimoAutorizado(pto, 6)).toBe(0);
    for (const t of CAPTURA.tiposCbte) expect(await e.wsfe.compUltimoAutorizado(1, Number(t.Id))).toBe(0);
  });

  it("un tipo que no está en el catálogo da error de negocio", async () => {
    const e = await entorno();
    await expect(e.wsfe.compUltimoAutorizado(1, 999)).rejects.toBeInstanceOf(ArcaBusinessError);
  });
});

describe("autenticación", () => {
  it("token inválido: 600 y nada se procesa", async () => {
    const e = await entorno();
    const mal = new Wsfev1Client({ env: "homologacion", cuit: CUIT, getAuth: async () => ({ token: "x", sign: "y" }), transport: e.sim.transport });
    const r = await mal.caeSolicitar(solicitud(6, 1));
    expect(r.resultado).toBeNull();
    expect(r.errors[0]!.code).toBe(COD.TOKEN_INVALIDO);
    expect(e.sim.todosLosAutorizados()).toHaveLength(0);
  });

  it("CUIT que no es el del token: 601", async () => {
    const e = await entorno();
    const otro = new Wsfev1Client({ env: "homologacion", cuit: "20111111112", getAuth: async () => ({ token: e.ticket.token, sign: e.ticket.sign }), transport: e.sim.transport });
    const r = await otro.caeSolicitar(solicitud(6, 1));
    expect(r.errors[0]!.code).toBe(COD.CUIT_NO_INCLUIDA);
  });

  it("el ticket vencido deja de valer", async () => {
    const e = await entorno();
    e.reloj.ahora = new Date(e.reloj.ahora.getTime() + 13 * 3_600_000);
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1, { cbteFch: "20261204" }));
    expect(r.errors[0]!.code).toBe(COD.TOKEN_INVALIDO);
  });
});

describe("FECAESolicitar", () => {
  it("aprueba: CAE de 14 dígitos, vencimiento a 10 días y comprobante consultable", async () => {
    const e = await entorno();
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1));
    expect(r).toMatchObject({ resultado: "A", cbteDesde: "1", cbteHasta: "1", cbteFch: "20261204", uncertain: false });
    expect(r.cae).toMatch(/^\d{14}$/);
    expect(r.caeFchVto).toBe("20261214");
    expect(r.errors).toEqual([]);

    const c = await e.wsfe.compConsultar(6, 1, 1);
    expect(c).toMatchObject({ cae: r.cae, caeFchVto: "20261214", resultado: "A", impTotal: "1210", docTipo: "99", cbteFch: "20261204" });
  });

  it("repetir un número ya autorizado se rechaza con 10016 y NO duplica el comprobante", async () => {
    const e = await entorno();
    await e.wsfe.caeSolicitar(solicitud(6, 1));
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1));
    expect(r.resultado).toBe("R");
    expect(r.cae).toBeUndefined();
    expect(r.observaciones[0]!.code).toBe(COD.NUMERACION);
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("saltearse un número también se rechaza", async () => {
    const e = await entorno();
    const r = await e.wsfe.caeSolicitar(solicitud(6, 5));
    expect(r.resultado).toBe("R");
    expect(r.observaciones.map((o) => o.code)).toContain(COD.NUMERACION);
  });

  it("FECompConsultar de algo que ARCA no tiene devuelve null (602)", async () => {
    const e = await entorno();
    expect(await e.wsfe.compConsultar(6, 1, 77)).toBeNull();
  });

  it("aprobar con observaciones sigue siendo aprobado", async () => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", { tipo: "aprobar-con-observaciones", obs: [{ code: 10238, msg: "La CUIT receptora ingresada no existe." }] });
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1));
    expect(r.resultado).toBe("A");
    expect(r.cae).toBeDefined();
    expect(r.observaciones).toEqual([{ code: 10238, msg: "La CUIT receptora ingresada no existe." }]);
  });

  it("rechazo forzado: R sin CAE y sin consumir el número", async () => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", { tipo: "rechazar", obs: [{ code: 10246, msg: "Campo Condición Frente al IVA del receptor es obligatorio" }] });
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1));
    expect(r.resultado).toBe("R");
    expect(r.observaciones[0]!.code).toBe(10246);
    expect(await e.wsfe.compUltimoAutorizado(1, 6)).toBe(0);
  });

  it("un punto de venta no habilitado: solo <Errors>, resultado nulo", async () => {
    const e = await entorno();
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1, { ptoVta: 9 }));
    expect(r.resultado).toBeNull();
    expect(r.errors[0]!.code).toBe(COD.PTO_VTA_NO_HABILITADO);
    expect(r.uncertain).toBe(false);
  });
});

describe("fallas de red: el cliente real las clasifica y el estado de ARCA es el esperado", () => {
  const caso = async (falla: Parameters<Awaited<ReturnType<typeof entorno>>["sim"]["programar"]>[1]) => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", falla);
    const r = await e.wsfe.caeSolicitar(solicitud(6, 1)).then(
      (v) => ({ v }),
      (err) => ({ err }),
    );
    return { e, r, procesado: e.sim.todosLosAutorizados().length === 1 };
  };

  it("timeout: se pierde el pedido, ARCA no lo procesó", async () => {
    const { r, procesado } = await caso({ tipo: "timeout" });
    expect("err" in r && r.err).toBeInstanceOf(ArcaUncertainResultError);
    expect(procesado).toBe(false);
  });

  it("timeout DESPUÉS de procesar: incierto para el cliente, pero ARCA SÍ autorizó", async () => {
    const { e, r, procesado } = await caso({ tipo: "timeout-despues" });
    expect("err" in r && r.err).toBeInstanceOf(ArcaUncertainResultError);
    expect(procesado).toBe(true);
    // ...y la conciliación lo encuentra:
    const c = await e.wsfe.compConsultar(6, 1, 1);
    expect(c?.cae).toMatch(/^\d{14}$/);
  });

  it.each(["http-500", "basura"] as const)("%s: respuesta inutilizable = incierto, sin procesar", async (tipo) => {
    const { r, procesado } = await caso({ tipo });
    expect("err" in r && r.err).toBeInstanceOf(ArcaUncertainResultError);
    expect(procesado).toBe(false);
  });

  it("SOAP Fault: incierto, aunque no se haya procesado", async () => {
    const { r, procesado } = await caso({ tipo: "soap-fault" });
    expect("err" in r && r.err).toBeInstanceOf(ArcaUncertainResultError);
    expect(procesado).toBe(false);
  });

  it.each([500, 501, 502] as const)("error de infraestructura %i sin procesar: uncertain=true", async (code) => {
    const { r, procesado } = await caso({ tipo: "infra", code });
    expect("v" in r && r.v.uncertain).toBe(true);
    expect("v" in r && r.v.resultado).toBeNull();
    expect(procesado).toBe(false);
  });

  it("502 pero ARCA SÍ procesó: el caso que obliga a conciliar antes de reintentar", async () => {
    const { e, r, procesado } = await caso({ tipo: "infra-despues", code: 502 });
    expect("v" in r && r.v.uncertain).toBe(true);
    expect("v" in r && r.v.cae).toBeUndefined();
    expect(procesado).toBe(true);
    expect((await e.wsfe.compConsultar(6, 1, 1))?.cae).toBeDefined();
  });

  it("servidor lento: el cliente se rinde por timeout y ARCA igual termina de procesar", async () => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", { tipo: "lento", ms: 120 });
    const err = await e.cliente({ caeTimeoutMs: 30 }).caeSolicitar(solicitud(6, 1)).catch((x) => x);
    expect(err).toBeInstanceOf(ArcaUncertainResultError);
    expect(e.sim.todosLosAutorizados()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 250));
    expect(e.sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("las fallas se consumen: la siguiente llamada vuelve a la normalidad", async () => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", { tipo: "timeout" });
    await e.wsfe.caeSolicitar(solicitud(6, 1)).catch(() => undefined);
    expect((await e.wsfe.caeSolicitar(solicitud(6, 1))).resultado).toBe("A");
  });

  it("`cuando` permite apuntar la falla a un comprobante puntual", async () => {
    const e = await entorno();
    e.sim.programar("FECAESolicitar", { tipo: "timeout" }, { cuando: (p) => p.nro === 2 });
    expect((await e.wsfe.caeSolicitar(solicitud(6, 1))).resultado).toBe("A");
    await expect(e.wsfe.caeSolicitar(solicitud(6, 2))).rejects.toBeInstanceOf(ArcaUncertainResultError);
  });
});
