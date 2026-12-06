import { sql } from "drizzle-orm";
import {
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { creadoEn, estadoComprobanteEnum, fx, idPk, organizacionId } from "./common";
import { emisores } from "./emisor";

const importe = (name: string) => numeric(name, { precision: 15, scale: 2 }).notNull();

/**
 * El comprobante que se va a autorizar (o ya se autorizó). `payload_congelado` guarda la versión exacta
 * que se envía, con el detalle comercial; las columnas fiscales se copian para poder validarlas con CHECK.
 * Una vez AUTORIZADO nada fiscal puede cambiar (trigger en la migración 0001).
 */
export const comprobantes = fx.table(
  "comprobantes",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    emisorId: uuid("emisor_id").notNull(),
    puntoVenta: integer("punto_venta").notNull(),
    tipoComprobante: smallint("tipo_comprobante").notNull(),
    /** 1 productos, 2 servicios, 3 productos y servicios */
    concepto: smallint("concepto").notNull(),
    estado: estadoComprobanteEnum("estado").notNull().default("BORRADOR"),
    /** Una corrección tras un rechazo es un comprobante nuevo que apunta al original. */
    versionNumero: integer("version_numero").notNull().default(1),
    origenId: uuid("origen_id"),
    referenciaComercial: text("referencia_comercial"),

    docTipo: smallint("doc_tipo").notNull(),
    docNro: varchar("doc_nro", { length: 11 }).notNull(),
    receptorNombre: text("receptor_nombre"),
    /** Obligatorio desde el manual WSFEv1 4.8 (RG 5616). */
    condicionIvaReceptorId: smallint("condicion_iva_receptor_id").notNull(),

    fechaComprobante: date("fecha_comprobante", { mode: "string" }).notNull(),
    fechaServicioDesde: date("fecha_servicio_desde", { mode: "string" }),
    fechaServicioHasta: date("fecha_servicio_hasta", { mode: "string" }),
    fechaVtoPago: date("fecha_vto_pago", { mode: "string" }),

    moneda: char("moneda", { length: 3 }).notNull().default("PES"),
    cotizacion: numeric("cotizacion", { precision: 10, scale: 6 }).notNull().default("1"),

    impTotal: importe("imp_total"),
    impTotConc: importe("imp_tot_conc"),
    impNeto: importe("imp_neto"),
    impOpEx: importe("imp_op_ex"),
    impTrib: importe("imp_trib"),
    impIva: importe("imp_iva"),

    payloadCongelado: jsonb("payload_congelado").notNull(),
    hashContenido: char("hash_contenido", { length: 64 }).notNull(),

    creadoPor: uuid("creado_por").notNull(),
    creadoEn: creadoEn(),
    actualizadoEn: timestamp("actualizado_en", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "comprobantes_emisor_fk",
      columns: [t.organizacionId, t.emisorId],
      foreignColumns: [emisores.organizacionId, emisores.id],
    }),
    unique("comprobantes_org_id_uk").on(t.organizacionId, t.id),
    index("comprobantes_secuencia_idx").on(t.emisorId, t.puntoVenta, t.tipoComprobante, t.estado),
    index("comprobantes_referencia_idx").on(t.organizacionId, t.referenciaComercial),
    check("comprobantes_concepto_ck", sql`${t.concepto} in (1, 2, 3)`),
    check("comprobantes_doc_nro_ck", sql`${t.docNro} ~ '^[0-9]{1,11}$'`),
    check(
      "comprobantes_importes_ck",
      sql`${t.impTotal} >= 0 and ${t.impTotConc} >= 0 and ${t.impNeto} >= 0 and ${t.impOpEx} >= 0 and ${t.impTrib} >= 0 and ${t.impIva} >= 0`,
    ),
    // Regla del manual: ImpTotal = no gravado + exento + neto gravado + IVA + tributos. Con numeric no hay redondeo oculto.
    check(
      "comprobantes_total_ck",
      sql`${t.impTotal} = ${t.impTotConc} + ${t.impNeto} + ${t.impOpEx} + ${t.impIva} + ${t.impTrib}`,
    ),
    check(
      "comprobantes_servicio_ck",
      sql`${t.concepto} = 1 or (${t.fechaServicioDesde} is not null and ${t.fechaServicioHasta} is not null and ${t.fechaVtoPago} is not null)`,
    ),
    check("comprobantes_moneda_ck", sql`${t.moneda} <> 'PES' or ${t.cotizacion} = 1`),
  ],
);

/** Líneas comerciales: viven acá y en el PDF; WSFEv1 no recibe detalle de ítems. */
export const comprobanteLineas = fx.table(
  "comprobante_lineas",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    orden: integer("orden").notNull(),
    descripcion: text("descripcion").notNull(),
    cantidad: numeric("cantidad", { precision: 14, scale: 4 }).notNull(),
    precioUnitario: numeric("precio_unitario", { precision: 15, scale: 4 }).notNull(),
    alicuotaIvaId: smallint("alicuota_iva_id"),
    importe: importe("importe"),
  },
  (t) => [
    foreignKey({
      name: "lineas_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }).onDelete("cascade"),
    unique("lineas_orden_uk").on(t.comprobanteId, t.orden),
  ],
);

/** Alícuotas de IVA tal como se envían (Iva/AlicIva). */
export const comprobanteIva = fx.table(
  "comprobante_iva",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    alicuotaId: smallint("alicuota_id").notNull(),
    baseImp: importe("base_imp"),
    importe: importe("importe"),
  },
  (t) => [
    foreignKey({
      name: "iva_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }).onDelete("cascade"),
    unique("iva_alicuota_uk").on(t.comprobanteId, t.alicuotaId),
  ],
);

export const comprobanteTributos = fx.table(
  "comprobante_tributos",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    tributoId: smallint("tributo_id").notNull(),
    descripcion: text("descripcion"),
    baseImp: importe("base_imp"),
    alicuota: numeric("alicuota", { precision: 6, scale: 2 }).notNull(),
    importe: importe("importe"),
  },
  (t) => [
    foreignKey({
      name: "tributos_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }).onDelete("cascade"),
  ],
);

/** Comprobantes asociados (obligatorio en notas de crédito y débito). */
export const comprobanteAsociados = fx.table(
  "comprobante_asociados",
  {
    id: idPk(),
    organizacionId: organizacionId(),
    comprobanteId: uuid("comprobante_id").notNull(),
    tipo: smallint("tipo").notNull(),
    puntoVenta: integer("punto_venta").notNull(),
    numero: integer("numero").notNull(),
    cuit: char("cuit", { length: 11 }),
    fecha: date("fecha", { mode: "string" }),
  },
  (t) => [
    foreignKey({
      name: "asociados_comprobante_fk",
      columns: [t.organizacionId, t.comprobanteId],
      foreignColumns: [comprobantes.organizacionId, comprobantes.id],
    }).onDelete("cascade"),
  ],
);
