import { customType, pgSchema, timestamp, uuid } from "drizzle-orm/pg-core";

/** Todo el modelo vive en el esquema "facturacion". pg-boss crea el suyo aparte ("pgboss"). */
export const fx = pgSchema("facturacion");

export const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

export const ambienteEnum = fx.enum("ambiente", ["homologacion", "produccion"]);

export const estadoComprobanteEnum = fx.enum("estado_comprobante", [
  "BORRADOR",
  "PENDIENTE",
  "ENVIANDO",
  "RESULTADO_INCIERTO",
  "AUTORIZADO",
  "RECHAZADO",
  "REVISION_REQUERIDA",
]);

export const estadoIntentoEnum = fx.enum("estado_intento", [
  "ENVIANDO",
  "AUTORIZADO",
  "RECHAZADO",
  "INCIERTO",
  "DESCARTADO",
]);

export const estadoDocumentoEnum = fx.enum("estado_documento", ["PENDIENTE", "DISPONIBLE", "ERROR"]);
export const estadoCredencialEnum = fx.enum("estado_credencial", ["activa", "reemplazada", "revocada"]);
export const estadoSolicitudEnum = fx.enum("estado_solicitud", ["activa", "completada", "cancelada"]);

/** Columna de inquilino: toda tabla con datos de una institución la lleva y queda bajo RLS. */
export const organizacionId = () => uuid("organizacion_id").notNull();
export const idPk = () => uuid("id").primaryKey().defaultRandom();
export const creadoEn = () => timestamp("creado_en", { withTimezone: true }).notNull().defaultNow();
