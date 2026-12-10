// Consultas al padrón de ARCA, para completar los datos de un receptor a partir de su CUIT:
//  - Consulta a Padrón Alcance 13 (ws_sr_padron_a13, manual v1.4): nombre o razón social y TODOS los domicilios (fiscal y
//    legal/real).
//  - Constancia de inscripción (ws_sr_constancia_inscripcion, ex Alcance 5, manual V.4.1): impuestos inscriptos, de los que
//    sale una condición frente al IVA sugerida.
// Cada servicio pide su propio ticket de WSAA (service = ws_sr_padron_a13 / ws_sr_constancia_inscripcion), que el certificado
// tiene que tener autorizado. Estas consultas no emiten nada.
import { ArcaSoapFault, ArcaTransportError, ArcaValidationError } from "./errors";
import { URLS, fetchTransport, type Environment, type Transport } from "./transport";
import { asArray, esc, isNode, soapBody, str, type XmlNode } from "./xml";
import type { AuthData } from "./wsfev1";

export const SERVICIO_PADRON_A13 = "ws_sr_padron_a13";
export const SERVICIO_CONSTANCIA_INSCRIPCION = "ws_sr_constancia_inscripcion";

const NS_A13 = "http://a13.soap.ws.server.puc.sr/";
const NS_A5 = "http://a5.soap.ws.server.puc.sr/";

export interface DomicilioPadron {
  /** "FISCAL" o "LEGAL/REAL". */
  tipo: string;
  /** Calle, número, piso, depto. */
  direccion: string;
  localidad?: string;
  codigoPostal?: string;
  provincia?: string;
  idProvincia?: number;
  /** Solo en el A13: "CONFIRMADO", "DECLARADO", "NO DENUNCIADO"... */
  estado?: string;
  tipoDatoAdicional?: string;
  datoAdicional?: string;
}

export interface PersonaPadron {
  cuit: string;
  /** "FISICA" o "JURIDICA". */
  tipoPersona?: string;
  /** "ACTIVO" o "INACTIVO". */
  estadoClave?: string;
  /** Razón social, o "APELLIDO NOMBRE" de una persona física. */
  nombre: string;
  formaJuridica?: string;
  domicilios: DomicilioPadron[];
}

export interface ImpuestoInscripto {
  id: number;
  descripcion?: string;
  /** "AC" = activo (desde el manual 3.9). */
  estado?: string;
  periodo?: string;
}

export interface ConstanciaInscripcion {
  cuit: string;
  nombre?: string;
  tipoPersona?: string;
  estadoClave?: string;
  domicilioFiscal?: DomicilioPadron;
  /** datosRegimenGeneral.impuesto */
  impuestos: ImpuestoInscripto[];
  /** datosMonotributo.impuesto */
  impuestosMonotributo: ImpuestoInscripto[];
  categoriaMonotributo?: string;
  /** errorConstancia, errorRegimenGeneral y errorMonotributo: la constancia vino incompleta o no se puede emitir. */
  errores: string[];
}

export type MotivoPadron = "inexistente" | "inactiva" | "no-autorizado" | "invalida";

/** El padrón respondió, pero no hay datos que usar para esa CUIT (o el certificado no puede consultarla). */
export class ArcaPadronError extends Error {
  constructor(
    readonly motivo: MotivoPadron,
    message: string,
  ) {
    super(message);
    this.name = "ArcaPadronError";
  }
}

/** Traduce los SOAP Fault documentados (A13 §5.3, constancia §5.3) a un motivo; el resto se relanza tal cual. */
export function errorDePadron(err: unknown): unknown {
  if (!(err instanceof ArcaSoapFault)) return err;
  const m = err.faultString;
  if (/inexistente|no existe persona/i.test(m)) return new ArcaPadronError("inexistente", m);
  if (/inactiva|cancelada|limitada/i.test(m)) return new ArcaPadronError("inactiva", m);
  if (/no autorizado|token|sign|representaci|cuit representada/i.test(m) || /notAuthorized/i.test(err.faultCode)) return new ArcaPadronError("no-autorizado", m);
  if (/no es valid|no es una cuit/i.test(m)) return new ArcaPadronError("invalida", m);
  return err;
}

export interface PadronOptions {
  env: Environment;
  /** CUIT del emisor: tiene que estar en las relations del ticket. */
  cuitRepresentada: string;
  /** Ticket vigente DEL SERVICIO de padrón que corresponda (no el de wsfe). */
  getAuth: () => Promise<AuthData>;
  transport?: Transport;
  timeoutMs?: number;
}

const soloCuit = (cuit: string, campo: string) => {
  if (!/^\d{11}$/.test(cuit)) throw new ArcaValidationError(`${campo} debe tener 11 dígitos`);
};

/** Llama a un método de sr-padron. Los parámetros van sin namespace, como en los ejemplos de los manuales. */
async function llamar(o: PadronOptions, url: string, ns: string, metodo: string, inner: string, auth = true): Promise<XmlNode> {
  let cred = "";
  if (auth) {
    let a: AuthData;
    try {
      a = await o.getAuth();
    } catch (err) {
      // WSAA: "Computador no autorizado a acceder al servicio ws_sr_..." = el certificado no tiene el servicio autorizado.
      throw errorDePadron(err);
    }
    cred = `<token>${esc(a.token)}</token><sign>${esc(a.sign)}</sign><cuitRepresentada>${o.cuitRepresentada}</cuitRepresentada>`;
  }
  const body =
    `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:p="${ns}">` +
    `<soapenv:Header/><soapenv:Body><p:${metodo}>${cred}${inner}</p:${metodo}></soapenv:Body></soapenv:Envelope>`;
  const res = await (o.transport ?? fetchTransport)({ url, body, soapAction: '""', timeoutMs: o.timeoutMs ?? 20_000 });
  let b: XmlNode;
  try {
    b = soapBody(res.text);
  } catch (err) {
    throw errorDePadron(err);
  }
  const r = b[`${metodo}Response`];
  if (!isNode(r)) throw new ArcaTransportError(`Respuesta de ${metodo} sin ${metodo}Response`);
  return r;
}

function domicilio(d: unknown): DomicilioPadron | null {
  const direccion = str(d, "direccion");
  if (!direccion && !str(d, "datoAdicional")) return null;
  const idProvincia = str(d, "idProvincia");
  return {
    tipo: str(d, "tipoDomicilio") ?? "",
    direccion: direccion ?? "",
    localidad: str(d, "localidad"),
    // El ejemplo del A13 trae codigoPostal; la tabla de tipos y la constancia, codPostal.
    codigoPostal: str(d, "codigoPostal") ?? str(d, "codPostal"),
    provincia: str(d, "descripcionProvincia"),
    idProvincia: idProvincia === undefined ? undefined : Number(idProvincia),
    estado: str(d, "estadoDomicilio"),
    tipoDatoAdicional: str(d, "tipoDatoAdicional"),
    datoAdicional: str(d, "datoAdicional"),
  };
}

const nombreDe = (n: unknown) => str(n, "razonSocial") ?? ([str(n, "apellido"), str(n, "nombre")].filter(Boolean).join(" ") || undefined);

const impuestos = (n: unknown): ImpuestoInscripto[] =>
  asArray(isNode(n) ? n["impuesto"] : undefined)
    .filter(isNode)
    .map((i) => ({ id: Number(str(i, "idImpuesto")), descripcion: str(i, "descripcionImpuesto"), estado: str(i, "estadoImpuesto"), periodo: str(i, "periodo") }))
    .filter((i) => Number.isInteger(i.id));

const errores = (n: unknown): string[] => (isNode(n) ? asArray(n["error"]).map(String).filter(Boolean) : []);

/** Cómo se lee un domicilio en una línea: "AV LOS INCAS 4137, MERLO (CP 5881), SAN LUIS". */
export function textoDomicilio(d: DomicilioPadron): string {
  const adicional = d.datoAdicional ? ` (${[d.tipoDatoAdicional, d.datoAdicional].filter(Boolean).join(" ")})` : "";
  const localidad = d.localidad && d.localidad !== d.provincia ? d.localidad : undefined;
  const lugar = [localidad && d.codigoPostal ? `${localidad} (CP ${d.codigoPostal})` : (localidad ?? (d.codigoPostal ? `CP ${d.codigoPostal}` : undefined)), d.provincia];
  return [`${d.direccion}${adicional}`.trim(), ...lugar].filter(Boolean).join(", ");
}

/** Consulta a Padrón Alcance 13: nombre o razón social y todos los domicilios. */
export class PadronA13Client {
  constructor(private readonly o: PadronOptions) {
    soloCuit(o.cuitRepresentada, "cuitRepresentada");
  }

  async dummy(): Promise<{ appserver?: string; authserver?: string; dbserver?: string }> {
    const r = await llamar(this.o, URLS.padronA13[this.o.env], NS_A13, "dummy", "", false);
    const x = r["return"];
    return { appserver: str(x, "appserver"), authserver: str(x, "authserver"), dbserver: str(x, "dbserver") };
  }

  /** Lanza ArcaPadronError si la CUIT no existe, está inactiva o el ticket no sirve para consultarla. */
  async getPersona(cuit: string): Promise<PersonaPadron> {
    soloCuit(cuit, "cuit");
    const r = await llamar(this.o, URLS.padronA13[this.o.env], NS_A13, "getPersona", `<idPersona>${cuit}</idPersona>`);
    const p = isNode(r["personaReturn"]) ? (r["personaReturn"] as XmlNode)["persona"] : undefined;
    if (!isNode(p)) throw new ArcaPadronError("inexistente", "El padrón no devolvió datos para esa CUIT");
    return {
      cuit: str(p, "idPersona") ?? cuit,
      tipoPersona: str(p, "tipoPersona"),
      estadoClave: str(p, "estadoClave"),
      nombre: nombreDe(p) ?? "",
      formaJuridica: str(p, "formaJuridica"),
      domicilios: asArray(p["domicilio"]).map(domicilio).filter((d): d is DomicilioPadron => d !== null),
    };
  }
}

/** Constancia de inscripción (getPersona_v2): impuestos inscriptos y domicilio fiscal. */
export class ConstanciaInscripcionClient {
  constructor(private readonly o: PadronOptions) {
    soloCuit(o.cuitRepresentada, "cuitRepresentada");
  }

  async getPersona(cuit: string): Promise<ConstanciaInscripcion> {
    soloCuit(cuit, "cuit");
    const r = await llamar(this.o, URLS.constanciaInscripcion[this.o.env], NS_A5, "getPersona_v2", `<idPersona>${cuit}</idPersona>`);
    const p = r["personaReturn"];
    if (!isNode(p)) throw new ArcaTransportError("Respuesta de getPersona_v2 sin personaReturn");
    const generales = p["datosGenerales"];
    const mono = p["datosMonotributo"];
    const errs = [...errores(p["errorConstancia"]), ...errores(p["errorRegimenGeneral"]), ...errores(p["errorMonotributo"])];
    if (!isNode(generales) && errs.some((e) => /no existe persona/i.test(e))) throw new ArcaPadronError("inexistente", errs.join(" | "));
    const cat = isNode(mono) ? mono["categoriaMonotributo"] : undefined;
    return {
      cuit: str(generales, "idPersona") ?? cuit,
      nombre: nombreDe(generales),
      tipoPersona: str(generales, "tipoPersona"),
      estadoClave: str(generales, "estadoClave"),
      domicilioFiscal: (isNode(generales) && domicilio(generales["domicilioFiscal"])) || undefined,
      impuestos: impuestos(p["datosRegimenGeneral"]),
      impuestosMonotributo: impuestos(mono),
      categoriaMonotributo: str(cat, "descripcionCategoria"),
      errores: errs,
    };
  }
}

/**
 * Condición frente al IVA (código de CondicionIVAReceptorId) que sugiere la constancia, o undefined si no alcanza para decirlo.
 * Del manual: 20 = MONOTRIBUTO y 30 = IVA. 32 (IVA EXENTO) y 34 (IVA NO ALCANZADO) NO están en el manual: son los códigos que
 * usan las bibliotecas conocidas; por eso también se mira la descripción. Es una sugerencia: quien factura la confirma.
 */
export function condicionIvaSugerida(c: Pick<ConstanciaInscripcion, "impuestos" | "impuestosMonotributo">): number | undefined {
  const activo = (i: ImpuestoInscripto) => !i.estado || i.estado === "AC";
  const general = c.impuestos.filter(activo);
  const tiene = (id: number, desc?: RegExp) => general.some((i) => i.id === id || (desc !== undefined && desc.test(i.descripcion ?? "")));
  if (c.impuestosMonotributo.filter(activo).some((i) => i.id === 20) || tiene(20)) return 6;
  if (tiene(32, /IVA\s+EXENTO/i)) return 4;
  if (tiene(34, /IVA\s+NO\s+ALCANZADO/i)) return 15;
  if (general.some((i) => i.id === 30)) return 1;
  return undefined;
}
