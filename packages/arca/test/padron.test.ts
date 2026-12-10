import { describe, expect, it } from "vitest";
import { ArcaSoapFault, ArcaTransportError } from "../src/errors";
import { ArcaPadronError, ConstanciaInscripcionClient, PadronA13Client, condicionIvaSugerida, textoDomicilio } from "../src/padron";
import { fakeTransport, soap } from "./helpers";

// Respuestas con la forma de los ejemplos de los manuales (A13 v1.4 §3.2.3, constancia V.4.1 §3.2.3), con datos inventados.
const a13 = (persona: string) =>
  soap(
    `<ns2:getPersonaResponse xmlns:ns2="http://a13.soap.ws.server.puc.sr/"><personaReturn>` +
      `<metadata><fechaHora>2026-12-08T10:00:00.000-03:00</fechaHora><servidor>host</servidor></metadata>` +
      `<persona>${persona}</persona></personaReturn></ns2:getPersonaResponse>`,
  );

const personaJuridica =
  `<domicilio><calle>AV SIEMPRE VIVA</calle><codigoPostal>1414</codigoPostal><descripcionProvincia>CIUDAD AUTONOMA BUENOS AIRES</descripcionProvincia>` +
  `<direccion>AV SIEMPRE VIVA 742 Piso:3</direccion><estadoDomicilio>CONFIRMADO</estadoDomicilio><idProvincia>0</idProvincia>` +
  `<localidad>CIUDAD AUTONOMA BUENOS AIRES</localidad><numero>742</numero><tipoDomicilio>FISCAL</tipoDomicilio></domicilio>` +
  `<domicilio><codigoPostal>1900</codigoPostal><descripcionProvincia>BUENOS AIRES</descripcionProvincia><direccion>CALLE 7 1234</direccion>` +
  `<estadoDomicilio>DECLARADO</estadoDomicilio><idProvincia>1</idProvincia><localidad>LA PLATA</localidad><tipoDomicilio>LEGAL/REAL</tipoDomicilio></domicilio>` +
  `<estadoClave>ACTIVO</estadoClave><formaJuridica>ASOCIACION CIVIL</formaJuridica><idPersona>30000000007</idPersona>` +
  `<razonSocial>OBRA SOCIAL DE PRUEBA</razonSocial><tipoClave>CUIT</tipoClave><tipoPersona>JURIDICA</tipoPersona>`;

const cliente = (respuestas: Array<string | Error>, getAuth = async () => ({ token: "T&", sign: "S" })) => {
  const f = fakeTransport(respuestas);
  const o = { env: "homologacion" as const, cuitRepresentada: "20111111112", getAuth, transport: f.transport };
  return { a13: new PadronA13Client(o), constancia: new ConstanciaInscripcionClient(o), ...f };
};

describe("Padrón A13", () => {
  it("arma el pedido como el manual: token, sign, cuitRepresentada e idPersona sin namespace", async () => {
    const { a13: c, calls } = cliente([a13(personaJuridica)]);
    await c.getPersona("30000000007");
    expect(calls[0]!.url).toBe("https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA13");
    expect(calls[0]!.body).toContain('xmlns:p="http://a13.soap.ws.server.puc.sr/"');
    expect(calls[0]!.body).toContain("<p:getPersona><token>T&amp;</token><sign>S</sign><cuitRepresentada>20111111112</cuitRepresentada><idPersona>30000000007</idPersona></p:getPersona>");
  });

  it("devuelve razón social y todos los domicilios", async () => {
    const { a13: c } = cliente([a13(personaJuridica)]);
    const p = await c.getPersona("30000000007");
    expect(p).toMatchObject({ cuit: "30000000007", nombre: "OBRA SOCIAL DE PRUEBA", tipoPersona: "JURIDICA", estadoClave: "ACTIVO", formaJuridica: "ASOCIACION CIVIL" });
    expect(p.domicilios).toHaveLength(2);
    expect(p.domicilios[0]).toMatchObject({ tipo: "FISCAL", direccion: "AV SIEMPRE VIVA 742 Piso:3", codigoPostal: "1414", idProvincia: 0, estado: "CONFIRMADO" });
    expect(p.domicilios.map(textoDomicilio)).toEqual([
      "AV SIEMPRE VIVA 742 Piso:3, CP 1414, CIUDAD AUTONOMA BUENOS AIRES",
      "CALLE 7 1234, LA PLATA (CP 1900), BUENOS AIRES",
    ]);
  });

  it("una persona física se nombra APELLIDO NOMBRE; un domicilio con un solo elemento también es lista", async () => {
    const { a13: c } = cliente([
      a13(
        `<apellido>PEREZ</apellido><nombre>ANA MARIA</nombre><domicilio><codPostal>5881</codPostal><descripcionProvincia>SAN LUIS</descripcionProvincia>` +
          `<direccion>AV LOS PINOS 10</direccion><localidad>MERLO</localidad><tipoDomicilio>FISCAL</tipoDomicilio><tipoDatoAdicional>BARRIO</tipoDatoAdicional>` +
          `<datoAdicional>EL CENTRO</datoAdicional></domicilio><estadoClave>ACTIVO</estadoClave><idPersona>27000000006</idPersona><tipoPersona>FISICA</tipoPersona>`,
      ),
    ]);
    const p = await c.getPersona("27000000006");
    expect(p.nombre).toBe("PEREZ ANA MARIA");
    expect(p.domicilios.map(textoDomicilio)).toEqual(["AV LOS PINOS 10 (BARRIO EL CENTRO), MERLO (CP 5881), SAN LUIS"]);
  });

  it("traduce los errores documentados a ArcaPadronError", async () => {
    const fault = (msg: string) => soap(`<soap:Fault><faultcode>soap:Server</faultcode><faultstring>${msg}</faultstring></soap:Fault>`);
    const casos: Array<[string, string]> = [
      ["La Clave (CUIT/CUIL) consultada es inexistente", "inexistente"],
      ["La clave (CUIT/CUIL) consultada se encuentra INACTIVA", "inactiva"],
      ["No autorizado, par token/sign invalido.", "no-autorizado"],
      ["Este token no le permite actuar en representacion de la CUIT 20111111112", "no-autorizado"],
      ["El Id de la persona no es valido", "invalida"],
    ];
    for (const [msg, motivo] of casos) {
      const { a13: c } = cliente([fault(msg)]);
      const err = await c.getPersona("30000000007").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ArcaPadronError);
      expect((err as ArcaPadronError).motivo).toBe(motivo);
    }
  });

  it("si WSAA no autoriza el servicio, es no-autorizado; otros fallos pasan sin traducir", async () => {
    const sinServicio = cliente([], async () => {
      throw new ArcaSoapFault("ns1:coe.notAuthorized", "Computador no autorizado a acceder al servicio ws_sr_padron_a13");
    });
    await expect(sinServicio.a13.getPersona("30000000007")).rejects.toMatchObject({ name: "ArcaPadronError", motivo: "no-autorizado" });
    const caido = cliente([new ArcaTransportError("timeout")]);
    await expect(caido.a13.getPersona("30000000007")).rejects.toBeInstanceOf(ArcaTransportError);
    await expect(caido.a13.getPersona("123")).rejects.toThrow(/11 dígitos/);
  });

  it("dummy no manda credenciales", async () => {
    const { a13: c, calls } = cliente([
      soap(`<ns2:dummyResponse xmlns:ns2="http://a13.soap.ws.server.puc.sr/"><return><appserver>OK</appserver><authserver>OK</authserver><dbserver>OK</dbserver></return></ns2:dummyResponse>`),
    ]);
    expect(await c.dummy()).toEqual({ appserver: "OK", authserver: "OK", dbserver: "OK" });
    expect(calls[0]!.body).not.toContain("<token>");
  });
});

const constancia = (inner: string) =>
  soap(`<ns2:getPersona_v2Response xmlns:ns2="http://a5.soap.ws.server.puc.sr/"><personaReturn>${inner}</personaReturn></ns2:getPersona_v2Response>`);

describe("Constancia de inscripción", () => {
  it("lee impuestos, monotributo y domicilio fiscal", async () => {
    const { constancia: c, calls } = cliente([
      constancia(
        `<datosGenerales><apellido>PEREZ</apellido><domicilioFiscal><codPostal>7007</codPostal><descripcionProvincia>BUENOS AIRES</descripcionProvincia>` +
          `<direccion>SAN MARTIN 9</direccion><idProvincia>1</idProvincia><localidad>TANDIL</localidad><tipoDomicilio>FISCAL</tipoDomicilio></domicilioFiscal>` +
          `<estadoClave>ACTIVO</estadoClave><idPersona>27000000006</idPersona><nombre>ANA</nombre><tipoClave>CUIT</tipoClave><tipoPersona>FISICA</tipoPersona></datosGenerales>` +
          `<datosMonotributo><categoriaMonotributo><descripcionCategoria>B LOCACIONES DE SERVICIO</descripcionCategoria><idCategoria>36</idCategoria><idImpuesto>20</idImpuesto></categoriaMonotributo>` +
          `<impuesto><descripcionImpuesto>MONOTRIBUTO</descripcionImpuesto><estadoImpuesto>AC</estadoImpuesto><idImpuesto>20</idImpuesto><periodo>201803</periodo></impuesto></datosMonotributo>` +
          `<metadata><fechaHora>2026-12-08T10:00:00.000-03:00</fechaHora><servidor>host</servidor></metadata>`,
      ),
    ]);
    const r = await c.getPersona("27000000006");
    expect(calls[0]!.url).toBe("https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5");
    expect(calls[0]!.body).toContain("<p:getPersona_v2><token>");
    expect(r).toMatchObject({ cuit: "27000000006", nombre: "PEREZ ANA", estadoClave: "ACTIVO", categoriaMonotributo: "B LOCACIONES DE SERVICIO", errores: [] });
    expect(r.impuestosMonotributo).toEqual([{ id: 20, descripcion: "MONOTRIBUTO", estado: "AC", periodo: "201803" }]);
    expect(textoDomicilio(r.domicilioFiscal!)).toBe("SAN MARTIN 9, TANDIL (CP 7007), BUENOS AIRES");
    expect(condicionIvaSugerida(r)).toBe(6);
  });

  it("persona inexistente viene en errorConstancia, sin datos generales", async () => {
    const { constancia: c } = cliente([constancia(`<errorConstancia><error>No existe persona con ese Id</error><idPersona>12345678901</idPersona></errorConstancia>`)]);
    await expect(c.getPersona("12345678901")).rejects.toMatchObject({ name: "ArcaPadronError", motivo: "inexistente" });
  });

  it("junta los errores de una constancia incompleta sin perder los datos", async () => {
    const { constancia: c } = cliente([
      constancia(
        `<datosGenerales><idPersona>30000000007</idPersona><razonSocial>EMPRESA SA</razonSocial></datosGenerales>` +
          `<errorRegimenGeneral><error>Actividad económica principal inexistente</error><mensaje>No cumple con las condiciones para enviar datos del regimen general</mensaje></errorRegimenGeneral>`,
      ),
    ]);
    const r = await c.getPersona("30000000007");
    expect(r.nombre).toBe("EMPRESA SA");
    expect(r.errores).toEqual(["Actividad económica principal inexistente"]);
    expect(condicionIvaSugerida(r)).toBeUndefined();
  });
});

describe("condición frente al IVA sugerida", () => {
  const imp = (id: number, descripcion?: string, estado = "AC") => ({ id, descripcion, estado });
  it("monotributo, exento, no alcanzado, responsable inscripto o nada", () => {
    expect(condicionIvaSugerida({ impuestos: [], impuestosMonotributo: [imp(20, "MONOTRIBUTO")] })).toBe(6);
    expect(condicionIvaSugerida({ impuestos: [imp(32, "IVA EXENTO"), imp(11)], impuestosMonotributo: [] })).toBe(4);
    expect(condicionIvaSugerida({ impuestos: [imp(99, "IVA EXENTO")], impuestosMonotributo: [] })).toBe(4);
    expect(condicionIvaSugerida({ impuestos: [imp(34, "IVA NO ALCANZADO")], impuestosMonotributo: [] })).toBe(15);
    expect(condicionIvaSugerida({ impuestos: [imp(30, "IVA"), imp(11)], impuestosMonotributo: [] })).toBe(1);
    expect(condicionIvaSugerida({ impuestos: [imp(11, "GANANCIAS")], impuestosMonotributo: [] })).toBeUndefined();
  });
  it("ignora impuestos que no están activos", () => {
    expect(condicionIvaSugerida({ impuestos: [imp(30, "IVA", "BD")], impuestosMonotributo: [] })).toBeUndefined();
  });
});
