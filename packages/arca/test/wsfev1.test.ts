import { describe, expect, it } from "vitest";
import { ArcaBusinessError, ArcaUncertainResultError, ArcaValidationError, ArcaTransportError } from "../src/errors";
import { Wsfev1Client, assertComprobante, buildDetRequest } from "../src/wsfev1";
import { facturaB, facturaC, fakeTransport, soap } from "./helpers";

const client = (responses: Array<string | Error>) => {
  const f = fakeTransport(responses);
  const c = new Wsfev1Client({
    env: "homologacion",
    cuit: "30123456789",
    getAuth: async () => ({ token: "T", sign: "S" }),
    transport: f.transport,
  });
  return { c, ...f };
};

const caeResp = (cabRes: string, det: string, extra = "") =>
  soap(
    `<FECAESolicitarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECAESolicitarResult>` +
      `<FeCabResp><Cuit>30123456789</Cuit><PtoVta>2</PtoVta><CbteTipo>11</CbteTipo><FchProceso>20261201101500</FchProceso><CantReg>1</CantReg><Resultado>${cabRes}</Resultado></FeCabResp>` +
      `<FeDetResp><FECAEDetResponse>${det}</FECAEDetResponse></FeDetResp>${extra}</FECAESolicitarResult></FECAESolicitarResponse>`,
  );

describe("armado del request FECAESolicitar", () => {
  it("respeta el orden de elementos del manual 4.8, con CondicionIVAReceptorId", () => {
    const xml = buildDetRequest(facturaB);
    const order = [
      "Concepto", "DocTipo", "DocNro", "CbteDesde", "CbteHasta", "CbteFch", "ImpTotal", "ImpTotConc", "ImpNeto",
      "ImpOpEx", "ImpTrib", "ImpIVA", "MonId", "MonCotiz", "CondicionIVAReceptorId", "Tributos", "Iva",
    ];
    const positions = order.map((t) => xml.indexOf(`<ar:${t}>`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(xml).toContain("<ar:CondicionIVAReceptorId>5</ar:CondicionIVAReceptorId>");
  });

  it("envía un solo comprobante por request, a la URL y SOAPAction correctos", async () => {
    const { c, calls } = client([caeResp("A", "<Concepto>2</Concepto><CbteDesde>8</CbteDesde><CbteHasta>8</CbteHasta><Resultado>A</Resultado><CAE>70123456789012</CAE><CbteFch>20261201</CbteFch><CAEFchVto>20261211</CAEFchVto>")]);
    await c.caeSolicitar(facturaC);
    expect(calls[0]!.url).toBe("https://wswhomo.afip.gov.ar/wsfev1/service.asmx");
    expect(calls[0]!.soapAction).toBe("http://ar.gov.afip.dif.FEV1/FECAESolicitar");
    expect(calls[0]!.body).toContain("<ar:CantReg>1</ar:CantReg>");
    expect(calls[0]!.body).toContain("<ar:Cuit>30123456789</ar:Cuit>");
  });
});

describe("validación local", () => {
  it("acepta los importes del ejemplo del manual (factura A con IVA y tributo)", () => {
    expect(() => assertComprobante(facturaB)).not.toThrow();
  });
  it.each([
    ["total que no cierra", { impTotal: "184.06" }],
    ["IVA que no coincide con las alícuotas", { impIVA: "26.00" }],
    ["importe con float", { impNeto: "150.001" }],
    ["falta condición IVA", { condicionIvaReceptorId: undefined as unknown as number }],
    ["servicio sin fechas", { ...facturaC, fchVtoPago: undefined, fchServDesde: undefined }],
  ])("rechaza %s", (_n, patch) => {
    expect(() => assertComprobante({ ...facturaB, ...patch })).toThrow(ArcaValidationError);
  });
});

describe("resultado de FECAESolicitar", () => {
  it("aprobado con observaciones sigue siendo aprobado", async () => {
    const { c } = client([
      caeResp("A", "<Concepto>2</Concepto><CbteDesde>8</CbteDesde><CbteHasta>8</CbteHasta><Resultado>A</Resultado><CAE>70123456789012</CAE><CbteFch>20261201</CbteFch><CAEFchVto>20261211</CAEFchVto><Observaciones><Obs><Code>10238</Code><Msg>La CUIT receptora ingresada no existe.</Msg></Obs></Observaciones>"),
    ]);
    const r = await c.caeSolicitar(facturaC);
    expect(r.resultado).toBe("A");
    expect(r.cae).toBe("70123456789012");
    expect(r.observaciones).toEqual([{ code: 10238, msg: "La CUIT receptora ingresada no existe." }]);
    expect(r.uncertain).toBe(false);
  });

  it("rechazo: sin CAE y con el motivo", async () => {
    const { c } = client([
      caeResp("R", "<Concepto>2</Concepto><CbteDesde>8</CbteDesde><CbteHasta>8</CbteHasta><Resultado>R</Resultado><CAE></CAE><Observaciones><Obs><Code>10246</Code><Msg>Campo Condición Frente al IVA del receptor es obligatorio</Msg></Obs></Observaciones>"),
    ]);
    const r = await c.caeSolicitar(facturaC);
    expect(r.resultado).toBe("R");
    expect(r.cae).toBeUndefined();
    expect(r.observaciones[0]!.code).toBe(10246);
  });

  it("solo <Errors> (p. ej. CUIT representada no incluida en token): resultado null, no incierto", async () => {
    const { c } = client([
      soap(`<FECAESolicitarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECAESolicitarResult><Errors><Err><Code>601</Code><Msg>CUIT representada no incluida en token.</Msg></Err></Errors></FECAESolicitarResult></FECAESolicitarResponse>`),
    ]);
    const r = await c.caeSolicitar(facturaC);
    expect(r.resultado).toBeNull();
    expect(r.errors[0]!.code).toBe(601);
    expect(r.uncertain).toBe(false);
  });

  it("error 502 de infraestructura: marcado como incierto", async () => {
    const { c } = client([
      soap(`<FECAESolicitarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECAESolicitarResult><Errors><Err><Code>502</Code><Msg>Error interno de base de datos - Autorizador CAE - Transacción Activa</Msg></Err></Errors></FECAESolicitarResult></FECAESolicitarResponse>`),
    ]);
    expect((await c.caeSolicitar(facturaC)).uncertain).toBe(true);
  });

  it("timeout o red caída después de enviar: ArcaUncertainResultError, nunca un rechazo", async () => {
    const { c } = client([new ArcaTransportError("timeout")]);
    await expect(c.caeSolicitar(facturaC)).rejects.toBeInstanceOf(ArcaUncertainResultError);
  });

  it("rechaza localmente antes de llamar a ARCA", async () => {
    const { c, calls } = client([]);
    await expect(c.caeSolicitar({ ...facturaC, impTotal: "1.00" })).rejects.toBeInstanceOf(ArcaValidationError);
    expect(calls).toHaveLength(0);
  });
});

describe("consultas", () => {
  it("FECompUltimoAutorizado devuelve el número", async () => {
    const { c, calls } = client([
      soap(`<FECompUltimoAutorizadoResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECompUltimoAutorizadoResult><PtoVta>2</PtoVta><CbteTipo>11</CbteTipo><CbteNro>7</CbteNro></FECompUltimoAutorizadoResult></FECompUltimoAutorizadoResponse>`),
    ]);
    expect(await c.compUltimoAutorizado(2, 11)).toBe(7);
    // orden del manual: PtoVta antes de CbteTipo
    expect(calls[0]!.body.indexOf("<ar:PtoVta>")).toBeLessThan(calls[0]!.body.indexOf("<ar:CbteTipo>"));
  });

  it("FECompConsultar: 602 significa que ARCA no lo tiene (null)", async () => {
    const { c } = client([
      soap(`<FECompConsultarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECompConsultarResult><Errors><Err><Code>602</Code><Msg>No existen datos en nuestros registros.</Msg></Err></Errors></FECompConsultarResult></FECompConsultarResponse>`),
    ]);
    expect(await c.compConsultar(11, 2, 8)).toBeNull();
  });

  it("FECompConsultar: recupera CAE y datos fiscales para conciliar", async () => {
    const { c } = client([
      soap(`<FECompConsultarResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FECompConsultarResult><ResultGet><Concepto>2</Concepto><DocTipo>99</DocTipo><DocNro>0</DocNro><CbteDesde>8</CbteDesde><CbteHasta>8</CbteHasta><CbteFch>20261201</CbteFch><ImpTotal>1500</ImpTotal><ImpNeto>1500</ImpNeto><MonId>PES</MonId><MonCotiz>1</MonCotiz><Resultado>A</Resultado><CodAutorizacion>70123456789012</CodAutorizacion><FchVto>20261211</FchVto><FchProceso>20261201101500</FchProceso></ResultGet></FECompConsultarResult></FECompConsultarResponse>`),
    ]);
    const r = await c.compConsultar(11, 2, 8);
    expect(r).toMatchObject({ cae: "70123456789012", impTotal: "1500", docNro: "0", resultado: "A" });
  });

  it("catálogo de condición IVA del receptor", async () => {
    const { c, calls } = client([
      soap(`<FEParamGetCondicionIvaReceptorResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FEParamGetCondicionIvaReceptorResult><ResultGet><CondicionIvaReceptor><Id>5</Id><Desc>Consumidor Final</Desc><Cmp_Clase>B</Cmp_Clase></CondicionIvaReceptor><CondicionIvaReceptor><Id>1</Id><Desc>IVA Responsable Inscripto</Desc><Cmp_Clase>A</Cmp_Clase></CondicionIvaReceptor></ResultGet></FEParamGetCondicionIvaReceptorResult></FEParamGetCondicionIvaReceptorResponse>`),
    ]);
    const list = await c.getCondicionIvaReceptor();
    expect(list).toEqual([
      { Id: "5", Desc: "Consumidor Final", Cmp_Clase: "B" },
      { Id: "1", Desc: "IVA Responsable Inscripto", Cmp_Clase: "A" },
    ]);
    expect(calls[0]!.soapAction).toContain("FEParamGetCondicionIvaReceptor");
  });

  it("un catálogo vacío (602 Sin Resultados, respuesta REAL de homologación) es una lista vacía, no un error", async () => {
    const { c } = client([
      soap(`<FEParamGetPtosVentaResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FEParamGetPtosVentaResult><Errors><Err><Code>602</Code><Msg>Sin Resultados: - Metodo FEParamGetPtosVenta</Msg></Err></Errors></FEParamGetPtosVentaResult></FEParamGetPtosVentaResponse>`),
    ]);
    expect(await c.getPtosVenta()).toEqual([]);
  });

  it("errores de negocio en catálogos se lanzan", async () => {
    const { c } = client([
      soap(`<FEParamGetPtosVentaResponse xmlns="http://ar.gov.afip.dif.FEV1/"><FEParamGetPtosVentaResult><Errors><Err><Code>600</Code><Msg>No se corresponden token y firma.</Msg></Err></Errors></FEParamGetPtosVentaResult></FEParamGetPtosVentaResponse>`),
    ]);
    await expect(c.getPtosVenta()).rejects.toBeInstanceOf(ArcaBusinessError);
  });
});
