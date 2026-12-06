import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  date,
  foreignKey,
  integer,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { ambienteEnum, bytea, creadoEn, estadoCredencialEnum, fx, idPk, organizacionId } from "./common";

/** Un emisor = un CUIT de una institución en un ambiente de ARCA. */
export const emisores = fx.table(
  "emisores",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    cuit: char("cuit", { length: 11 }).notNull(),
    razonSocial: text("razon_social").notNull(),
    ambiente: ambienteEnum("ambiente").notNull(),
    activo: boolean("activo").notNull().default(true),
    /** Datos fiscales para la representación gráfica (PDF). ARCA no los devuelve: los informa la institución. */
    domicilioComercial: text("domicilio_comercial"),
    /** Texto tal como se imprime: "IVA Responsable Inscripto", "Responsable Monotributo", "IVA Sujeto Exento"... */
    condicionIva: text("condicion_iva"),
    ingresosBrutos: text("ingresos_brutos"),
    inicioActividades: date("inicio_actividades", { mode: "string" }),
    creadoEn: creadoEn(),
  },
  (t) => [
    // Un CUIT no puede ser de dos instituciones en el mismo ambiente: dos escritores romperían la numeración.
    unique("emisores_cuit_ambiente_uk").on(t.cuit, t.ambiente),
    // Destino de las claves foráneas compuestas (organizacion_id, id) de las tablas hijas.
    unique("emisores_org_id_uk").on(t.organizacionId, t.id),
    check("emisores_cuit_ck", sql`${t.cuit} ~ '^[0-9]{11}$'`),
  ],
);

/** Certificado y clave privada de ARCA. La clave se guarda cifrada (AES-256-GCM); nunca en claro. */
export const credencialesArca = fx.table(
  "credenciales_arca",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    emisorId: uuid("emisor_id").notNull(),
    certificadoPem: text("certificado_pem").notNull(),
    huellaSha256: char("huella_sha256", { length: 64 }).notNull(),
    venceEn: timestamp("vence_en", { withTimezone: true }).notNull(),
    claveCifrada: bytea("clave_cifrada").notNull(),
    claveIv: bytea("clave_iv").notNull(),
    claveTag: bytea("clave_tag").notNull(),
    claveVersion: smallint("clave_version").notNull(),
    estado: estadoCredencialEnum("estado").notNull().default("activa"),
    creadoEn: creadoEn(),
  },
  (t) => [
    foreignKey({
      name: "credenciales_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    uniqueIndex("credenciales_activa_uk").on(t.emisorId).where(sql`${t.estado} = 'activa'`),
  ],
);

/** Ticket de acceso de WSAA (dura 12 h), cifrado con la misma llave maestra. Una fila por emisor y servicio. */
export const ticketsAcceso = fx.table(
  "tickets_acceso",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    emisorId: uuid("emisor_id").notNull(),
    servicio: text("servicio").notNull().default("wsfe"),
    ticketCifrado: bytea("ticket_cifrado").notNull(),
    iv: bytea("iv").notNull(),
    tag: bytea("tag").notNull(),
    claveVersion: smallint("clave_version").notNull(),
    generadoEn: timestamp("generado_en", { withTimezone: true }).notNull(),
    venceEn: timestamp("vence_en", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "tickets_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("tickets_emisor_servicio_uk").on(t.emisorId, t.servicio),
  ],
);

export const puntosVenta = fx.table(
  "puntos_venta",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    emisorId: uuid("emisor_id").notNull(),
    numero: integer("numero").notNull(),
    descripcion: text("descripcion"),
    activo: boolean("activo").notNull().default(true),
    creadoEn: creadoEn(),
  },
  (t) => [
    foreignKey({
      name: "puntos_venta_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("puntos_venta_emisor_numero_uk").on(t.emisorId, t.numero),
    check("puntos_venta_numero_ck", sql`${t.numero} between 1 and 99999`),
  ],
);

/**
 * Una secuencia fiscal = emisor + punto de venta + tipo de comprobante. Guarda el último número que
 * ARCA confirmó y puede bloquearse ante una inconsistencia que requiere revisión humana.
 */
export const secuenciasFiscales = fx.table(
  "secuencias_fiscales",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    emisorId: uuid("emisor_id").notNull(),
    puntoVenta: integer("punto_venta").notNull(),
    tipoComprobante: smallint("tipo_comprobante").notNull(),
    ultimoNumeroAutorizado: integer("ultimo_numero_autorizado").notNull().default(0),
    bloqueada: boolean("bloqueada").notNull().default(false),
    motivoBloqueo: text("motivo_bloqueo"),
    actualizadoEn: timestamp("actualizado_en", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "secuencias_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("secuencias_uk").on(t.emisorId, t.puntoVenta, t.tipoComprobante),
    check("secuencias_ultimo_ck", sql`${t.ultimoNumeroAutorizado} >= 0`),
  ],
);
