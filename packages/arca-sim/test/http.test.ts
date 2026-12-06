import { afterEach, describe, expect, it } from "vitest";
import { ArcaUncertainResultError, Wsfev1Client, login } from "@nahuellpalacio/arca";
import { ArcaSim } from "../src";
import { CUIT, certDe, solicitud } from "./helpers";

const cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cierres.splice(0).map((c) => c()));
});

async function conServidor() {
  const sim = new ArcaSim();
  const cert = certDe(CUIT);
  sim.registrarEmisor({ cuit: CUIT, condicion: "RI", ptosVenta: [1], certPem: cert.certPem });
  const srv = await sim.listen(0);
  cierres.push(srv.close);
  const transport = ArcaSim.transportHacia(srv.url);
  const ticket = await login({ env: "homologacion", ...cert, transport });
  const wsfe = new Wsfev1Client({ env: "homologacion", cuit: CUIT, getAuth: async () => ({ token: ticket.token, sign: ticket.sign }), transport, caeTimeoutMs: 3000 });
  return { sim, srv, wsfe };
}

describe("simulador por HTTP", () => {
  it("el flujo completo funciona sobre sockets reales", async () => {
    const { sim, wsfe } = await conServidor();
    expect(await wsfe.feDummy()).toMatchObject({ appServer: "OK" });
    expect(await wsfe.compUltimoAutorizado(1, 6)).toBe(0);
    const r = await wsfe.caeSolicitar(solicitud(6, 1));
    expect(r.resultado).toBe("A");
    expect((await wsfe.compConsultar(6, 1, 1))?.cae).toBe(r.cae);
    expect(sim.llamadas.map((l) => l.metodo)).toEqual(["loginCms", "FEDummy", "FECompUltimoAutorizado", "FECAESolicitar", "FECompConsultar"]);
  });

  it("una conexión cortada por el servidor es resultado incierto, y si ya procesó, ARCA lo tiene", async () => {
    const { sim, wsfe } = await conServidor();
    sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
    await expect(wsfe.caeSolicitar(solicitud(6, 1))).rejects.toBeInstanceOf(ArcaUncertainResultError);
    expect((await wsfe.compConsultar(6, 1, 1))?.cae).toMatch(/^\d{14}$/);
  });

  it("un HTTP 500 con HTML también es incierto", async () => {
    const { sim, wsfe } = await conServidor();
    sim.programar("FECAESolicitar", { tipo: "http-500" });
    await expect(wsfe.caeSolicitar(solicitud(6, 1))).rejects.toBeInstanceOf(ArcaUncertainResultError);
  });

  it("rutas desconocidas dan 404", async () => {
    const { srv } = await conServidor();
    expect((await fetch(`${srv.url}/nada`, { method: "POST", body: "x" })).status).toBe(404);
  });
});
