import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginNoPermitidoError } from "@app/arca";
import { ArcaSim, crearCertificadoPrueba } from "@app/arca-sim";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CASOS_RECHAZO, cuitDelCertificado, cuitDeSubject, datosEmisorFicticios, ejecutarEmision, redactar, type OpcionesEmision } from "../src/homologacion";

const CUIT = "30000000007";
let dir: string;
let sim: ArcaSim;
let base: OpcionesEmision;
const cert = crearCertificadoPrueba({ cuit: CUIT });

const archivos = (d: string) => (existsSync(d) ? readdirSync(d) : []);
const leerTodo = (d: string) => archivos(d).map((f) => readFileSync(join(d, f), "utf8")).join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hom-"));
  sim = new ArcaSim();
  sim.registrarEmisor({ cuit: CUIT, condicion: "RI", ptosVenta: [1], certPem: cert.certPem });
  base = {
    emisor: { cuit: CUIT, razonSocial: "Emisor de prueba", domicilio: "Calle 1, CABA", condicionIva: "IVA Responsable Inscripto", ingresosBrutos: "901-1", inicioActividades: "2020-01-01" },
    certPem: cert.certPem,
    privateKeyPem: cert.privateKeyPem,
    archivoTicket: join(dir, "certs", "ticket.json"),
    puntoVenta: 1,
    tipoComprobante: 6,
    permitirLogin: false,
    permitirEmision: false,
    dirSalida: join(dir, "salida"),
    dirCapturas: join(dir, "capturas"),
    transport: sim.transport,
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("plan (por defecto): no llama a ARCA", () => {
  it("valida el comprobante, muestra lo que enviaría y no toca ARCA ni escribe nada", async () => {
    let avisado = false;
    const inf = await ejecutarEmision({ ...base, avisar: () => (avisado = true) });
    expect(avisado).toBe(true);
    expect(inf.modo).toBe("plan");
    expect(inf.plan.solicitud).toMatchObject({ cbteTipo: 6, ptoVta: 1, docTipo: 99, docNro: "0", condicionIvaReceptorId: 5, impTotal: "1210.00", impNeto: "1000.00", impIVA: "210.00" });
    expect(inf.plan.ticket.estado).toBe("ausente");
    expect(sim.llamadas).toHaveLength(0); // ni siquiera FEDummy
    expect(existsSync(base.archivoTicket)).toBe(false);
    expect(archivos(base.dirCapturas)).toEqual([]);
    expect(archivos(base.dirSalida)).toEqual([]);
    expect(sim.todosLosAutorizados()).toHaveLength(0);
  });

  it("un comprobante imposible de autorizar falla acá, antes de cualquier emisión", async () => {
    // una nota de crédito sin decir qué corrige
    await expect(ejecutarEmision({ ...base, tipoComprobante: 8 })).rejects.toThrow(/ARCA_ASOCIADO_NRO/);
    await expect(ejecutarEmision({ ...base, tipoComprobante: 9999 })).rejects.toThrow(/no está entre los que se pueden emitir/);
    expect(sim.llamadas).toHaveLength(0);
  });
});

describe("emitir exige permiso", () => {
  it("con permiso de emisión pero sin ticket y sin permiso de login: se detiene ANTES de ARCA", async () => {
    const err = await ejecutarEmision({ ...base, permitirEmision: true }).catch((e) => e);
    expect(err).toBeInstanceOf(LoginNoPermitidoError);
    expect(sim.llamadas).toHaveLength(0);
    expect(sim.todosLosAutorizados()).toHaveLength(0);
    expect(existsSync(base.archivoTicket)).toBe(false);
  });

  it("con los dos permisos: un solo comprobante, el ticket queda guardado y ARCA lo tiene", async () => {
    const inf = await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(inf.resultado!.cae).toMatch(/^\d{14}$/);
    expect(sim.todosLosAutorizados()).toHaveLength(1);
    expect(sim.llamadasA("FECAESolicitar")).toHaveLength(1); // un pedido, sin reintentos
    expect(sim.llamadasA("loginCms")).toHaveLength(1);
    expect(existsSync(base.archivoTicket)).toBe(true);
    expect(existsSync(`${base.archivoTicket}.bak`)).toBe(true);
    // lo consultó de vuelta y coincide
    expect(inf.consulta).not.toBeNull();
    expect(inf.coincide).toBe(true);
    // PDF y resultado en archivos
    expect(readFileSync(inf.archivos.pdf!).subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(inf.archivos.pdf).toContain("tipo6-pv1-00000001.pdf");
    const guardado = JSON.parse(readFileSync(inf.archivos.resultado!, "utf8"));
    expect(guardado).toMatchObject({ ambiente: "homologacion", coincide: true, resultado: { estado: "AUTORIZADO", numero: 1 } });
    expect(guardado.plan.solicitud.cbteNro).toBe(1); // el número real, no el marcador
    expect(guardado.consulta.raw).toBeUndefined();
  });

  it("con un ticket vigente guardado emite sin login, y numera a continuación", async () => {
    await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    const logins = sim.llamadasA("loginCms").length;
    const inf = await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: false });
    expect(inf.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 2 });
    expect(sim.llamadasA("loginCms")).toHaveLength(logins); // no volvió a pedir ticket
    expect(sim.todosLosAutorizados().map((a) => a.nro)).toEqual([1, 2]);
  });

  it("permiso de emisión sin permiso de login pero con ticket: el plan lo muestra como vigente", async () => {
    await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    const inf = await ejecutarEmision(base);
    expect(inf.plan.ticket.estado).toBe("vigente");
  });
});

describe("rechazos y capturas", () => {
  it("un rechazo de ARCA queda registrado con sus observaciones, sin PDF", async () => {
    // Factura C desde un emisor Responsable Inscripto: ARCA (en el modelo del simulador) la rechaza
    const inf = await ejecutarEmision({ ...base, tipoComprobante: 11, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado!.estado).toBe("RECHAZADO");
    expect((inf.resultado!.observaciones?.length ?? 0) + (inf.resultado!.errores?.length ?? 0)).toBeGreaterThan(0);
    expect(inf.archivos.pdf).toBeUndefined();
    expect(sim.todosLosAutorizados()).toHaveLength(0);
    const guardado = JSON.parse(readFileSync(inf.archivos.resultado!, "utf8"));
    expect(guardado.resultado.estado).toBe("RECHAZADO");
    expect(inf.archivos.resultado).toContain("RECHAZADO");
  });

  it("las capturas guardan lo intercambiado con ARCA sin Token, Sign ni CUIT", async () => {
    const inf = await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    const ticket = JSON.parse(readFileSync(base.archivoTicket, "utf8")) as { token: string; sign: string };
    const todo = leerTodo(base.dirCapturas);
    expect(archivos(base.dirCapturas).some((f) => f.includes("FECAESolicitar"))).toBe(true);
    expect(archivos(base.dirCapturas).some((f) => f.includes("FECompUltimoAutorizado"))).toBe(true);
    expect(archivos(base.dirCapturas).some((f) => f.includes("FECompConsultar"))).toBe(true);
    expect(todo).toContain("[REDACTADO]");
    expect(todo).not.toContain(ticket.token);
    expect(todo).not.toContain(ticket.sign);
    expect(todo).not.toContain(CUIT);
    // y la respuesta de ARCA sí está (para ver su formato real)
    expect(todo).toContain(inf.resultado!.cae!);
    expect(JSON.parse(readFileSync(join(base.dirCapturas, archivos(base.dirCapturas).find((f) => f.includes("FECAESolicitar"))!), "utf8")).estado).toBe("respondido");
  });

  it("el pedido queda en la captura aunque la respuesta nunca llegue", async () => {
    sim.programar("FECAESolicitar", { tipo: "timeout" });
    const inf = await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado!.estado).not.toBe("AUTORIZADO");
    const f = archivos(base.dirCapturas).find((x) => x.includes("FECAESolicitar"))!;
    const c = JSON.parse(readFileSync(join(base.dirCapturas, f), "utf8"));
    expect(c.estado).toBe("error");
    expect(c.pedido).toContain("FECAESolicitar");
    expect(c.pedido).not.toContain(CUIT);
  });
});

describe("garantías durante el envío", () => {
  it("mientras ARCA no responde, el pedido YA está guardado (si el proceso muere, queda constancia)", async () => {
    let soltar!: () => void;
    const colgado = new Promise<never>((_, rechazar) => (soltar = () => rechazar(new Error("corte"))));
    const original = sim.transport;
    const transport: typeof original = (req) => (req.soapAction.includes("FECAESolicitar") ? colgado : original(req));
    const corrida = ejecutarEmision({ ...base, transport, permitirEmision: true, permitirLogin: true });
    const buscar = () => archivos(base.dirCapturas).find((f) => f.includes("FECAESolicitar"));
    for (let i = 0; i < 200 && !buscar(); i++) await new Promise((r) => setTimeout(r, 25));
    const f = buscar();
    expect(f).toBeDefined();
    expect(JSON.parse(readFileSync(join(base.dirCapturas, f!), "utf8"))).toMatchObject({ estado: "enviando" });
    soltar();
    await corrida;
  });

  it("si ARCA tiene registrado un CAE distinto al emitido, no dice que coincide", async () => {
    const original = sim.transport;
    const transport: typeof original = async (req) => {
      const res = await original(req);
      return req.soapAction.includes("FECompConsultar") ? { ...res, text: res.text.replace(/(CodAutorizacion>\d{13})\d/, "$19") } : res;
    };
    const inf = await ejecutarEmision({ ...base, transport, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado!.estado).toBe("AUTORIZADO");
    expect(inf.consulta?.cae).not.toBe(inf.resultado!.cae);
    expect(inf.coincide).toBe(false);
  });
});

describe("más garantías", () => {
  it("si ARCA tiene registrado otro importe total, no dice que coincide", async () => {
    const original = sim.transport;
    const transport: typeof original = async (req) => {
      const res = await original(req);
      return req.soapAction.includes("FECompConsultar") ? { ...res, text: res.text.replace(/(<ImpTotal>)[^<]*/, (_m, p: string) => `${p}9999.00`) } : res;
    };
    const inf = await ejecutarEmision({ ...base, transport, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado!.estado).toBe("AUTORIZADO");
    expect(inf.consulta?.impTotal).toBeDefined();
    expect(inf.coincide).toBe(false);
  });

  it("si el ticket vence a mitad de la corrida, no se pide otro por detrás ni se envía nada", async () => {
    let reloj = Date.now();
    const original = sim.transport;
    const transport: typeof original = async (req) => {
      const res = await original(req);
      if (req.soapAction.includes("FECompUltimoAutorizado")) reloj += 13 * 3_600_000; // pasan 13 h justo después de pedir el último número
      return res;
    };
    const inf = await ejecutarEmision({ ...base, transport, ahora: () => new Date(reloj), permitirEmision: true, permitirLogin: true });
    expect(sim.llamadasA("loginCms")).toHaveLength(1); // el del principio; ninguno a escondidas
    expect(sim.llamadasA("FECAESolicitar")).toHaveLength(0);
    expect(inf.resultado!.estado).not.toBe("AUTORIZADO");
    expect(sim.todosLosAutorizados()).toHaveLength(0);
  });
});

describe("recuperar un comprobante que ARCA ya autorizó (solo lectura)", () => {
  const emitirUno = () => ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
  const recuperar = (o: Partial<OpcionesEmision> = {}) => ejecutarEmision({ ...base, dirSalida: join(dir, "recuperado"), recuperarNro: 1, ...o });

  it("consulta el número, verifica que coincide y genera el PDF, sin emitir ni pedir ticket", async () => {
    await emitirUno();
    const pedidos = sim.llamadasA("FECAESolicitar").length;
    const logins = sim.llamadasA("loginCms").length;
    const inf = await recuperar();
    expect(inf.modo).toBe("recuperacion");
    expect(inf.coincide).toBe(true);
    expect(readFileSync(inf.archivos.pdf!).subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(inf.archivos.pdf).toContain("tipo6-pv1-00000001.pdf");
    expect(sim.llamadasA("FECAESolicitar")).toHaveLength(pedidos); // no emitió
    expect(sim.llamadasA("loginCms")).toHaveLength(logins); // no pidió ticket
    expect(sim.todosLosAutorizados()).toHaveLength(1);
    expect(JSON.parse(readFileSync(inf.archivos.resultado!, "utf8"))).toMatchObject({ coincide: true, problemas: [] });
  });

  it("aunque se autorice emitir, recuperar NUNCA emite", async () => {
    await emitirUno();
    const pedidos = sim.llamadasA("FECAESolicitar").length;
    await recuperar({ permitirEmision: true });
    expect(sim.llamadasA("FECAESolicitar")).toHaveLength(pedidos);
    expect(sim.todosLosAutorizados()).toHaveLength(1);
  });

  it("si ARCA no tiene ese número, lo dice y no genera PDF", async () => {
    await emitirUno();
    const inf = await recuperar({ recuperarNro: 7 });
    expect(inf.coincide).toBe(false);
    expect(inf.consultaError).toMatch(/no tiene el comprobante 7/);
    expect(inf.archivos.pdf).toBeUndefined();
  });

  it("si lo que ARCA tiene no coincide con el comprobante de prueba, no genera PDF y dice en qué difiere", async () => {
    await emitirUno();
    const original = sim.transport;
    const transport: typeof original = async (req) => {
      const res = await original(req);
      return req.soapAction.includes("FECompConsultar") ? { ...res, text: res.text.replace(/(<ImpTotal>)[^<]*/, (_m, p: string) => `${p}9999.00`) } : res;
    };
    const inf = await recuperar({ transport });
    expect(inf.coincide).toBe(false);
    expect(inf.consultaError).toMatch(/ImpTotal 9999\.00, se esperaba 1210\.00/);
    expect(inf.archivos.pdf).toBeUndefined();
  });

  it("sin ticket vigente guardado se detiene antes de ARCA (recuperar tampoco pide ticket)", async () => {
    const err = await recuperar().catch((e) => e);
    expect(err).toBeInstanceOf(LoginNoPermitidoError);
    expect(sim.llamadas).toHaveLength(0);
  });
});

describe("servicios (concepto 2 y 3)", () => {
  it("el plan agrega las fechas del servicio (hoy) y del pago (a 10 días) y no llama a ARCA", async () => {
    const inf = await ejecutarEmision({ ...base, concepto: 2 });
    const hoy = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
    const pago = new Date(Date.parse(`${hoy.slice(0, 4)}-${hoy.slice(4, 6)}-${hoy.slice(6, 8)}T00:00:00Z`) + 10 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
    expect(inf.plan.solicitud).toMatchObject({ concepto: 2, fchServDesde: hoy, fchServHasta: hoy, fchVtoPago: pago });
    expect(sim.llamadas).toHaveLength(0);
  });

  it.each([2, 3] as const)("una Factura B de concepto %i se emite y genera su PDF", async (concepto) => {
    const inf = await ejecutarEmision({ ...base, concepto, permitirEmision: true, permitirLogin: true });
    expect(inf.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 1, documento: { estado: "DISPONIBLE" } });
    expect(inf.coincide).toBe(true);
    expect(inf.plan.solicitud["concepto"]).toBe(concepto);
    expect(readFileSync(inf.archivos.pdf!).subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("sin concepto, la muestra de productos no lleva fechas de servicio", async () => {
    const inf = await ejecutarEmision(base);
    expect(inf.plan.solicitud).toMatchObject({ concepto: 1 });
    expect(inf.plan.solicitud["fchServDesde"]).toBeUndefined();
  });
});

describe("notas de crédito y tributos", () => {
  it("una nota de crédito lleva el comprobante que corrige (CbtesAsoc) y se emite después de la factura", async () => {
    const fa = await ejecutarEmision({ ...base, permitirEmision: true, permitirLogin: true });
    const nc = await ejecutarEmision({ ...base, tipoComprobante: 8, asociadoNro: fa.resultado!.numero, permitirEmision: true });
    expect(nc.plan.solicitud["cbtesAsoc"]).toEqual([{ tipo: 6, ptoVta: 1, nro: 1 }]);
    expect(nc.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 1, documento: { estado: "DISPONIBLE" } });
    expect(sim.todosLosAutorizados().map((a) => `${a.tipo}:${a.nro}`).sort()).toEqual(["6:1", "8:1"]);
  });

  it("una Factura A con dos alícuotas de IVA y una percepción lleva el IVA y los tributos discriminados", async () => {
    const inf = await ejecutarEmision({ ...base, tipoComprobante: 1, permitirEmision: true, permitirLogin: true });
    expect(inf.plan.solicitud["iva"]).toHaveLength(2);
    expect(inf.plan.solicitud["tributos"]).toHaveLength(1);
    expect(inf.plan.solicitud).toMatchObject({ impIVA: "262.50", impTrib: "30.00", impTotal: "1792.50", docTipo: 80 });
    expect(inf.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 1 });
    expect(inf.coincide).toBe(true);
  });
});

describe("casos de rechazo provocado", () => {
  it("el plan muestra cuál es la alteración y no llama a ARCA sin permiso de emisión", async () => {
    const inf = await ejecutarEmision({ ...base, provocar: "cuit-receptor-invalido" });
    expect(inf.modo).toBe("plan");
    expect(inf.plan.provocado).toBe("cuit-receptor-invalido");
    expect(inf.plan.solicitud).toMatchObject({ docTipo: 80, docNro: "11111111111" });
    expect(sim.llamadas).toHaveLength(0);
  });

  it("fecha-antigua: el comprobante lleva fecha de 60 días atrás y el simulador (un modelo) lo rechaza, sin PDF", async () => {
    const inf = await ejecutarEmision({ ...base, provocar: "fecha-antigua", permitirEmision: true, permitirLogin: true });
    const hoy = Date.now() - 3 * 3_600_000;
    const esperada = new Date(Date.parse(new Date(hoy).toISOString().slice(0, 10) + "T00:00:00Z") - 60 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
    expect(inf.plan.solicitud["cbteFch"]).toBe(esperada);
    expect(inf.resultado!.estado).toBe("RECHAZADO");
    expect(inf.archivos.pdf).toBeUndefined();
    expect(sim.todosLosAutorizados()).toHaveLength(0);
  });

  it("condicion-iva-invalida: viaja CondicionIVAReceptorId 99 y el simulador lo rechaza", async () => {
    const inf = await ejecutarEmision({ ...base, provocar: "condicion-iva-invalida", permitirEmision: true, permitirLogin: true });
    expect(inf.plan.solicitud).toMatchObject({ condicionIvaReceptorId: 99 });
    expect(inf.resultado!.estado).toBe("RECHAZADO");
    expect(sim.todosLosAutorizados()).toHaveLength(0);
  });

  it("los casos son un conjunto cerrado y todos tienen explicación", () => {
    expect(Object.keys(CASOS_RECHAZO).sort()).toEqual(["condicion-iva-invalida", "cuit-receptor-invalido", "fecha-antigua"]);
    for (const d of Object.values(CASOS_RECHAZO)) expect(d.length).toBeGreaterThan(10);
  });
});

describe("datos del emisor", () => {
  it("el CUIT se lee del certificado (serialNumber del subject), y si no está, no se inventa", () => {
    expect(cuitDelCertificado(cert.certPem)).toBe(CUIT);
    expect(cuitDeSubject("C=AR\nO=Org\nCN=alias\nserialNumber=CUIT 20123456789")).toBe("20123456789");
    expect(cuitDeSubject("SERIALNUMBER=cuit 27111111114")).toBe("27111111114");
    expect(cuitDeSubject("CN=descartable")).toBeUndefined();
    expect(cuitDeSubject("serialNumber=CUIT 123")).toBeUndefined();
  });

  it("los datos ficticios no contienen nada real y acompañan a la letra del comprobante", () => {
    const c = datosEmisorFicticios(11);
    expect(c.condicionIva).toBe("Responsable Monotributo");
    expect(datosEmisorFicticios(6).condicionIva).toBe("IVA Responsable Inscripto");
    expect(datosEmisorFicticios(1).condicionIva).toBe("IVA Responsable Inscripto");
    expect(c.razonSocial).toMatch(/PRUEBA/);
    expect(c).not.toHaveProperty("cuit");
  });

  it("una Factura C de un monotributista, con los datos ficticios, se emite y genera su PDF", async () => {
    const c2 = crearCertificadoPrueba({ cuit: "20000000001" });
    sim.registrarEmisor({ cuit: "20000000001", condicion: "MONOTRIBUTO", ptosVenta: [1], certPem: c2.certPem });
    const inf = await ejecutarEmision({
      ...base,
      emisor: { cuit: "20000000001", ...datosEmisorFicticios(11) },
      certPem: c2.certPem,
      privateKeyPem: c2.privateKeyPem,
      tipoComprobante: 11,
      permitirEmision: true,
      permitirLogin: true,
    });
    expect(inf.resultado).toMatchObject({ estado: "AUTORIZADO", numero: 1, documento: { estado: "DISPONIBLE" } });
    expect(inf.plan.solicitud).toMatchObject({ cbteTipo: 11, impTotal: "1000.00", impIVA: "0.00", docTipo: 99, condicionIvaReceptorId: 5 });
    expect(inf.coincide).toBe(true);
  });
});

describe("redactar", () => {
  it("tapa Token, Sign y Cuit con o sin prefijo de namespace, y no toca el resto", () => {
    const xml = `<ar:Auth><ar:Token>SECRETO1</ar:Token><ar:Sign>SECRETO2</ar:Sign><ar:Cuit>20111111112</ar:Cuit></ar:Auth><FeCabResp><Cuit>20111111112</Cuit><PtoVta>1</PtoVta></FeCabResp>`;
    const r = redactar(xml);
    expect(r).not.toMatch(/SECRETO|20111111112/);
    expect(r).toContain("<PtoVta>1</PtoVta>");
    expect(r.match(/\[REDACTADO\]/g)).toHaveLength(4);
  });
});
