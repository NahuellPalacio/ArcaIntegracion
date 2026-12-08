import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ArcaTransportError,
  SERVICIO_CONSTANCIA_INSCRIPCION,
  SERVICIO_PADRON_A13,
  URLS,
  asArray,
  esc,
  isNode,
  parseXml,
  str,
  type CodeMsg,
  type Transport,
  type XmlNode,
} from "@nahuellpalacio/arca";
import { COD, TIPOS_POR_CONDICION, TIPO_POR_ID, type CondicionEmisor } from "./catalogos";
import { CAPTURA, type FilaCatalogo } from "./captura-homologacion";
import { CmsInvalido, verificarCms } from "./cms";
import { huellaDe } from "./cert";
import { constanciaXml, personaA13Xml, type PersonaSim } from "./padron";
import { evaluarCae, type DetReq } from "./reglas";

// ---------------------------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------------------------
export interface EmisorSim {
  cuit: string;
  condicion: CondicionEmisor;
  /** Puntos de venta habilitados para web services. */
  ptosVenta: number[];
  /** Certificado con el que este emisor se loguea en el WSAA simulado. */
  certPem: string;
  /** Reemplaza la tabla de tipos permitidos de la condición. */
  tiposPermitidos?: number[];
  /** Servicios que el certificado tiene autorizados en WSAA. Default: wsfe y los dos de padrón. */
  servicios?: string[];
}

/** A qué servicio va un pedido (sale de la URL). */
export type ServicioSim = "wsaa" | "wsfev1" | "padron-a13" | "constancia";

/** Fallas y desvíos que se pueden programar para el próximo llamado a un método. */
export type Falla =
  /** El pedido se pierde: ARCA NO lo procesa y el cliente no recibe respuesta. */
  | { tipo: "timeout" }
  /** El peor caso: ARCA procesa y autoriza, pero la respuesta se pierde. */
  | { tipo: "timeout-despues" }
  | { tipo: "http-500" }
  | { tipo: "soap-fault"; code?: string; msg?: string }
  /** Error de infraestructura (500/501/502) SIN haber procesado. */
  | { tipo: "infra"; code?: 500 | 501 | 502 }
  /** ARCA procesa y autoriza, pero responde con un error de infraestructura. */
  | { tipo: "infra-despues"; code?: 500 | 501 | 502 }
  | { tipo: "basura" }
  /** Demora `ms` antes de procesar (sirve para forzar el timeout del cliente). */
  | { tipo: "lento"; ms: number }
  /** Rechaza con estas observaciones aunque el comprobante sea válido. */
  | { tipo: "rechazar"; obs: CodeMsg[] }
  /** Aprueba, pero con observaciones (ARCA lo hace con p. ej. CUIT receptor inexistente). */
  | { tipo: "aprobar-con-observaciones"; obs: CodeMsg[] };

/** Lo que se sabe de un pedido antes de decidir si se le aplica una falla. */
export interface Peek {
  metodo: string;
  cuit?: string;
  ptoVta?: number;
  tipo?: number;
  nro?: number;
}

export interface Llamada {
  n: number;
  servicio: ServicioSim;
  metodo: string;
  cuit?: string;
  ptoVta?: number;
  tipo?: number;
  nro?: number;
  /** "ok", "falla:<tipo>" o "error:<mensaje>" */
  resultado: string;
  en: Date;
}

export interface Autorizado {
  cuit: string;
  ptoVta: number;
  tipo: number;
  nro: number;
  cae: string;
  caeVto: string;
  fchProceso: string;
  det: DetReq;
}

export interface SimOptions {
  ahora?: () => Date;
  horasTicket?: number;
  /** Personas que conoce el padrón simulado (ver PADRON_PRUEBA). */
  padron?: readonly PersonaSim[];
}

type Respuesta = { status: number; text: string } | { drop: true };
interface Ticket {
  token: string;
  sign: string;
  cuit: string;
  huella: string;
  servicio: string;
  expira: number;
}
interface FallaProgramada {
  metodo: string;
  falla: Falla;
  restantes: number;
  cuando?: (p: Peek) => boolean;
}

// ---------------------------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------------------------
const NS = "http://ar.gov.afip.dif.FEV1/";
const sobre = (cuerpo: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><soap:Body>${cuerpo}</soap:Body></soap:Envelope>`;
const respuesta = (metodo: string, resultado: string) =>
  sobre(`<${metodo}Response xmlns="${NS}"><${metodo}Result>${resultado}</${metodo}Result></${metodo}Response>`);
const errores = (l: CodeMsg[]) => `<Errors>${l.map((e) => `<Err><Code>${e.code}</Code><Msg>${esc(e.msg)}</Msg></Err>`).join("")}</Errors>`;
/** Un catálogo como lo devuelve ARCA: cada fila con TODOS sus campos reales (Id, Desc, FchDesde, FchHasta...). */
const filasCatalogo = (tag: string, filas: readonly FilaCatalogo[]) =>
  `<ResultGet>${filas.map((f) => `<${tag}>${Object.entries(f).map(([k, v]) => `<${k}>${esc(v)}</${k}>`).join("")}</${tag}>`).join("")}</ResultGet>`;
const faultXml = (code: string, msg: string) =>
  sobre(`<soap:Fault><faultcode>${esc(code)}</faultcode><faultstring>${esc(msg)}</faultstring></soap:Fault>`);
const sim = (code: number, msg: string): CodeMsg => ({ code, msg: `[SIM] ${msg}` });

const pad = (n: number, w: number) => String(n).padStart(w, "0");
/** Fecha y hora argentinas (UTC-3 todo el año). */
function ar(d: Date) {
  const x = new Date(d.getTime() - 3 * 3_600_000);
  const f = `${x.getUTCFullYear()}${pad(x.getUTCMonth() + 1, 2)}${pad(x.getUTCDate(), 2)}`;
  return { fecha: f, proceso: `${f}${pad(x.getUTCHours(), 2)}${pad(x.getUTCMinutes(), 2)}${pad(x.getUTCSeconds(), 2)}` };
}
const isoAr = (ms: number) => new Date(ms - 3 * 3_600_000).toISOString().replace("Z", "-03:00");
const importe = (c: string) => String(c).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const n = (v: unknown) => (v === undefined ? undefined : Number(v));
const SERVICIOS_DEFAULT = ["wsfe", SERVICIO_PADRON_A13, SERVICIO_CONSTANCIA_INSCRIPCION];
const SERVICIOS_HTTP: readonly ServicioSim[] = ["wsaa", "wsfev1", "padron-a13", "constancia"];
const esDe = (urls: Record<string, string>, url: string) => Object.values(urls).includes(url);
function servicioDe(url: string): ServicioSim {
  if (esDe(URLS.wsaa, url)) return "wsaa";
  if (esDe(URLS.padronA13, url)) return "padron-a13";
  if (esDe(URLS.constanciaInscripcion, url)) return "constancia";
  return "wsfev1";
}

// ---------------------------------------------------------------------------------------------
// El simulador
// ---------------------------------------------------------------------------------------------
export class ArcaSim {
  readonly llamadas: Llamada[] = [];
  private readonly emisores = new Map<string, EmisorSim>(); // huella -> emisor
  private readonly tickets = new Map<string, Ticket>(); // token -> ticket
  private readonly ticketsPorCert = new Map<string, Ticket>(); // huella:servicio -> ticket
  private readonly ultimos = new Map<string, number>();
  private readonly autorizados = new Map<string, Autorizado>();
  private readonly personas = new Map<string, PersonaSim>();
  private fallas: FallaProgramada[] = [];
  private contadorCae = 0;
  private contadorLlamadas = 0;
  private readonly ahora: () => Date;
  private readonly msTicket: number;

  constructor(opts: SimOptions = {}) {
    this.ahora = opts.ahora ?? (() => new Date());
    this.msTicket = (opts.horasTicket ?? 12) * 3_600_000;
    if (opts.padron) this.cargarPadron(opts.padron);
  }

  /** Agrega (o reemplaza) personas en el padrón simulado. */
  cargarPadron(personas: readonly PersonaSim[]): void {
    for (const p of personas) {
      if (!/^\d{11}$/.test(p.cuit)) throw new Error("cuit debe tener 11 dígitos");
      this.personas.set(p.cuit, p);
    }
  }

  // ----- Configuración y control --------------------------------------------------------------
  registrarEmisor(e: EmisorSim): void {
    if (!/^\d{11}$/.test(e.cuit)) throw new Error("cuit debe tener 11 dígitos");
    this.emisores.set(huellaDe(e.certPem), e);
  }

  /** Programa una falla para los próximos `veces` llamados (default 1) al método indicado. */
  programar(metodo: string, falla: Falla, opts: { veces?: number; cuando?: (p: Peek) => boolean } = {}): void {
    this.fallas.push({ metodo, falla, restantes: opts.veces ?? 1, cuando: opts.cuando });
  }
  limpiarFallas(): void {
    this.fallas = [];
  }

  /** Simula que otro sistema emitió comprobantes por fuera del nuestro (o que ARCA tiene un último número distinto). */
  fijarUltimo(cuit: string, ptoVta: number, tipo: number, nro: number): void {
    this.ultimos.set(`${cuit}:${ptoVta}:${tipo}`, nro);
  }
  ultimo(cuit: string, ptoVta: number, tipo: number): number {
    return this.ultimos.get(`${cuit}:${ptoVta}:${tipo}`) ?? 0;
  }
  autorizado(cuit: string, ptoVta: number, tipo: number, nro: number): Autorizado | undefined {
    return this.autorizados.get(`${cuit}:${ptoVta}:${tipo}:${nro}`);
  }
  todosLosAutorizados(): Autorizado[] {
    return [...this.autorizados.values()];
  }
  llamadasA(metodo: string): Llamada[] {
    return this.llamadas.filter((l) => l.metodo === metodo);
  }

  // ----- Transportes -------------------------------------------------------------------------
  /** Transporte en proceso para inyectar en `login()` y `Wsfev1Client`. Respeta `timeoutMs` como lo haría fetch. */
  readonly transport: Transport = async (req) => {
    const trabajo = this.handle(servicioDe(req.url), req.body);
    trabajo.catch(() => undefined); // si el cliente ya se rindió, que no quede una promesa rechazada suelta
    let timer: NodeJS.Timeout | undefined;
    const limite = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new ArcaTransportError(`Timeout de ${req.timeoutMs} ms (simulado)`)), req.timeoutMs);
    });
    try {
      const r = await Promise.race([trabajo, limite]);
      if ("drop" in r) throw new ArcaTransportError("Conexión interrumpida (simulado)");
      return r;
    } finally {
      clearTimeout(timer);
    }
  };

  /** Transporte que habla HTTP con un simulador levantado con `listen()`. */
  static transportHacia(baseUrl: string): Transport {
    const base = baseUrl.replace(/\/$/, "");
    return async ({ url, body, soapAction, timeoutMs }) => {
      const ruta = `/${servicioDe(url)}`;
      try {
        const res = await fetch(`${base}${ruta}`, {
          method: "POST",
          headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: soapAction },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { status: res.status, text: await res.text() };
      } catch (err) {
        throw new ArcaTransportError(`Fallo de red o timeout llamando al simulador ${base}`, err);
      }
    };
  }

  async listen(port = 0, host = "127.0.0.1"): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      const trozos: Buffer[] = [];
      req.on("data", (t: Buffer) => trozos.push(t));
      req.on("end", () => {
        const servicio = SERVICIOS_HTTP.find((s) => req.url === `/${s}` || req.url?.startsWith(`/${s}?`));
        if (!servicio) {
          res.writeHead(404).end("no existe");
          return;
        }
        this.handle(servicio, Buffer.concat(trozos).toString("utf8")).then(
          (r) => {
            if ("drop" in r) {
              req.socket.destroy();
              return;
            }
            res.writeHead(r.status, { "Content-Type": "text/xml; charset=utf-8" }).end(r.text);
          },
          () => req.socket.destroy(),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(port, host, resolve));
    const { port: real } = server.address() as AddressInfo;
    return {
      url: `http://${host}:${real}`,
      close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
  }

  // ----- Despacho ----------------------------------------------------------------------------
  async handle(servicio: ServicioSim, body: string): Promise<Respuesta> {
    let cuerpo: XmlNode;
    let metodo: string;
    try {
      const env = parseXml(body)["Envelope"];
      const b = isNode(env) ? env["Body"] : undefined;
      if (!isNode(b)) throw new Error("sin Body");
      cuerpo = b;
      metodo = Object.keys(b)[0] ?? "?";
    } catch {
      return { status: 500, text: faultXml("soap:Client", "XML inválido") };
    }
    const call = isNode(cuerpo[metodo]) ? (cuerpo[metodo] as XmlNode) : {};
    const peek = this.peek(metodo, call);
    const log = (resultado: string) =>
      this.llamadas.push({ n: ++this.contadorLlamadas, servicio, ...peek, resultado, en: this.ahora() });

    const programada = this.tomarFalla(metodo, peek);
    const falla = programada?.falla;

    // Fallas que ocurren ANTES de procesar
    if (falla) {
      switch (falla.tipo) {
        case "timeout":
          log("falla:timeout");
          return { drop: true };
        case "http-500":
          log("falla:http-500");
          return { status: 500, text: "<html><body><h1>500 Internal Server Error</h1></body></html>" };
        case "soap-fault":
          log("falla:soap-fault");
          return { status: 500, text: faultXml(falla.code ?? "soap:Server", falla.msg ?? "Error interno (simulado)") };
        case "infra": {
          log(`falla:infra-${falla.code ?? 502}`);
          return { status: 200, text: respuesta(metodo, errores([infra(falla.code)])) };
        }
        case "basura":
          log("falla:basura");
          return { status: 200, text: "esto no es XML <<<" };
        case "lento":
          await sleep(falla.ms);
          break;
        default:
          break;
      }
    }

    let r: Respuesta;
    try {
      r = servicio === "wsaa" ? this.wsaa(metodo, call) : servicio === "wsfev1" ? this.wsfe(metodo, call, falla) : this.padron(servicio, metodo, call);
    } catch (err) {
      log(`error:${(err as Error).message}`);
      return { status: 500, text: faultXml("soap:Server", `Error interno del simulador: ${(err as Error).message}`) };
    }

    // Fallas que ocurren DESPUÉS de procesar: el estado de ARCA ya cambió pero el cliente no se entera.
    if (falla?.tipo === "timeout-despues") {
      log("falla:timeout-despues");
      return { drop: true };
    }
    if (falla?.tipo === "infra-despues") {
      log(`falla:infra-despues-${falla.code ?? 502}`);
      return { status: 200, text: respuesta(metodo, errores([infra(falla.code)])) };
    }
    log(falla ? `ok(${falla.tipo})` : "ok");
    return r;
  }

  private peek(metodo: string, call: XmlNode): Peek {
    const cuit = str(call["Auth"], "Cuit");
    const cab = isNode(call["FeCAEReq"]) ? (call["FeCAEReq"] as XmlNode)["FeCabReq"] : undefined;
    const det = isNode(call["FeCAEReq"]) ? asArray(((call["FeCAEReq"] as XmlNode)["FeDetReq"] as XmlNode | undefined)?.["FECAEDetRequest"]).find(isNode) : undefined;
    const cons = call["FeCompConsReq"];
    return {
      metodo,
      cuit,
      ptoVta: n(str(cab, "PtoVta") ?? str(cons, "PtoVta") ?? str(call, "PtoVta")),
      tipo: n(str(cab, "CbteTipo") ?? str(cons, "CbteTipo") ?? str(call, "CbteTipo")),
      nro: n(str(det, "CbteDesde") ?? str(cons, "CbteNro")),
    };
  }

  private tomarFalla(metodo: string, p: Peek): FallaProgramada | undefined {
    const f = this.fallas.find((x) => x.restantes > 0 && x.metodo === metodo && (!x.cuando || x.cuando(p)));
    if (f) f.restantes--;
    return f;
  }

  // ----- WSAA --------------------------------------------------------------------------------
  private wsaa(metodo: string, call: XmlNode): Respuesta {
    if (metodo !== "loginCms") return { status: 500, text: faultXml("soap:Client", `Método desconocido: ${metodo}`) };
    const ahora = this.ahora();
    const fault = (code: string, msg: string): Respuesta => ({ status: 500, text: faultXml(code, msg) });
    try {
      const cms = verificarCms(str(call, "in0") ?? "", ahora);
      const emisor = this.emisores.get(cms.huella);
      if (!emisor) return fault("ns1:cms.cert.untrusted", "Certificado no emitido por AC de confianza (el simulador no lo conoce)");

      const tra = parseXml(cms.tra)["loginTicketRequest"];
      const header = isNode(tra) ? tra["header"] : undefined;
      const servicio = str(tra, "service");
      const gen = Date.parse(str(header, "generationTime") ?? "");
      const exp = Date.parse(str(header, "expirationTime") ?? "");
      if (!servicio || Number.isNaN(gen) || Number.isNaN(exp)) return fault("ns1:xml.bad", "TRA mal formado");
      if (ahora.getTime() < gen || ahora.getTime() > exp) return fault("ns1:xml.expired", "El TRA está fuera de su ventana de validez");
      if (!(emisor.servicios ?? SERVICIOS_DEFAULT).includes(servicio)) return fault("ns1:coe.notAuthorized", `Computador no autorizado a acceder al servicio ${servicio}`);

      const previo = this.ticketsPorCert.get(`${cms.huella}:${servicio}`);
      if (previo && previo.expira > ahora.getTime()) {
        return fault("ns1:coe.alreadyAuthenticated", "El CEE ya posee un TA valido para el acceso al WSN solicitado");
      }
      const ticket: Ticket = {
        token: randomBytes(48).toString("base64"),
        sign: randomBytes(48).toString("base64"),
        cuit: emisor.cuit,
        huella: cms.huella,
        servicio,
        expira: ahora.getTime() + this.msTicket,
      };
      this.tickets.set(ticket.token, ticket);
      this.ticketsPorCert.set(`${cms.huella}:${servicio}`, ticket);
      const inner =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><loginTicketResponse version="1.0"><header>` +
        `<source>CN=arca-sim</source><destination>SERIALNUMBER=CUIT ${emisor.cuit}</destination>` +
        `<uniqueId>${Math.floor(ahora.getTime() / 1000)}</uniqueId><generationTime>${isoAr(ahora.getTime() - 60_000)}</generationTime>` +
        `<expirationTime>${isoAr(ticket.expira)}</expirationTime></header><credentials><token>${esc(ticket.token)}</token><sign>${esc(ticket.sign)}</sign></credentials></loginTicketResponse>`;
      return {
        status: 200,
        text: sobre(`<loginCmsResponse xmlns="http://wsaa.view.sua.dvadac.desein.afip.gov"><loginCmsReturn>${esc(inner)}</loginCmsReturn></loginCmsResponse>`),
      };
    } catch (err) {
      if (err instanceof CmsInvalido) return fault(err.faultCode, err.message);
      throw err;
    }
  }

  // ----- Padrón (A13 y constancia de inscripción) -----------------------------------------------
  private padron(servicio: "padron-a13" | "constancia", metodo: string, call: XmlNode): Respuesta {
    const a13 = servicio === "padron-a13";
    const ns = a13 ? "http://a13.soap.ws.server.puc.sr/" : "http://a5.soap.ws.server.puc.sr/";
    const ok = (inner: string): Respuesta => ({ status: 200, text: sobre(`<ns2:${metodo}Response xmlns:ns2="${ns}">${inner}</ns2:${metodo}Response>`) });
    const fault = (msg: string): Respuesta => ({ status: 500, text: faultXml("soap:Server", msg) });
    if (metodo === "dummy") return ok("<return><appserver>OK</appserver><authserver>OK</authserver><dbserver>OK</dbserver></return>");
    if (metodo !== (a13 ? "getPersona" : "getPersona_v2")) return { status: 500, text: faultXml("soap:Client", `Método desconocido: ${metodo}`) };

    const token = str(call, "token");
    const sign = str(call, "sign");
    if (!token || !sign) return fault("Falta token y/o sign.");
    const tk = this.tickets.get(token);
    const esperado = a13 ? SERVICIO_PADRON_A13 : SERVICIO_CONSTANCIA_INSCRIPCION;
    if (!tk || tk.sign !== sign || tk.expira <= this.ahora().getTime() || tk.servicio !== esperado) return fault("No autorizado, par token/sign invalido.");
    const representada = str(call, "cuitRepresentada");
    if (!representada) return fault("Debe enviar la CUIT representada");
    if (representada !== tk.cuit) return fault(`Este token no le permite actuar en representacion de la CUIT ${representada}`);

    const id = str(call, "idPersona") ?? "";
    if (!/^\d{11}$/.test(id)) return fault("El Id de la persona no es valido");
    const p = this.personas.get(id);
    const meta = `<metadata><fechaHora>${isoAr(this.ahora().getTime())}</fechaHora><servidor>arca-sim</servidor></metadata>`;
    if (a13) {
      if (!p) return fault("La Clave (CUIT/CUIL) consultada es inexistente");
      if (p.estadoClave === "INACTIVO") return fault("La clave (CUIT/CUIL) consultada se encuentra INACTIVA");
      return ok(`<personaReturn>${meta}${personaA13Xml(p)}</personaReturn>`);
    }
    if (!p) return ok(`<personaReturn><errorConstancia><error>No existe persona con ese Id</error><idPersona>${id}</idPersona></errorConstancia>${meta}</personaReturn>`);
    return ok(`<personaReturn>${constanciaXml(p)}${meta}</personaReturn>`);
  }

  // ----- WSFEv1 ------------------------------------------------------------------------------
  private autenticar(call: XmlNode): { emisor: EmisorSim } | { errores: CodeMsg[] } {
    const a = call["Auth"];
    const t = this.tickets.get(str(a, "Token") ?? "");
    if (!t || t.sign !== str(a, "Sign") || t.expira <= this.ahora().getTime() || t.servicio !== "wsfe") {
      return { errores: [{ code: COD.TOKEN_INVALIDO, msg: "ValidacionDeToken: No se corresponden token y firma." }] };
    }
    if (str(a, "Cuit") !== t.cuit) return { errores: [{ code: COD.CUIT_NO_INCLUIDA, msg: "CUIT representada no incluida en token." }] };
    const emisor = this.emisores.get(t.huella);
    if (!emisor) return { errores: [{ code: COD.TOKEN_INVALIDO, msg: "Emisor desconocido." }] };
    return { emisor };
  }

  private wsfe(metodo: string, call: XmlNode, falla?: Falla): Respuesta {
    const ok = (inner: string): Respuesta => ({ status: 200, text: respuesta(metodo, inner) });
    if (metodo === "FEDummy") return ok("<AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer>");

    const auth = this.autenticar(call);
    if ("errores" in auth) return ok(errores(auth.errores));
    const em = auth.emisor;

    switch (metodo) {
      case "FEParamGetPtosVenta":
        // Igual que ARCA real con un CUIT sin puntos de venta para web services (respuesta capturada de homologación).
        if (em.ptosVenta.length === 0) return ok(errores([{ code: COD.SIN_DATOS, msg: "Sin Resultados: - Metodo FEParamGetPtosVenta" }]));
        return ok(`<ResultGet>${em.ptosVenta.map((p) => `<PtoVenta><Nro>${p}</Nro><EmisionTipo>CAE</EmisionTipo><Bloqueado>N</Bloqueado><FchBaja>NULL</FchBaja></PtoVenta>`).join("")}</ResultGet>`);
      case "FEParamGetTiposCbte":
        return ok(filasCatalogo("CbteTipo", CAPTURA.tiposCbte));
      case "FEParamGetTiposDoc":
        return ok(filasCatalogo("DocTipo", CAPTURA.tiposDoc));
      case "FEParamGetTiposIva":
        return ok(filasCatalogo("IvaTipo", CAPTURA.tiposIva));
      case "FEParamGetTiposMonedas":
        return ok(filasCatalogo("Moneda", CAPTURA.monedas));
      case "FEParamGetTiposTributos":
        return ok(filasCatalogo("TributoTipo", CAPTURA.tributos));
      case "FEParamGetTiposConcepto":
        return ok(filasCatalogo("ConceptoTipo", CAPTURA.conceptos));
      case "FEParamGetCondicionIvaReceptor": {
        const clase = str(call, "ClaseCmp");
        return ok(filasCatalogo("CondicionIvaReceptor", CAPTURA.condicionIvaReceptor.filter((f) => !clase || f["Cmp_Clase"] === clase)));
      }
      case "FECompUltimoAutorizado": {
        const pto = Number(str(call, "PtoVta"));
        const tipo = Number(str(call, "CbteTipo"));
        // REAL (sondeo en homologación, 2026-12-06): ARCA responde 0 para CUALQUIER punto de venta (1, 2, 99, 12345...) y para los
        // 36 tipos del catálogo, esté o no registrado. Esta consulta no dice nada de qué puede emitir el CUIT.
        if (!CAPTURA.tiposCbte.some((r) => r["Id"] === String(tipo))) return ok(errores([sim(COD.REQUEST_INVALIDO, `Tipo de comprobante desconocido: ${tipo}`)]));
        return ok(`<PtoVta>${pto}</PtoVta><CbteTipo>${tipo}</CbteTipo><CbteNro>${this.ultimo(em.cuit, pto, tipo)}</CbteNro>`);
      }
      case "FECompConsultar": {
        const q = call["FeCompConsReq"];
        const a = this.autorizado(em.cuit, Number(str(q, "PtoVta")), Number(str(q, "CbteTipo")), Number(str(q, "CbteNro")));
        if (!a) return ok(errores([{ code: COD.SIN_DATOS, msg: "No existen datos en nuestros registros para los parametros ingresados." }]));
        const d = a.det;
        const opt = (tag: string, v?: string) => (v === undefined ? "" : `<${tag}>${v}</${tag}>`);
        return ok(
          `<ResultGet><Concepto>${d.concepto}</Concepto><DocTipo>${d.docTipo}</DocTipo><DocNro>${d.docNro}</DocNro>` +
            `<CbteDesde>${a.nro}</CbteDesde><CbteHasta>${a.nro}</CbteHasta><CbteFch>${d.cbteFch}</CbteFch>` +
            `<ImpTotal>${importe(d.impTotal)}</ImpTotal><ImpTotConc>${importe(d.impTotConc)}</ImpTotConc><ImpNeto>${importe(d.impNeto)}</ImpNeto>` +
            `<ImpOpEx>${importe(d.impOpEx)}</ImpOpEx><ImpTrib>${importe(d.impTrib)}</ImpTrib><ImpIVA>${importe(d.impIva)}</ImpIVA>` +
            `${opt("FchServDesde", d.fchServDesde)}${opt("FchServHasta", d.fchServHasta)}${opt("FchVtoPago", d.fchVtoPago)}` +
            `<MonId>${d.monId}</MonId><MonCotiz>${d.monCotiz === undefined ? "1" : importe(d.monCotiz)}</MonCotiz>` +
            `<Resultado>A</Resultado><CodAutorizacion>${a.cae}</CodAutorizacion><EmisionTipo>CAE</EmisionTipo><FchVto>${a.caeVto}</FchVto><FchProceso>${a.fchProceso}</FchProceso></ResultGet>`,
        );
      }
      case "FECAESolicitar":
        return ok(this.solicitarCae(call, em, falla));
      default:
        return { status: 500, text: faultXml("soap:Client", `Método desconocido: ${metodo}`) };
    }
  }

  private solicitarCae(call: XmlNode, em: EmisorSim, falla?: Falla): string {
    const req = call["FeCAEReq"];
    const cab = isNode(req) ? req["FeCabReq"] : undefined;
    const dets = isNode(req) && isNode(req["FeDetReq"]) ? asArray((req["FeDetReq"] as XmlNode)["FECAEDetRequest"]).filter(isNode) : [];
    const ptoVta = Number(str(cab, "PtoVta"));
    const tipoId = Number(str(cab, "CbteTipo"));

    // Errores de cabecera: no se procesa nada (resultado nulo, solo <Errors>).
    if (Number(str(cab, "CantReg")) !== 1 || dets.length !== 1) {
      return errores([sim(COD.REQUEST_INVALIDO, "El simulador solo admite un comprobante por request (CantReg=1)")]);
    }
    if (!em.ptosVenta.includes(ptoVta)) return errores([sim(COD.PTO_VTA_NO_HABILITADO, `El punto de venta ${ptoVta} no está habilitado`)]);
    const tipo = TIPO_POR_ID.get(tipoId);
    if (!tipo) return errores([sim(COD.REQUEST_INVALIDO, `Tipo de comprobante desconocido: ${tipoId}`)]);

    const d = interpretar(dets[0]!);
    const { fecha, proceso } = ar(this.ahora());
    const permitidos = em.tiposPermitidos ?? TIPOS_POR_CONDICION[em.condicion];
    const motivos: CodeMsg[] = [];
    if (!permitidos.includes(tipoId)) {
      motivos.push(sim(COD.TIPO_NO_PERMITIDO, `Un emisor ${em.condicion} no puede emitir ${tipo.desc}`));
    }
    motivos.push(
      ...evaluarCae(d, {
        tipo,
        ultimo: this.ultimo(em.cuit, ptoVta, tipoId),
        hoy: fecha,
        existe: (t, p, nro) => this.autorizados.has(`${em.cuit}:${p}:${t}:${nro}`),
      }),
    );
    const forzado = falla?.tipo === "rechazar" ? falla.obs : undefined;
    const rechazos = forzado ?? motivos;

    const cabResp = (res: "A" | "R") =>
      `<FeCabResp><Cuit>${em.cuit}</Cuit><PtoVta>${ptoVta}</PtoVta><CbteTipo>${tipoId}</CbteTipo><FchProceso>${proceso}</FchProceso><CantReg>1</CantReg><Resultado>${res}</Resultado></FeCabResp>`;
    const obsXml = (l: CodeMsg[]) => (l.length ? `<Observaciones>${l.map((o) => `<Obs><Code>${o.code}</Code><Msg>${esc(o.msg)}</Msg></Obs>`).join("")}</Observaciones>` : "");
    const detBase = `<Concepto>${d.concepto}</Concepto><DocTipo>${d.docTipo}</DocTipo><DocNro>${d.docNro}</DocNro><CbteDesde>${d.cbteNro}</CbteDesde><CbteHasta>${d.cbteNro}</CbteHasta><CbteFch>${d.cbteFch ?? fecha}</CbteFch>`;

    if (rechazos.length > 0) {
      return `${cabResp("R")}<FeDetResp><FECAEDetResponse>${detBase}<Resultado>R</Resultado><CAE></CAE>${obsXml(rechazos)}</FECAEDetResponse></FeDetResp>`;
    }

    // Aprobado: ARCA registra el comprobante y avanza la numeración.
    const cae = `7${String(++this.contadorCae).padStart(13, "0")}`;
    const caeVto = ar(new Date(this.ahora().getTime() + 10 * 86_400_000)).fecha;
    const registro: Autorizado = { cuit: em.cuit, ptoVta, tipo: tipoId, nro: d.cbteNro, cae, caeVto, fchProceso: proceso, det: { ...d, cbteFch: d.cbteFch ?? fecha } };
    this.autorizados.set(`${em.cuit}:${ptoVta}:${tipoId}:${d.cbteNro}`, registro);
    this.ultimos.set(`${em.cuit}:${ptoVta}:${tipoId}`, d.cbteNro);
    const conObs = falla?.tipo === "aprobar-con-observaciones" ? falla.obs : [];
    return `${cabResp("A")}<FeDetResp><FECAEDetResponse>${detBase}<Resultado>A</Resultado><CAE>${cae}</CAE><CAEFchVto>${caeVto}</CAEFchVto>${obsXml(conObs)}</FECAEDetResponse></FeDetResp>`;
  }
}

function infra(code: 500 | 501 | 502 = 502): CodeMsg {
  const msg = { 500: "Error interno de aplicación", 501: "Error interno de base de datos", 502: "Error interno de base de datos - Autorizador CAE - Transacción Activa" }[code];
  return { code, msg };
}

/** Convierte el FECAEDetRequest XML en un DetReq. */
function interpretar(x: XmlNode): DetReq {
  const lista = (nodo: string, hijo: string) => asArray((isNode(x[nodo]) ? (x[nodo] as XmlNode)[hijo] : undefined) as XmlNode | XmlNode[] | undefined).filter(isNode);
  return {
    concepto: Number(str(x, "Concepto")),
    docTipo: Number(str(x, "DocTipo")),
    docNro: str(x, "DocNro") ?? "",
    cbteNro: Number(str(x, "CbteDesde")),
    cbteFch: str(x, "CbteFch"),
    impTotal: str(x, "ImpTotal") ?? "",
    impTotConc: str(x, "ImpTotConc") ?? "",
    impNeto: str(x, "ImpNeto") ?? "",
    impOpEx: str(x, "ImpOpEx") ?? "",
    impTrib: str(x, "ImpTrib") ?? "",
    impIva: str(x, "ImpIVA") ?? "",
    fchServDesde: str(x, "FchServDesde"),
    fchServHasta: str(x, "FchServHasta"),
    fchVtoPago: str(x, "FchVtoPago"),
    monId: str(x, "MonId") ?? "",
    monCotiz: str(x, "MonCotiz"),
    condicionIva: n(str(x, "CondicionIVAReceptorId")),
    asoc: lista("CbtesAsoc", "CbteAsoc").map((a) => ({ tipo: Number(str(a, "Tipo")), ptoVta: Number(str(a, "PtoVta")), nro: Number(str(a, "Nro")), cuit: str(a, "Cuit") })),
    tributos: lista("Tributos", "Tributo").map((t) => ({ id: Number(str(t, "Id")), desc: str(t, "Desc"), baseImp: str(t, "BaseImp") ?? "", alic: str(t, "Alic") ?? "", importe: str(t, "Importe") ?? "" })),
    iva: lista("Iva", "AlicIva").map((i) => ({ id: Number(str(i, "Id")), baseImp: str(i, "BaseImp") ?? "", importe: str(i, "Importe") ?? "" })),
    opcionales: lista("Opcionales", "Opcional").map((o) => ({ id: str(o, "Id") ?? "", valor: str(o, "Valor") ?? "" })),
  };
}
