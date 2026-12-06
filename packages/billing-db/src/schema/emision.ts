import { sql } from "drizzle-orm";
import {
  bigint,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  ambienteEnum,
  creadoEn,
  estadoDocumentoEnum,
  estadoIntentoEnum,
  estadoSolicitudEnum,
  fx,
  idPk,
  organizacionId,
} from "./common";
import { comprobantes } from "./comprobantes";
import { emisores } from "./emisor";

/** Pedido de emisión con su clave de idempotencia. La clave es única por emisor; el contenido queda atado por hash. */
export const solicitudesEmision = fx.table(
  "solicitudes_emision",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    emisorId: uuid("emisor_id").notNull(),
    claveIdempotencia: text("clave_idempotencia").notNull(),
    hashContenido: char("hash_contenido", { length: 64 }).notNull(),
    solicitadoPor: uuid("solicitado_por").notNull(),
    estado: estadoSolicitudEnum("estado").notNull().default("activa"),
    creadoEn: creadoEn(),
  },
  (t) => [
    foreignKey({
      name: "solicitudes_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }),
    foreignKey({
      name: "solicitudes_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("solicitudes_org_id_uk").on(t.organizacionId, t.id),
    unique("solicitudes_idempotencia_uk").on(t.emisorId, t.claveIdempotencia),
    // Un comprobante interno no puede tener dos emisiones activas, aunque lleguen con claves distintas.
    uniqueIndex("solicitudes_una_activa_uk").on(t.comprobanteId).where(sql`${t.estado} = 'activa'`),
    check("solicitudes_clave_ck", sql`char_length(${t.claveIdempotencia}) between 1 and 255`),
  ],
);

/**
 * Cada envío a ARCA. El número candidato y el intento se guardan ANTES de enviar. El índice parcial
 * garantiza un solo intento abierto (ENVIANDO o INCIERTO) por secuencia: un escritor a la vez.
 */
export const intentosFiscales = fx.table(
  "intentos_fiscales",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    solicitudId: uuid("solicitud_id").notNull(),
    emisorId: uuid("emisor_id").notNull(),
    puntoVenta: integer("punto_venta").notNull(),
    tipoComprobante: smallint("tipo_comprobante").notNull(),
    numeroCandidato: integer("numero_candidato").notNull(),
    numeroIntento: integer("numero_intento").notNull(),
    estado: estadoIntentoEnum("estado").notNull().default("ENVIANDO"),
    /** Sin Token ni Sign. */
    payloadEnviado: jsonb("payload_enviado").notNull(),
    respuesta: jsonb("respuesta"),
    errores: jsonb("errores").notNull().default(sql`'[]'::jsonb`),
    observaciones: jsonb("observaciones").notNull().default(sql`'[]'::jsonb`),
    correlacion: text("correlacion"),
    iniciadoEn: timestamp("iniciado_en", { withTimezone: true }).notNull().defaultNow(),
    finalizadoEn: timestamp("finalizado_en", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "intentos_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }),
    foreignKey({
      name: "intentos_solicitud_fk",
      columns: [t.organizacionId, t.solicitudId],
      foreignColumns: [solicitudesEmision.organizacionId, solicitudesEmision.id],
    }),
    foreignKey({
      name: "intentos_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("intentos_org_id_uk").on(t.organizacionId, t.id),
    unique("intentos_numero_intento_uk").on(t.comprobanteId, t.numeroIntento),
    uniqueIndex("intentos_secuencia_abierta_uk")
      .on(t.emisorId, t.puntoVenta, t.tipoComprobante)
      .where(sql`${t.estado} in ('ENVIANDO', 'INCIERTO')`),
    index("intentos_comprobante_idx").on(t.comprobanteId),
  ],
);

/**
 * Autorización de ARCA. Solo se agrega: no se modifica ni se borra (trigger). La identidad fiscal
 * completa (emisor + punto de venta + tipo + número) es única, así que un número no se autoriza dos veces.
 */
export const autorizaciones = fx.table(
  "autorizaciones",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    intentoId: uuid("intento_id").notNull(),
    emisorId: uuid("emisor_id").notNull(),
    puntoVenta: integer("punto_venta").notNull(),
    tipoComprobante: smallint("tipo_comprobante").notNull(),
    numero: integer("numero").notNull(),
    cae: char("cae", { length: 14 }).notNull(),
    caeVencimiento: date("cae_vencimiento", { mode: "string" }).notNull(),
    resultado: char("resultado", { length: 1 }).notNull(),
    fechaProceso: timestamp("fecha_proceso", { withTimezone: true }),
    /** Una autorización con observaciones sigue siendo una autorización. */
    observaciones: jsonb("observaciones").notNull().default(sql`'[]'::jsonb`),
    respuestaCruda: jsonb("respuesta_cruda"),
    creadoEn: creadoEn(),
  },
  (t) => [
    foreignKey({
      name: "autorizaciones_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }),
    foreignKey({
      name: "autorizaciones_intento_fk",
      columns: [t.organizacionId, t.intentoId],
      foreignColumns: [intentosFiscales.organizacionId, intentosFiscales.id],
    }),
    foreignKey({
      name: "autorizaciones_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("autorizaciones_comprobante_uk").on(t.comprobanteId),
    unique("autorizaciones_intento_uk").on(t.intentoId),
    unique("autorizaciones_identidad_uk").on(t.emisorId, t.puntoVenta, t.tipoComprobante, t.numero),
    check("autorizaciones_resultado_ck", sql`${t.resultado} = 'A'`),
    check("autorizaciones_cae_ck", sql`${t.cae} ~ '^[0-9]{14}$'`),
  ],
);

/** PDF y QR. Se regeneran desde la autorización sin volver a facturar. */
export const documentosComprobante = fx.table(
  "documentos_comprobante",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    tipo: text("tipo").notNull().default("pdf"),
    estado: estadoDocumentoEnum("estado").notNull().default("PENDIENTE"),
    versionPlantilla: text("version_plantilla"),
    claveAlmacenamiento: text("clave_almacenamiento"),
    sha256: char("sha256", { length: 64 }),
    error: text("error"),
    creadoEn: creadoEn(),
    actualizadoEn: timestamp("actualizado_en", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "documentos_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }),
    unique("documentos_tipo_uk").on(t.comprobanteId, t.tipo),
  ],
);

/** Bitácora de solo agregado: cada cambio de estado, intento y conciliación deja una fila. */
export const eventosComprobante = fx.table(
  "eventos_comprobante",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    tipo: text("tipo").notNull(),
    detalle: jsonb("detalle").notNull().default(sql`'{}'::jsonb`),
    actor: uuid("actor"),
    creadoEn: creadoEn(),
  },
  (t) => [
    foreignKey({
      name: "eventos_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }),
    index("eventos_comprobante_idx").on(t.comprobanteId, t.creadoEn),
  ],
);

/** Catálogos de ARCA (condición IVA del receptor, tipos de comprobante, monedas...). Datos públicos: sin RLS. */
export const catalogosArca = fx.table(
  "catalogos_arca",
  {
    ambiente: ambienteEnum("ambiente").notNull(),
    catalogo: text("catalogo").notNull(),
    codigo: text("codigo").notNull(),
    descripcion: text("descripcion").notNull(),
    extra: jsonb("extra").notNull().default(sql`'{}'::jsonb`),
    actualizadoEn: timestamp("actualizado_en", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ambiente, t.catalogo, t.codigo] })],
);
