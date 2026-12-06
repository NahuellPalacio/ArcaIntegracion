import { toCents, fmtAmount, fmtRate } from "./amounts";
import { DOC_TIPOS_CON_DIGITO_VERIFICADOR, esCuitValido } from "./cuit";
import {
  ArcaBusinessError,
  ArcaSoapFault,
  ArcaTransportError,
  ArcaUncertainResultError,
  ArcaValidationError,
  INFRA_UNCERTAIN_CODES,
  type CodeMsg,
} from "./errors";
import { URLS, fetchTransport, type Environment, type Transport } from "./transport";
import { asArray, collectCodeMsg, esc, isNode, soapBody, str, type XmlNode } from "./xml";

const NS = "http://ar.gov.afip.dif.FEV1/";

export interface AuthData {
  token: string;
  sign: string;
}

export interface Wsfev1Options {
  env: Environment;
  /** CUIT del emisor (la institución), 11 dígitos. */
  cuit: string;
  /** Devuelve el ticket vigente; normalmente envuelve a ensureTicket(). */
  getAuth: () => Promise<AuthData>;
  transport?: Transport;
  timeoutMs?: number;
  /** Timeout específico de FECAESolicitar, que suele ser el más lento. */
  caeTimeoutMs?: number;
}

export interface AlicIva { id: number; baseImp: string; importe: string }
export interface TributoInput { id: number; desc?: string; baseImp: string; alic: string; importe: string }
export interface CbteAsoc { tipo: number; ptoVta: number; nro: number; cuit?: string; cbteFch?: string }
export interface Opcional { id: string; valor: string }

export interface ComprobanteInput {
  ptoVta: number;
  cbteTipo: number;
  /** 1 Productos, 2 Servicios, 3 Productos y Servicios */
  concepto: 1 | 2 | 3;
  docTipo: number;
  docNro: string;
  cbteNro: number;
  /** yyyymmdd */
  cbteFch?: string;
  impTotal: string;
  impTotConc: string;
  impNeto: string;
  impOpEx: string;
  impTrib: string;
  impIVA: string;
  fchServDesde?: string;
  fchServHasta?: string;
  fchVtoPago?: string;
  monId: string;
  monCotiz?: string;
  canMisMonExt?: "S" | "N";
  /** Obligatorio desde la v4.8 del manual (RG 5616). Ver getCondicionIvaReceptor(). */
  condicionIvaReceptorId: number;
  cbtesAsoc?: CbteAsoc[];
  tributos?: TributoInput[];
  iva?: AlicIva[];
  opcionales?: Opcional[];
}

export interface CaeResult {
  /** A aprobado, R rechazado, P parcial; null si ARCA respondió solo con <Errors> (nada se procesó). */
  resultado: "A" | "R" | "P" | null;
  cae?: string;
  caeFchVto?: string;
  cbteDesde?: string;
  cbteHasta?: string;
  cbteFch?: string;
  fchProceso?: string;
  observaciones: CodeMsg[];
  errors: CodeMsg[];
  events: CodeMsg[];
  /** true si ARCA devolvió un error de infraestructura (500/501/502): conciliar antes de reenviar. */
  uncertain: boolean;
}

export interface ComprobanteConsultado {
  concepto?: string;
  docTipo?: string;
  docNro?: string;
  cbteDesde?: string;
  cbteHasta?: string;
  cbteFch?: string;
  impTotal?: string;
  impTotConc?: string;
  impNeto?: string;
  impOpEx?: string;
  impTrib?: string;
  impIVA?: string;
  monId?: string;
  monCotiz?: string;
  resultado?: string;
  cae?: string;
  caeFchVto?: string;
  fchProceso?: string;
  observaciones: CodeMsg[];
  /** La respuesta REAL de homologación (2026-12-06) sí trae CondicionIVAReceptorId, aunque el manual 4.8 no lo documenta. */
  condicionIvaReceptorId?: string;
  raw: XmlNode;
}

/** Valida localmente lo que el manual exige y que es barato verificar antes de gastar un número fiscal. */
export function assertComprobante(c: ComprobanteInput): void {
  if (!Number.isInteger(c.cbteNro) || c.cbteNro < 1 || c.cbteNro > 99_999_999) {
    throw new ArcaValidationError("cbteNro fuera de rango 1-99999999");
  }
  if (!/^\d{1,11}$/.test(c.docNro)) throw new ArcaValidationError("docNro debe ser numérico de hasta 11 dígitos");
  // ARCA no valida el dígito verificador del receptor (en homologación aprobó un CUIT inválido sin observar nada): lo validamos acá.
  // El número no va en el mensaje: es un dato personal y el error termina en logs.
  if (DOC_TIPOS_CON_DIGITO_VERIFICADOR.has(c.docTipo) && !esCuitValido(c.docNro)) {
    throw new ArcaValidationError(`docNro con DocTipo ${c.docTipo} no es un CUIT/CUIL/CDI válido: debe tener 11 dígitos y el dígito verificador correcto`);
  }
  for (const a of c.cbtesAsoc ?? []) {
    if (a.cuit !== undefined && !esCuitValido(a.cuit)) {
      throw new ArcaValidationError("el CUIT del comprobante asociado no es válido: debe tener 11 dígitos y el dígito verificador correcto");
    }
  }
  if (c.cbteFch && !/^\d{8}$/.test(c.cbteFch)) throw new ArcaValidationError("cbteFch debe ser yyyymmdd");
  if (!Number.isInteger(c.condicionIvaReceptorId)) {
    throw new ArcaValidationError("condicionIvaReceptorId es obligatorio (manual 4.8, RG 5616)");
  }
  if (c.concepto !== 1 && (!c.fchServDesde || !c.fchServHasta || !c.fchVtoPago)) {
    throw new ArcaValidationError("Concepto 2 o 3 requiere fchServDesde, fchServHasta y fchVtoPago");
  }
  if (c.monId === "PES" && c.canMisMonExt === "S") {
    throw new ArcaValidationError("canMisMonExt no corresponde con MonId=PES");
  }

  const sumIva = (c.iva ?? []).reduce((a, i) => a + toCents(i.importe, "iva.importe"), 0n);
  const sumTrib = (c.tributos ?? []).reduce((a, t) => a + toCents(t.importe, "tributo.importe"), 0n);
  if (sumIva !== toCents(c.impIVA, "impIVA")) throw new ArcaValidationError("impIVA no coincide con la suma de las alícuotas");
  if (sumTrib !== toCents(c.impTrib, "impTrib")) throw new ArcaValidationError("impTrib no coincide con la suma de los tributos");

  const total =
    toCents(c.impTotConc, "impTotConc") +
    toCents(c.impNeto, "impNeto") +
    toCents(c.impOpEx, "impOpEx") +
    sumIva +
    sumTrib;
  if (total !== toCents(c.impTotal, "impTotal")) {
    throw new ArcaValidationError("impTotal debe ser impTotConc + impNeto + impOpEx + IVA + tributos");
  }
}

const tag = (name: string, value: string | number | undefined) =>
  value === undefined ? "" : `<ar:${name}>${esc(value)}</ar:${name}>`;

/** Arma el FECAEDetRequest respetando el orden de elementos del manual 4.8 (el servicio valida la secuencia). */
export function buildDetRequest(c: ComprobanteInput): string {
  const cbtesAsoc = c.cbtesAsoc?.length
    ? `<ar:CbtesAsoc>${c.cbtesAsoc
        .map(
          (a) =>
            `<ar:CbteAsoc>${tag("Tipo", a.tipo)}${tag("PtoVta", a.ptoVta)}${tag("Nro", a.nro)}${tag("Cuit", a.cuit)}${tag("CbteFch", a.cbteFch)}</ar:CbteAsoc>`,
        )
        .join("")}</ar:CbtesAsoc>`
    : "";
  const tributos = c.tributos?.length
    ? `<ar:Tributos>${c.tributos
        .map(
          (t) =>
            `<ar:Tributo>${tag("Id", t.id)}${tag("Desc", t.desc)}${tag("BaseImp", fmtAmount(t.baseImp, "tributo.baseImp"))}${tag("Alic", fmtAmount(t.alic, "tributo.alic"))}${tag("Importe", fmtAmount(t.importe, "tributo.importe"))}</ar:Tributo>`,
        )
        .join("")}</ar:Tributos>`
    : "";
  const iva = c.iva?.length
    ? `<ar:Iva>${c.iva
        .map(
          (i) =>
            `<ar:AlicIva>${tag("Id", i.id)}${tag("BaseImp", fmtAmount(i.baseImp, "iva.baseImp"))}${tag("Importe", fmtAmount(i.importe, "iva.importe"))}</ar:AlicIva>`,
        )
        .join("")}</ar:Iva>`
    : "";
  const opcionales = c.opcionales?.length
    ? `<ar:Opcionales>${c.opcionales.map((o) => `<ar:Opcional>${tag("Id", o.id)}${tag("Valor", o.valor)}</ar:Opcional>`).join("")}</ar:Opcionales>`
    : "";

  return (
    `<ar:FECAEDetRequest>` +
    tag("Concepto", c.concepto) +
    tag("DocTipo", c.docTipo) +
    tag("DocNro", c.docNro) +
    tag("CbteDesde", c.cbteNro) +
    tag("CbteHasta", c.cbteNro) +
    tag("CbteFch", c.cbteFch) +
    tag("ImpTotal", fmtAmount(c.impTotal, "impTotal")) +
    tag("ImpTotConc", fmtAmount(c.impTotConc, "impTotConc")) +
    tag("ImpNeto", fmtAmount(c.impNeto, "impNeto")) +
    tag("ImpOpEx", fmtAmount(c.impOpEx, "impOpEx")) +
    tag("ImpTrib", fmtAmount(c.impTrib, "impTrib")) +
    tag("ImpIVA", fmtAmount(c.impIVA, "impIVA")) +
    tag("FchServDesde", c.fchServDesde) +
    tag("FchServHasta", c.fchServHasta) +
    tag("FchVtoPago", c.fchVtoPago) +
    tag("MonId", c.monId) +
    tag("MonCotiz", c.monCotiz === undefined ? undefined : fmtRate(c.monCotiz, "monCotiz")) +
    tag("CanMisMonExt", c.canMisMonExt) +
    tag("CondicionIVAReceptorId", c.condicionIvaReceptorId) +
    cbtesAsoc +
    tributos +
    iva +
    opcionales +
    `</ar:FECAEDetRequest>`
  );
}

export class Wsfev1Client {
  constructor(private readonly o: Wsfev1Options) {
    if (!/^\d{11}$/.test(o.cuit)) throw new ArcaValidationError("cuit debe tener 11 dígitos");
  }

  private async call(method: string, inner: string, opts: { auth?: boolean; timeoutMs?: number } = {}): Promise<XmlNode> {
    const auth = opts.auth === false ? "" : await this.authXml();
    const body =
      `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${NS}">` +
      `<soapenv:Header/><soapenv:Body><ar:${method}>${auth}${inner}</ar:${method}></soapenv:Body></soapenv:Envelope>`;
    const res = await (this.o.transport ?? fetchTransport)({
      url: URLS.wsfev1[this.o.env],
      body,
      soapAction: `${NS}${method}`,
      timeoutMs: opts.timeoutMs ?? this.o.timeoutMs ?? 30_000,
    });
    const b = soapBody(res.text);
    const result = b[`${method}Response`];
    const node = isNode(result) ? result[`${method}Result`] : undefined;
    if (!isNode(node)) throw new ArcaTransportError(`Respuesta de ${method} sin ${method}Result`);
    return node;
  }

  private async authXml(): Promise<string> {
    const a = await this.o.getAuth();
    return `<ar:Auth><ar:Token>${esc(a.token)}</ar:Token><ar:Sign>${esc(a.sign)}</ar:Sign><ar:Cuit>${this.o.cuit}</ar:Cuit></ar:Auth>`;
  }

  private throwIfErrors(node: XmlNode): void {
    const errors = collectCodeMsg(node["Errors"]);
    if (errors.length) throw new ArcaBusinessError(errors);
  }

  async feDummy(): Promise<{ appServer?: string; dbServer?: string; authServer?: string }> {
    const r = await this.call("FEDummy", "", { auth: false });
    return { appServer: str(r, "AppServer"), dbServer: str(r, "DbServer"), authServer: str(r, "AuthServer") };
  }

  async compUltimoAutorizado(ptoVta: number, cbteTipo: number): Promise<number> {
    const r = await this.call("FECompUltimoAutorizado", `${tag("PtoVta", ptoVta)}${tag("CbteTipo", cbteTipo)}`);
    this.throwIfErrors(r);
    const n = str(r, "CbteNro");
    if (n === undefined) throw new ArcaTransportError("FECompUltimoAutorizado sin CbteNro");
    return Number(n);
  }

  /** Devuelve null si ARCA no tiene ese comprobante (código 602). */
  async compConsultar(cbteTipo: number, ptoVta: number, cbteNro: number): Promise<ComprobanteConsultado | null> {
    const r = await this.call(
      "FECompConsultar",
      `<ar:FeCompConsReq>${tag("CbteTipo", cbteTipo)}${tag("CbteNro", cbteNro)}${tag("PtoVta", ptoVta)}</ar:FeCompConsReq>`,
    );
    const errors = collectCodeMsg(r["Errors"]);
    if (errors.length) {
      if (errors.every((e) => e.code === 602)) return null;
      throw new ArcaBusinessError(errors);
    }
    const g = r["ResultGet"];
    if (!isNode(g)) return null;
    return {
      concepto: str(g, "Concepto"),
      docTipo: str(g, "DocTipo"),
      docNro: str(g, "DocNro"),
      cbteDesde: str(g, "CbteDesde"),
      cbteHasta: str(g, "CbteHasta"),
      cbteFch: str(g, "CbteFch"),
      impTotal: str(g, "ImpTotal"),
      impTotConc: str(g, "ImpTotConc"),
      impNeto: str(g, "ImpNeto"),
      impOpEx: str(g, "ImpOpEx"),
      impTrib: str(g, "ImpTrib"),
      impIVA: str(g, "ImpIVA"),
      monId: str(g, "MonId"),
      monCotiz: str(g, "MonCotiz"),
      condicionIvaReceptorId: str(g, "CondicionIVAReceptorId"),
      resultado: str(g, "Resultado"),
      cae: str(g, "CodAutorizacion"),
      caeFchVto: str(g, "FchVto"),
      fchProceso: str(g, "FchProceso"),
      observaciones: collectCodeMsg(g["Observaciones"]),
      raw: g,
    };
  }

  /**
   * Solicita CAE para UN comprobante (un request por comprobante).
   * Lanza ArcaUncertainResultError si hubo timeout, caída o respuesta ilegible después de enviar:
   * en ese caso hay que conciliar con compConsultar() antes de reenviar.
   */
  async caeSolicitar(c: ComprobanteInput): Promise<CaeResult> {
    assertComprobante(c);
    const inner =
      `<ar:FeCAEReq><ar:FeCabReq>${tag("CantReg", 1)}${tag("PtoVta", c.ptoVta)}${tag("CbteTipo", c.cbteTipo)}</ar:FeCabReq>` +
      `<ar:FeDetReq>${buildDetRequest(c)}</ar:FeDetReq></ar:FeCAEReq>`;

    let node: XmlNode;
    try {
      node = await this.call("FECAESolicitar", inner, { timeoutMs: this.o.caeTimeoutMs ?? this.o.timeoutMs ?? 60_000 });
    } catch (err) {
      if (err instanceof ArcaTransportError) {
        throw new ArcaUncertainResultError("Resultado incierto: FECAESolicitar sin respuesta utilizable", err);
      }
      if (err instanceof ArcaSoapFault) {
        // Un Fault no prueba que ARCA no haya procesado el pedido.
        throw new ArcaUncertainResultError(`Resultado incierto: SOAP Fault ${err.message}`, err);
      }
      throw err;
    }
    return parseCaeResult(node);
  }

  // Catálogos
  private async list(method: string, inner = ""): Promise<Record<string, string>[]> {
    const r = await this.call(method, inner);
    // 602 "Sin Resultados" es la respuesta REAL de ARCA a un catálogo vacío (p. ej. un CUIT sin puntos de venta
    // para web services): no es un error, es una lista vacía. Capturado de homologación.
    const errors = collectCodeMsg(r["Errors"]);
    if (errors.length > 0 && errors.every((e) => e.code === 602)) return [];
    this.throwIfErrors(r);
    const rg = r["ResultGet"];
    if (!isNode(rg)) return [];
    const [first] = Object.values(rg);
    return asArray(first).filter(isNode).map(flat);
  }
  getPtosVenta() { return this.list("FEParamGetPtosVenta"); }
  getTiposCbte() { return this.list("FEParamGetTiposCbte"); }
  getTiposDoc() { return this.list("FEParamGetTiposDoc"); }
  getTiposIva() { return this.list("FEParamGetTiposIva"); }
  getTiposMonedas() { return this.list("FEParamGetTiposMonedas"); }
  getTiposTributos() { return this.list("FEParamGetTiposTributos"); }
  getTiposConcepto() { return this.list("FEParamGetTiposConcepto"); }
  /** Combinaciones permitidas de condición IVA del receptor por clase de comprobante (A, ALEY, B, C, 49). */
  getCondicionIvaReceptor(claseCmp?: "A" | "ALEY" | "B" | "C" | "49") {
    return this.list("FEParamGetCondicionIvaReceptor", claseCmp ? `<ar:ClaseCmp>${claseCmp}</ar:ClaseCmp>` : "");
  }
}

function flat(n: XmlNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(n)) if (!isNode(v) && !Array.isArray(v)) out[k] = String(v);
  return out;
}

export function parseCaeResult(node: XmlNode): CaeResult {
  const errors = collectCodeMsg(node["Errors"]);
  const events = collectCodeMsg(node["Events"]);
  const cab = isNode(node["FeCabResp"]) ? node["FeCabResp"] : undefined;
  const detWrap = isNode(node["FeDetResp"]) ? node["FeDetResp"] : undefined;
  const det = asArray(detWrap?.["FECAEDetResponse"]).find(isNode);

  const cabRes = str(cab, "Resultado");
  const detRes = str(det, "Resultado");
  const resultado = ((detRes ?? cabRes) as "A" | "R" | "P" | undefined) ?? null;

  const uncertain = errors.some((e) => INFRA_UNCERTAIN_CODES.has(e.code)) && resultado === null;

  return {
    resultado,
    cae: str(det, "CAE") || undefined,
    caeFchVto: str(det, "CAEFchVto") || undefined,
    cbteDesde: str(det, "CbteDesde"),
    cbteHasta: str(det, "CbteHasta"),
    cbteFch: str(det, "CbteFch"),
    fchProceso: str(cab, "FchProceso"),
    observaciones: collectCodeMsg(det?.["Obs"] ?? det?.["Observaciones"]),
    errors,
    events,
    uncertain,
  };
}
