import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import forge from "node-forge";
import { describe, expect, it } from "vitest";
import { ArcaSoapFault } from "../src/errors";
import {
  buildTra,
  ensureTicket,
  isTicketValid,
  login,
  parseLoginResponse,
  signTra,
  type Ticket,
  type TicketStore,
} from "../src/wsaa";
import { fakeTransport, makeTestCert, soap } from "./helpers";

// Fixtures reconstruidas a partir de la documentación de WSAA: contrastarlas con una respuesta real de homologación.
const loginOk = (exp = "2026-12-02T10:05:00.000-03:00") =>
  soap(
    `<loginCmsResponse xmlns="http://wsaa.view.sua.dvadac.desein.afip.gov"><loginCmsReturn>` +
      `&lt;?xml version="1.0" encoding="UTF-8" standalone="yes"?&gt;&lt;loginTicketResponse version="1.0"&gt;&lt;header&gt;` +
      `&lt;source&gt;CN=wsaahomo, O=AFIP, C=AR&lt;/source&gt;&lt;uniqueId&gt;1&lt;/uniqueId&gt;` +
      `&lt;generationTime&gt;2026-12-01T10:05:00.000-03:00&lt;/generationTime&gt;&lt;expirationTime&gt;${exp}&lt;/expirationTime&gt;&lt;/header&gt;` +
      `&lt;credentials&gt;&lt;token&gt;TOKEN123&lt;/token&gt;&lt;sign&gt;SIGN456&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;` +
      `</loginCmsReturn></loginCmsResponse>`,
  );

const faultAlready = soap(
  `<soap:Fault><faultcode xmlns:ns1="http://wsaa.view.sua.dvadac.desein.afip.gov">ns1:coe.alreadyAuthenticated</faultcode>` +
    `<faultstring>El CEE ya posee un TA valido para el acceso al WSN solicitado</faultstring></soap:Fault>`,
);

describe("TRA", () => {
  it("usa el servicio y ventana de tiempo esperados, con offset argentino", () => {
    const tra = buildTra({ service: "wsfe", now: new Date("2026-12-01T13:00:00Z") });
    expect(tra).toContain("<service>wsfe</service>");
    expect(tra).toContain("<generationTime>2026-12-01T09:50:00.000-03:00</generationTime>");
    expect(tra).toContain("<expirationTime>2026-12-01T10:10:00.000-03:00</expirationTime>");
    expect(tra).toContain(`<uniqueId>${Math.floor(Date.parse("2026-12-01T13:00:00Z") / 1000)}</uniqueId>`);
  });
});

describe("firma CMS", () => {
  const { certPem, privateKeyPem } = makeTestCert();
  const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

  it("es un SignedData con SHA-256 que incluye el TRA y el certificado", () => {
    const tra = buildTra({ service: "wsfe" });
    const der = forge.util.decode64(signTra(tra, { certPem, privateKeyPem }));
    const asn1 = forge.asn1.fromDer(der);
    expect(forge.asn1.derToOid((asn1.value as forge.asn1.Asn1[])[0]!.value as string)).toBe(forge.pki.oids["signedData"]);
    expect(der).toContain(tra); // contenido incluido (no detached)
    expect(der).toContain(forge.asn1.oidToDer(forge.pki.oids["sha256"]!).getBytes());
  });

  it.skipIf(!hasOpenssl)("OpenSSL verifica la firma y recupera el TRA", () => {
    const dir = mkdtempSync(join(tmpdir(), "cms-"));
    try {
      const tra = buildTra({ service: "wsfe" });
      writeFileSync(join(dir, "req.cms"), Buffer.from(signTra(tra, { certPem, privateKeyPem }), "base64"));
      writeFileSync(join(dir, "cert.pem"), certPem);
      const r = spawnSync("openssl", [
        "cms", "-verify", "-inform", "DER", "-in", join(dir, "req.cms"),
        "-noverify", "-certfile", join(dir, "cert.pem"),
      ]);
      expect(r.status, r.stderr.toString()).toBe(0);
      expect(r.stdout.toString()).toBe(tra);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("login", () => {
  const { certPem, privateKeyPem } = makeTestCert();
  it("interpreta el ticket y llama a la URL de homologación", async () => {
    const { transport, calls } = fakeTransport([loginOk()]);
    const t = await login({ env: "homologacion", certPem, privateKeyPem, transport });
    expect(t).toMatchObject({ token: "TOKEN123", sign: "SIGN456" });
    expect(calls[0]!.url).toBe("https://wsaahomo.afip.gov.ar/ws/services/LoginCms");
    expect(calls[0]!.body).toContain("<wsaa:loginCms><wsaa:in0>");
  });
  it("expone coe.alreadyAuthenticated como Fault tipado", () => {
    try {
      parseLoginResponse(faultAlready);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ArcaSoapFault);
      expect((e as ArcaSoapFault).alreadyAuthenticated).toBe(true);
    }
  });
});

describe("ensureTicket", () => {
  const { certPem, privateKeyPem } = makeTestCert();
  function memStore(initial: Ticket | null = null): TicketStore & { puts: number } {
    let ticket = initial;
    let chain: Promise<unknown> = Promise.resolve();
    const s = {
      puts: 0,
      get: async () => ticket,
      put: async (t: Ticket) => {
        ticket = t;
        s.puts++;
      },
      withLock: <T,>(fn: () => Promise<T>) => {
        const run = chain.then(fn, fn);
        chain = run.catch(() => undefined);
        return run;
      },
    };
    return s;
  }

  it("dos pedidos simultáneos hacen un solo login", async () => {
    const store = memStore();
    const { transport, calls } = fakeTransport([loginOk("2027-01-01T10:00:00.000-03:00")]);
    const params = { env: "homologacion" as const, certPem, privateKeyPem, transport, now: new Date("2026-12-01T13:00:00Z") };
    const [a, b] = await Promise.all([ensureTicket(store, params), ensureTicket(store, params)]);
    expect(a.token).toBe("TOKEN123");
    expect(b.token).toBe("TOKEN123");
    expect(calls).toHaveLength(1);
    expect(store.puts).toBe(1);
  });

  it("un ticket es vigente hasta que vence: ARCA no entrega otro antes", () => {
    const t: Ticket = { token: "t", sign: "s", generationTime: "", expirationTime: "2026-12-01T10:00:00.000-03:00" };
    expect(isTicketValid(t, new Date("2026-12-01T12:00:00Z"))).toBe(true); // 09:00 AR, faltan 60 min
    expect(isTicketValid(t, new Date("2026-12-01T12:55:00Z"))).toBe(true); // faltan 5 min: sigue siendo el ticket que hay que usar
    expect(isTicketValid(t, new Date("2026-12-01T13:00:00Z"))).toBe(false); // venció exactamente ahora
    expect(isTicketValid(t, new Date("2026-12-01T12:55:00Z"), 600)).toBe(false); // un margen explícito sigue funcionando
  });

  it("a minutos de vencer, usa el ticket guardado sin llamar a ARCA (que rechazaría un login con uno vigente)", async () => {
    const t: Ticket = { token: "T", sign: "S", generationTime: "", expirationTime: "2026-12-01T10:00:00.000-03:00" };
    const store = memStore(t);
    const { transport, calls } = fakeTransport([faultAlready]);
    const r = await ensureTicket(store, { env: "homologacion", certPem, privateKeyPem, transport, now: new Date("2026-12-01T12:55:00Z") });
    expect(r).toBe(t);
    expect(calls).toHaveLength(0);
    expect(store.puts).toBe(0);
  });
});
