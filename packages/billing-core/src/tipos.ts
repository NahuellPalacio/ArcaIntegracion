import type { CaeResult, CodeMsg, ComprobanteConsultado, ComprobanteInput, ConstanciaInscripcion, PersonaPadron } from "@nahuellpalacio/arca";
import type { emisores, estadoComprobanteEnum } from "@nahuellpalacio/billing-db";
import type { PgTransaction } from "drizzle-orm/pg-core";

/** Transacción de Drizzle sin atarse a un driver (pg, PGlite...). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Tx = PgTransaction<any, any, any>;

export type EmisorFila = typeof emisores.$inferSelect;
export type EstadoComprobante = (typeof estadoComprobanteEnum.enumValues)[number];

/**
 * Lo que el orquestador necesita de ARCA. Se separa de `Wsfev1Client` para poder probar el flujo
 * sin red y porque cada emisor tiene su propio certificado y ticket.
 */
export interface ArcaGateway {
  ultimoAutorizado(ptoVta: number, tipo: number): Promise<number>;
  /** Puede lanzar ArcaUncertainResultError: en ese caso NO hay que reenviar, hay que conciliar. */
  solicitarCae(c: ComprobanteInput): Promise<CaeResult>;
  consultar(tipo: number, ptoVta: number, nro: number): Promise<ComprobanteConsultado | null>;
}

/** Consultas al padrón de ARCA con el certificado del emisor (cada una con su ticket de WSAA). */
export interface PadronGateway {
  /** Consulta a Padrón Alcance 13: nombre o razón social y domicilios. */
  persona(cuit: string): Promise<PersonaPadron>;
  /** Constancia de inscripción: impuestos inscriptos. */
  constancia(cuit: string): Promise<ConstanciaInscripcion>;
}

/** Dónde se guardan los PDF. En producción: S3/GCS; acá, memoria o disco. */
export interface AlmacenDocumentos {
  guardar(clave: string, datos: Buffer): Promise<void>;
  leer(clave: string): Promise<Buffer>;
}

export interface Contexto {
  /**
   * Ejecuta `fn` en una transacción con la institución fijada para RLS.
   * Producción: `(org, fn) => withOrg(db, org, fn)` con una conexión del rol `app_facturacion`.
   */
  transaccion<T>(org: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  gateway(emisor: EmisorFila): Promise<ArcaGateway> | ArcaGateway;
  /** Opcional: solo lo necesita `consultarPadron`. Producción: `crearFabricaPadron(...)`. */
  padron?(emisor: EmisorFila): Promise<PadronGateway> | PadronGateway;
  almacen: AlmacenDocumentos;
  ahora(): Date;
  /** Un intento ENVIANDO más viejo que esto se considera abandonado (proceso caído). Default 120 000 ms. */
  abandonoMs?: number;
  /** ARCA diciendo "no existe" no basta para descartar un intento incierto más reciente que esto. Default 0. */
  graciaConciliacionMs?: number;
  /** Cuántas veces se vuelve a consultar el último número si cambia mientras se reserva. Default 3. */
  maxPreflight?: number;
}

export interface ResultadoEmision {
  estado: EstadoComprobante;
  comprobanteId: string;
  numero?: number;
  cae?: string;
  /** YYYY-MM-DD */
  caeVencimiento?: string;
  observaciones?: CodeMsg[];
  errores?: CodeMsg[];
  /**
   * Por qué no terminó: ARCA_NO_DISPONIBLE · SECUENCIA_OCUPADA · EN_PROCESO · INTENTO_DESCARTADO ·
   * ERROR_TECNICO_ARCA · CONCILIACION_PREMATURA · REVISION_REQUERIDA ... (texto libre en `detalle`).
   */
  motivo?: string;
  detalle?: string;
  intentoId?: string;
  documento?: { estado: "DISPONIBLE" | "ERROR" | "PENDIENTE"; sha256?: string; error?: string };
}

export class ComprobanteInexistente extends Error {
  constructor(id: string) {
    super(`No existe el comprobante ${id}`);
    this.name = "ComprobanteInexistente";
  }
}
export class EmisorInexistente extends Error {
  constructor(id: string) {
    super(`No existe el emisor ${id} en esta institución`);
    this.name = "EmisorInexistente";
  }
}
export class ConflictoIdempotencia extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ConflictoIdempotencia";
  }
}
export class EstadoInvalido extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "EstadoInvalido";
  }
}
