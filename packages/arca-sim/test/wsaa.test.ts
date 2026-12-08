import { describe, expect, it } from "vitest";
import { ArcaSoapFault, buildLoginCmsEnvelope, buildTra, ensureTicket, login, signTra, type Ticket, type TicketStore } from "@nahuellpalacio/arca";
import { ArcaSim, crearCertificadoPrueba } from "../src";
import { CUIT, HOY, certDe } from "./helpers";

function simConEmisor(cert = certDe(CUIT)) {
  const reloj = { ahora: new Date(HOY) };
  const sim = new ArcaSim({ ahora: () => reloj.ahora });
  sim.registrarEmisor({ cuit: CUIT, condicion: "RI", ptosVenta: [1], certPem: cert.certPem });
  const p = { env: "homologacion" as const, ...cert, transport: sim.transport };
  return { sim, reloj, p };
}

describe("WSAA simulado, usando el login() real", () => {
  it("verifica la firma CMS que genera signTra y entrega un ticket de 12 h", async () => {
    const { reloj, p } = simConEmisor();
    const t = await login({ ...p, now: reloj.ahora });
    expect(t.token.length).toBeGreaterThan(40);
    expect(t.sign.length).toBeGreaterThan(40);
    expect(Date.parse(t.expirationTime) - reloj.ahora.getTime()).toBe(12 * 3_600_000);
  });

  it("un segundo pedido con el ticket vigente falla con coe.alreadyAuthenticated, como ARCA", async () => {
    const { reloj, p } = simConEmisor();
    await login({ ...p, now: reloj.ahora });
    const err = await login({ ...p, now: reloj.ahora }).catch((e) => e);
    expect(err).toBeInstanceOf(ArcaSoapFault);
    expect((err as ArcaSoapFault).alreadyAuthenticated).toBe(true);
  });

  it("vencido el ticket, se puede pedir otro", async () => {
    const { reloj, p } = simConEmisor();
    const a = await login({ ...p, now: reloj.ahora });
    reloj.ahora = new Date(reloj.ahora.getTime() + 12 * 3_600_000 + 1000);
    const b = await login({ ...p, now: reloj.ahora });
    expect(b.token).not.toBe(a.token);
  });

  it("ensureTicket serializa la renovación y reutiliza el ticket vigente", async () => {
    const { sim, reloj, p } = simConEmisor();
    let guardado: Ticket | null = null;
    let cola: Promise<unknown> = Promise.resolve();
    const store: TicketStore = {
      get: async () => guardado,
      put: async (t) => void (guardado = t),
      // Un mutex de proceso: lo mínimo que hace falta para que 5 pedidos simultáneos no choquen.
      withLock: (fn) => {
        const r = cola.then(fn);
        cola = r.catch(() => undefined);
        return r;
      },
    };
    const tickets = await Promise.all(Array.from({ length: 5 }, () => ensureTicket(store, { ...p, now: reloj.ahora })));
    expect(new Set(tickets.map((t) => t.token)).size).toBe(1);
    expect(sim.llamadasA("loginCms")).toHaveLength(1);
  });

  it("rechaza un certificado que el simulador no conoce", async () => {
    const { reloj, p } = simConEmisor();
    const otro = crearCertificadoPrueba({ cuit: "20111111112" });
    const err = await login({ ...p, ...otro, now: reloj.ahora }).catch((e) => e);
    expect(err).toBeInstanceOf(ArcaSoapFault);
    expect((err as ArcaSoapFault).faultCode).toContain("cms.cert.untrusted");
  });

  it("rechaza un CMS adulterado: la firma ya no cierra", async () => {
    const { sim, reloj } = simConEmisor();
    const cert = certDe(CUIT);
    const tra = buildTra({ service: "wsfe", now: reloj.ahora });
    const cms = signTra(tra, cert);
    // Se cambia un byte del contenido firmado (el TRA viaja dentro del CMS).
    const bytes = Buffer.from(cms, "base64");
    const pos = bytes.indexOf(Buffer.from("wsfe"));
    expect(pos).toBeGreaterThan(0);
    bytes[pos] = "x".charCodeAt(0);
    const r = await sim.transport({
      url: "https://wsaahomo.afip.gov.ar/ws/services/LoginCms",
      body: buildLoginCmsEnvelope(bytes.toString("base64")),
      soapAction: '""',
      timeoutMs: 1000,
    });
    expect(r.text).toContain("cms.sign.invalid");
  });

  it("rechaza un TRA fuera de su ventana de validez", async () => {
    const { p, reloj } = simConEmisor();
    const err = await login({ ...p, now: new Date(reloj.ahora.getTime() - 3_600_000) }).catch((e) => e);
    expect(err).toBeInstanceOf(ArcaSoapFault);
    expect((err as ArcaSoapFault).faultCode).toContain("expired");
  });

  it("no atiende servicios que el certificado no tiene autorizados (por defecto: wsfe y los dos de padrón)", async () => {
    const { p, reloj } = simConEmisor();
    const err = await login({ ...p, service: "ws_sr_padron_a5", now: reloj.ahora }).catch((e) => e);
    expect((err as ArcaSoapFault).faultCode).toContain("notAuthorized");
  });

  it("un certificado vencido no entra", async () => {
    const vencido = crearCertificadoPrueba({ cuit: CUIT, dias: 1, desde: new Date(HOY.getTime() - 10 * 86_400_000) });
    const { sim, reloj } = simConEmisor(vencido);
    const err = await login({ env: "homologacion", ...vencido, transport: sim.transport, now: reloj.ahora }).catch((e) => e);
    expect((err as ArcaSoapFault).faultCode).toContain("cms.cert.expired");
  });
});
