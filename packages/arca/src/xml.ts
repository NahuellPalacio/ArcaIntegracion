import { XMLParser } from "fast-xml-parser";
import { ArcaSoapFault, ArcaTransportError, type CodeMsg } from "./errors";

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false, // todo queda como string: sin floats para importes ni números largos
  trimValues: true,
});

export type XmlNode = Record<string, unknown>;

export function parseXml(text: string): XmlNode {
  try {
    return parser.parse(text) as XmlNode;
  } catch (err) {
    throw new ArcaTransportError("Respuesta XML ilegible", err);
  }
}

export function esc(value: string | number): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null || v === "") return [];
  return Array.isArray(v) ? v : [v];
}

export function isNode(v: unknown): v is XmlNode {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(node: unknown, key: string): string | undefined {
  if (!isNode(node)) return undefined;
  const v = node[key];
  return v === undefined || v === null || isNode(v) || Array.isArray(v) ? undefined : String(v);
}

/** Devuelve el Body del sobre SOAP o lanza ArcaSoapFault si trae un Fault. */
export function soapBody(text: string): XmlNode {
  const doc = parseXml(text);
  const envelope = doc["Envelope"];
  const body = isNode(envelope) ? envelope["Body"] : undefined;
  if (!isNode(body)) throw new ArcaTransportError("Respuesta sin Envelope/Body SOAP");
  const fault = body["Fault"];
  if (isNode(fault)) {
    throw new ArcaSoapFault(str(fault, "faultcode") ?? "desconocido", str(fault, "faultstring") ?? "");
  }
  return body;
}

/** Recorre el árbol y junta cada objeto que tenga Code y Msg (Err, Evt, Obs, Observaciones...). */
export function collectCodeMsg(node: unknown): CodeMsg[] {
  const out: CodeMsg[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isNode(n)) return;
    if ("Code" in n && "Msg" in n) {
      out.push({ code: Number(n["Code"]), msg: String(n["Msg"] ?? "") });
      return;
    }
    Object.values(n).forEach(walk);
  };
  walk(node);
  return out;
}
