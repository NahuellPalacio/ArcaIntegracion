import {
  Wsfev1Client,
  login,
  type ComprobanteInput,
  type Ticket,
} from "@nahuellpalacio/arca";
import { ArcaSim, TIPO_POR_ID, crearCertificadoPrueba, type CondicionEmisor, type EmisorSim } from "../src";

export const CUIT = "30000000007";
/** 12:00 hora argentina del 4/12/2026. */
export const HOY = new Date("2026-12-04T15:00:00Z");

export interface Entorno {
  sim: ArcaSim;
  reloj: { ahora: Date };
  cert: ReturnType<typeof crearCertificadoPrueba>;
  emisor: EmisorSim;
  ticket: Ticket;
  wsfe: Wsfev1Client;
  /** Un cliente nuevo con otros timeouts (mismo ticket). */
  cliente: (extra?: { caeTimeoutMs?: number; timeoutMs?: number }) => Wsfev1Client;
}

/** Certificados de prueba: generar una clave RSA cuesta, se reutiliza una por CUIT. */
const certs = new Map<string, ReturnType<typeof crearCertificadoPrueba>>();
export const certDe = (cuit: string) => {
  let c = certs.get(cuit);
  if (!c) certs.set(cuit, (c = crearCertificadoPrueba({ cuit })));
  return c;
};

export async function entorno(condicion: CondicionEmisor = "RI", cuit = CUIT): Promise<Entorno> {
  const reloj = { ahora: new Date(HOY) };
  const sim = new ArcaSim({ ahora: () => reloj.ahora });
  const cert = certDe(cuit);
  const emisor: EmisorSim = { cuit, condicion, ptosVenta: [1, 2], certPem: cert.certPem };
  sim.registrarEmisor(emisor);
  const ticket = await login({ env: "homologacion", ...cert, transport: sim.transport, now: reloj.ahora });
  const cliente = (extra: { caeTimeoutMs?: number; timeoutMs?: number } = {}) =>
    new Wsfev1Client({
      env: "homologacion",
      cuit,
      getAuth: async () => ({ token: ticket.token, sign: ticket.sign }),
      transport: sim.transport,
      ...extra,
    });
  return { sim, reloj, cert, emisor, ticket, wsfe: cliente(), cliente };
}

/** Factura equivalente que referencia una nota de crédito/débito del mismo grupo. */
export const FACTURA_DEL_GRUPO: Record<string, number> = { A: 1, B: 6, C: 11, "A-LEY": 51, "FCE-A": 201, "FCE-B": 206, "FCE-C": 211 };
export const facturaDe = (tipo: number): number => {
  const t = TIPO_POR_ID.get(tipo)!;
  return FACTURA_DEL_GRUPO[`${t.fce ? "FCE-" : ""}${t.clase}${t.leyenda ? "-LEY" : ""}`]!;
};

/** Un comprobante válido para el tipo dado (lo que el sistema real arma desde la base). */
export function solicitud(tipo: number, nro: number, over: Partial<ComprobanteInput> = {}): ComprobanteInput {
  const t = TIPO_POR_ID.get(tipo)!;
  const base: ComprobanteInput = {
    ptoVta: 1,
    cbteTipo: tipo,
    concepto: 1,
    docTipo: 99,
    docNro: "0",
    cbteNro: nro,
    impTotal: "1000.00",
    impTotConc: "0.00",
    impNeto: "1000.00",
    impOpEx: "0.00",
    impTrib: "0.00",
    impIVA: "0.00",
    monId: "PES",
    monCotiz: "1",
    condicionIvaReceptorId: 5,
  };
  if (t.clase === "A") {
    base.docTipo = 80;
    base.docNro = "20000000001";
    base.condicionIvaReceptorId = 1;
  }
  if (t.clase !== "C") {
    base.impTotal = "1210.00";
    base.impIVA = "210.00";
    base.iva = [{ id: 5, baseImp: "1000.00", importe: "210.00" }];
  }
  if (t.fce && t.nota === "F") base.opcionales = [{ id: "2101", valor: "0170099220000067797370" }];
  if (t.nota === "NC" || t.nota === "ND") base.cbtesAsoc = [{ tipo: facturaDe(tipo), ptoVta: 1, nro: 1 }];
  return { ...base, ...over };
}
