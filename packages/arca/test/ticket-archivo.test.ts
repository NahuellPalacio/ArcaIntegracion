import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LoginNoPermitidoError,
  TicketIlegibleError,
  TicketNoGuardadoError,
  asegurarTicket,
  crearAlmacenArchivo,
} from "../src/ticket-archivo";
import { ArcaSoapFault } from "../src/errors";
import type { Ticket } from "../src/wsaa";
import { fakeTransport, makeTestCert, soap } from "./helpers";

const AHORA = new Date("2026-12-06T16:00:00Z"); // 13:00 hora argentina

const ticket = (exp: string, token = "TOKEN"): Ticket => ({ token, sign: "SIGN", generationTime: "2026-12-06T01:00:00.000-03:00", expirationTime: exp });
const VIGENTE = ticket("2026-12-07T00:53:00.000-03:00", "VIGENTE");

const loginOk = (exp = "2026-12-07T01:00:00.000-03:00") =>
  soap(
    `<loginCmsResponse xmlns="http://wsaa.view.sua.dvadac.desein.afip.gov"><loginCmsReturn>` +
      `&lt;?xml version="1.0" encoding="UTF-8" standalone="yes"?&gt;&lt;loginTicketResponse version="1.0"&gt;&lt;header&gt;` +
      `&lt;source&gt;CN=wsaahomo&lt;/source&gt;&lt;uniqueId&gt;1&lt;/uniqueId&gt;` +
      `&lt;generationTime&gt;2026-12-06T13:00:00.000-03:00&lt;/generationTime&gt;&lt;expirationTime&gt;${exp}&lt;/expirationTime&gt;&lt;/header&gt;` +
      `&lt;credentials&gt;&lt;token&gt;NUEVO&lt;/token&gt;&lt;sign&gt;SIGNNUEVO&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;` +
      `</loginCmsReturn></loginCmsResponse>`,
  );
const faultAlready = soap(
  `<soap:Fault><faultcode xmlns:ns1="http://wsaa.view.sua.dvadac.desein.afip.gov">ns1:coe.alreadyAuthenticated</faultcode>` +
    `<faultstring>El CEE ya posee un TA valido para el acceso al WSN solicitado</faultstring></soap:Fault>`,
);

let dir: string;
let archivo: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ticket-"));
  archivo = join(dir, "certs", "ticket-homologacion.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("almacén de ticket en archivo", () => {
  it("guarda con el formato de siempre, deja una copia .bak y ningún temporal", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    expect(JSON.parse(readFileSync(archivo, "utf8"))).toEqual(VIGENTE); // un archivo viejo (de otra PC) sigue sirviendo
    expect(JSON.parse(readFileSync(`${archivo}.bak`, "utf8"))).toEqual(VIGENTE);
    expect(readdirSync(join(dir, "certs")).sort()).toEqual(["ticket-homologacion.json", "ticket-homologacion.json.bak"]);
    expect(await almacen.get()).toEqual(VIGENTE);
  });

  it("un ticket nuevo reemplaza al anterior", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(ticket("2026-12-07T00:00:00.000-03:00", "VIEJO"));
    await almacen.put(VIGENTE);
    expect((await almacen.get())?.token).toBe("VIGENTE");
    expect(JSON.parse(readFileSync(`${archivo}.bak`, "utf8")).token).toBe("VIGENTE");
  });

  it("sin archivos devuelve null (es la única situación en la que 'no hay ticket')", async () => {
    expect(await crearAlmacenArchivo(archivo).get()).toBeNull();
  });

  it("si el principal está dañado, usa la copia", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    writeFileSync(archivo, '{"token":"cortado'); // corte a mitad de escritura
    expect(await almacen.get()).toEqual(VIGENTE);
  });

  it("si falta el principal pero está la copia, usa la copia", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    rmSync(archivo);
    expect(await almacen.get()).toEqual(VIGENTE);
  });

  it("principal y copia dañados: error, NUNCA null (null llevaría a pedir otro ticket)", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    writeFileSync(archivo, "basura");
    writeFileSync(`${archivo}.bak`, "basura");
    await expect(almacen.get()).rejects.toBeInstanceOf(TicketIlegibleError);
  });

  it("principal dañado y sin copia: error, no null", async () => {
    mkdirSync(join(dir, "certs"), { recursive: true });
    writeFileSync(archivo, "");
    await expect(crearAlmacenArchivo(archivo).get()).rejects.toBeInstanceOf(TicketIlegibleError);
  });

  it("un JSON sin token o con vencimiento inválido cuenta como dañado", async () => {
    mkdirSync(join(dir, "certs"), { recursive: true });
    for (const malo of [{ sign: "s", expirationTime: "2026-12-07T00:00:00-03:00" }, { token: "t", sign: "s", expirationTime: "mañana" }, []]) {
      writeFileSync(archivo, JSON.stringify(malo));
      await expect(crearAlmacenArchivo(archivo).get()).rejects.toBeInstanceOf(TicketIlegibleError);
    }
  });

  it("si no se puede guardar: falla fuerte y deja una copia de emergencia", async () => {
    writeFileSync(join(dir, "plano"), "soy un archivo"); // la carpeta de destino no se puede crear
    const emergencia = join(dir, "emergencia");
    mkdirSync(emergencia);
    const almacen = crearAlmacenArchivo(join(dir, "plano", "ticket.json"), { dirEmergencia: emergencia });
    const err = await almacen.put(VIGENTE).catch((e) => e);
    expect(err).toBeInstanceOf(TicketNoGuardadoError);
    expect((err as TicketNoGuardadoError).copiaEmergencia).not.toBeNull();
    const copia = (err as TicketNoGuardadoError).copiaEmergencia!;
    expect(JSON.parse(readFileSync(copia, "utf8"))).toEqual(VIGENTE);
    expect((err as Error).message).toContain(copia);
    expect((err as Error).message).not.toContain("SIGN"); // el mensaje no filtra el ticket
  });

  it("si ni la copia de emergencia se puede hacer, lo dice", async () => {
    writeFileSync(join(dir, "plano"), "soy un archivo");
    const almacen = crearAlmacenArchivo(join(dir, "plano", "ticket.json"), { dirEmergencia: join(dir, "no-existe") });
    const err = await almacen.put(VIGENTE).catch((e) => e);
    expect(err).toBeInstanceOf(TicketNoGuardadoError);
    expect((err as TicketNoGuardadoError).copiaEmergencia).toBeNull();
    expect((err as Error).message).toContain("se perdió");
  });

  it("si solo falla la copia .bak, el ticket queda guardado y no se corta (solo avisa)", async () => {
    mkdirSync(`${archivo}.bak`, { recursive: true }); // un directorio donde iría la copia
    const aviso = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await crearAlmacenArchivo(archivo).put(VIGENTE);
      expect(JSON.parse(readFileSync(archivo, "utf8"))).toEqual(VIGENTE);
      expect(aviso).toHaveBeenCalledOnce();
    } finally {
      aviso.mockRestore();
    }
  });
});

describe("asegurarTicket: un login real solo con permiso", () => {
  const { certPem, privateKeyPem } = makeTestCert();
  const params = (transport: ReturnType<typeof fakeTransport>["transport"]) => ({ env: "homologacion" as const, certPem, privateKeyPem, transport, now: AHORA });

  it("ticket vigente guardado: se reutiliza sin llamar a ARCA, aunque no haya permiso", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    const { transport, calls } = fakeTransport([]);
    const r = await asegurarTicket(almacen, params(transport), { permitirLogin: false, archivo, ahora: AHORA });
    expect(r).toEqual({ ticket: VIGENTE, reutilizado: true });
    expect(calls).toHaveLength(0);
  });

  it("sin ticket y sin permiso: se detiene ANTES de llamar a ARCA y no escribe nada", async () => {
    const { transport, calls } = fakeTransport([loginOk()]);
    const err = await asegurarTicket(crearAlmacenArchivo(archivo), params(transport), { permitirLogin: false, archivo, ahora: AHORA }).catch((e) => e);
    expect(err).toBeInstanceOf(LoginNoPermitidoError);
    expect((err as LoginNoPermitidoError).motivo).toBe("sin-ticket");
    expect(calls).toHaveLength(0);
    expect(existsSync(archivo)).toBe(false);
  });

  it("ticket vencido y sin permiso: igual se detiene, sin llamar a ARCA", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(ticket("2026-12-05T10:00:00.000-03:00"));
    const { transport, calls } = fakeTransport([loginOk()]);
    const err = await asegurarTicket(almacen, params(transport), { permitirLogin: false, archivo, ahora: AHORA }).catch((e) => e);
    expect(err).toBeInstanceOf(LoginNoPermitidoError);
    expect((err as LoginNoPermitidoError).motivo).toBe("vencido");
    expect(calls).toHaveLength(0);
  });

  it("sin ticket y CON permiso: un solo login, y el ticket queda guardado (principal y copia)", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    const { transport, calls } = fakeTransport([loginOk()]);
    const r = await asegurarTicket(almacen, params(transport), { permitirLogin: true, archivo, ahora: AHORA });
    expect(r.reutilizado).toBe(false);
    expect(r.ticket.token).toBe("NUEVO");
    expect(calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(archivo, "utf8")).token).toBe("NUEVO");
    expect(JSON.parse(readFileSync(`${archivo}.bak`, "utf8")).token).toBe("NUEVO");
  });

  it("el permiso autoriza, no obliga: con un ticket vigente no hace login", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(VIGENTE);
    const { transport, calls } = fakeTransport([loginOk()]);
    const r = await asegurarTicket(almacen, params(transport), { permitirLogin: true, archivo, ahora: AHORA });
    expect(r.reutilizado).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("sin margen: un ticket que vence en 5 minutos sigue siendo vigente (con 10 min de margen se intentaría un login que ARCA rechaza)", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    await almacen.put(ticket("2026-12-06T13:05:00.000-03:00", "POR-VENCER")); // faltan 5 min para AHORA = 13:00
    const { transport, calls } = fakeTransport([]);
    const r = await asegurarTicket(almacen, params(transport), { permitirLogin: false, archivo, ahora: AHORA });
    expect(r.ticket.token).toBe("POR-VENCER");
    expect(calls).toHaveLength(0);
  });

  it("con permiso pero ARCA ya tiene un ticket (alreadyAuthenticated): falla y no pisa nada", async () => {
    const almacen = crearAlmacenArchivo(archivo);
    const { transport } = fakeTransport([faultAlready]);
    const err = await asegurarTicket(almacen, params(transport), { permitirLogin: true, archivo, ahora: AHORA }).catch((e) => e);
    expect(err).toBeInstanceOf(ArcaSoapFault);
    expect((err as ArcaSoapFault).alreadyAuthenticated).toBe(true);
    expect(existsSync(archivo)).toBe(false);
  });

  it("si ARCA entrega el ticket y no se puede guardar: TicketNoGuardadoError con copia de emergencia", async () => {
    writeFileSync(join(dir, "plano"), "x");
    const emergencia = join(dir, "emergencia");
    mkdirSync(emergencia);
    const malo = join(dir, "plano", "ticket.json");
    const { transport } = fakeTransport([loginOk()]);
    const err = await asegurarTicket(crearAlmacenArchivo(malo, { dirEmergencia: emergencia }), params(transport), { permitirLogin: true, archivo: malo, ahora: AHORA }).catch((e) => e);
    expect(err).toBeInstanceOf(TicketNoGuardadoError);
    expect(JSON.parse(readFileSync((err as TicketNoGuardadoError).copiaEmergencia!, "utf8")).token).toBe("NUEVO");
  });
});
