CREATE SCHEMA "facturacion";
--> statement-breakpoint
CREATE TYPE "facturacion"."ambiente" AS ENUM('homologacion', 'produccion');--> statement-breakpoint
CREATE TYPE "facturacion"."estado_comprobante" AS ENUM('BORRADOR', 'PENDIENTE', 'ENVIANDO', 'RESULTADO_INCIERTO', 'AUTORIZADO', 'RECHAZADO', 'REVISION_REQUERIDA');--> statement-breakpoint
CREATE TYPE "facturacion"."estado_credencial" AS ENUM('activa', 'reemplazada', 'revocada');--> statement-breakpoint
CREATE TYPE "facturacion"."estado_documento" AS ENUM('PENDIENTE', 'DISPONIBLE', 'ERROR');--> statement-breakpoint
CREATE TYPE "facturacion"."estado_intento" AS ENUM('ENVIANDO', 'AUTORIZADO', 'RECHAZADO', 'INCIERTO', 'DESCARTADO');--> statement-breakpoint
CREATE TYPE "facturacion"."estado_solicitud" AS ENUM('activa', 'completada', 'cancelada');--> statement-breakpoint
CREATE TABLE "facturacion"."credenciales_arca" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"certificado_pem" text NOT NULL,
	"huella_sha256" char(64) NOT NULL,
	"vence_en" timestamp with time zone NOT NULL,
	"clave_cifrada" "bytea" NOT NULL,
	"clave_iv" "bytea" NOT NULL,
	"clave_tag" "bytea" NOT NULL,
	"clave_version" smallint NOT NULL,
	"estado" "facturacion"."estado_credencial" DEFAULT 'activa' NOT NULL,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facturacion"."emisores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"cuit" char(11) NOT NULL,
	"razon_social" text NOT NULL,
	"ambiente" "facturacion"."ambiente" NOT NULL,
	"activo" boolean DEFAULT true NOT NULL,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emisores_cuit_ambiente_uk" UNIQUE("cuit","ambiente"),
	CONSTRAINT "emisores_org_id_uk" UNIQUE("organizacion_id","id"),
	CONSTRAINT "emisores_cuit_ck" CHECK ("facturacion"."emisores"."cuit" ~ '^[0-9]{11}$')
);
--> statement-breakpoint
CREATE TABLE "facturacion"."puntos_venta" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"numero" integer NOT NULL,
	"descripcion" text,
	"activo" boolean DEFAULT true NOT NULL,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "puntos_venta_emisor_numero_uk" UNIQUE("emisor_id","numero"),
	CONSTRAINT "puntos_venta_numero_ck" CHECK ("facturacion"."puntos_venta"."numero" between 1 and 99999)
);
--> statement-breakpoint
CREATE TABLE "facturacion"."secuencias_fiscales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"punto_venta" integer NOT NULL,
	"tipo_comprobante" smallint NOT NULL,
	"ultimo_numero_autorizado" integer DEFAULT 0 NOT NULL,
	"bloqueada" boolean DEFAULT false NOT NULL,
	"motivo_bloqueo" text,
	"actualizado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secuencias_uk" UNIQUE("emisor_id","punto_venta","tipo_comprobante"),
	CONSTRAINT "secuencias_ultimo_ck" CHECK ("facturacion"."secuencias_fiscales"."ultimo_numero_autorizado" >= 0)
);
--> statement-breakpoint
CREATE TABLE "facturacion"."tickets_acceso" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"servicio" text DEFAULT 'wsfe' NOT NULL,
	"ticket_cifrado" "bytea" NOT NULL,
	"iv" "bytea" NOT NULL,
	"tag" "bytea" NOT NULL,
	"clave_version" smallint NOT NULL,
	"generado_en" timestamp with time zone NOT NULL,
	"vence_en" timestamp with time zone NOT NULL,
	CONSTRAINT "tickets_emisor_servicio_uk" UNIQUE("emisor_id","servicio")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."comprobante_asociados" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"tipo" smallint NOT NULL,
	"punto_venta" integer NOT NULL,
	"numero" integer NOT NULL,
	"cuit" char(11),
	"fecha" date
);
--> statement-breakpoint
CREATE TABLE "facturacion"."comprobante_iva" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"alicuota_id" smallint NOT NULL,
	"base_imp" numeric(15, 2) NOT NULL,
	"importe" numeric(15, 2) NOT NULL,
	CONSTRAINT "iva_alicuota_uk" UNIQUE("comprobante_id","alicuota_id")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."comprobante_lineas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"orden" integer NOT NULL,
	"descripcion" text NOT NULL,
	"cantidad" numeric(14, 4) NOT NULL,
	"precio_unitario" numeric(15, 4) NOT NULL,
	"alicuota_iva_id" smallint,
	"importe" numeric(15, 2) NOT NULL,
	CONSTRAINT "lineas_orden_uk" UNIQUE("comprobante_id","orden")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."comprobante_tributos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"tributo_id" smallint NOT NULL,
	"descripcion" text,
	"base_imp" numeric(15, 2) NOT NULL,
	"alicuota" numeric(6, 2) NOT NULL,
	"importe" numeric(15, 2) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facturacion"."comprobantes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"punto_venta" integer NOT NULL,
	"tipo_comprobante" smallint NOT NULL,
	"concepto" smallint NOT NULL,
	"estado" "facturacion"."estado_comprobante" DEFAULT 'BORRADOR' NOT NULL,
	"version_numero" integer DEFAULT 1 NOT NULL,
	"origen_id" uuid,
	"referencia_comercial" text,
	"doc_tipo" smallint NOT NULL,
	"doc_nro" varchar(11) NOT NULL,
	"receptor_nombre" text,
	"condicion_iva_receptor_id" smallint NOT NULL,
	"fecha_comprobante" date NOT NULL,
	"fecha_servicio_desde" date,
	"fecha_servicio_hasta" date,
	"fecha_vto_pago" date,
	"moneda" char(3) DEFAULT 'PES' NOT NULL,
	"cotizacion" numeric(10, 6) DEFAULT '1' NOT NULL,
	"imp_total" numeric(15, 2) NOT NULL,
	"imp_tot_conc" numeric(15, 2) NOT NULL,
	"imp_neto" numeric(15, 2) NOT NULL,
	"imp_op_ex" numeric(15, 2) NOT NULL,
	"imp_trib" numeric(15, 2) NOT NULL,
	"imp_iva" numeric(15, 2) NOT NULL,
	"payload_congelado" jsonb NOT NULL,
	"hash_contenido" char(64) NOT NULL,
	"creado_por" uuid NOT NULL,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	"actualizado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "comprobantes_org_id_uk" UNIQUE("organizacion_id","id"),
	CONSTRAINT "comprobantes_concepto_ck" CHECK ("facturacion"."comprobantes"."concepto" in (1, 2, 3)),
	CONSTRAINT "comprobantes_doc_nro_ck" CHECK ("facturacion"."comprobantes"."doc_nro" ~ '^[0-9]{1,11}$'),
	CONSTRAINT "comprobantes_importes_ck" CHECK ("facturacion"."comprobantes"."imp_total" >= 0 and "facturacion"."comprobantes"."imp_tot_conc" >= 0 and "facturacion"."comprobantes"."imp_neto" >= 0 and "facturacion"."comprobantes"."imp_op_ex" >= 0 and "facturacion"."comprobantes"."imp_trib" >= 0 and "facturacion"."comprobantes"."imp_iva" >= 0),
	CONSTRAINT "comprobantes_total_ck" CHECK ("facturacion"."comprobantes"."imp_total" = "facturacion"."comprobantes"."imp_tot_conc" + "facturacion"."comprobantes"."imp_neto" + "facturacion"."comprobantes"."imp_op_ex" + "facturacion"."comprobantes"."imp_iva" + "facturacion"."comprobantes"."imp_trib"),
	CONSTRAINT "comprobantes_servicio_ck" CHECK ("facturacion"."comprobantes"."concepto" = 1 or ("facturacion"."comprobantes"."fecha_servicio_desde" is not null and "facturacion"."comprobantes"."fecha_servicio_hasta" is not null and "facturacion"."comprobantes"."fecha_vto_pago" is not null)),
	CONSTRAINT "comprobantes_moneda_ck" CHECK ("facturacion"."comprobantes"."moneda" <> 'PES' or "facturacion"."comprobantes"."cotizacion" = 1)
);
--> statement-breakpoint
CREATE TABLE "facturacion"."autorizaciones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"intento_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"punto_venta" integer NOT NULL,
	"tipo_comprobante" smallint NOT NULL,
	"numero" integer NOT NULL,
	"cae" char(14) NOT NULL,
	"cae_vencimiento" date NOT NULL,
	"resultado" char(1) NOT NULL,
	"fecha_proceso" timestamp with time zone,
	"observaciones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"respuesta_cruda" jsonb,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "autorizaciones_comprobante_uk" UNIQUE("comprobante_id"),
	CONSTRAINT "autorizaciones_intento_uk" UNIQUE("intento_id"),
	CONSTRAINT "autorizaciones_identidad_uk" UNIQUE("emisor_id","punto_venta","tipo_comprobante","numero"),
	CONSTRAINT "autorizaciones_resultado_ck" CHECK ("facturacion"."autorizaciones"."resultado" = 'A'),
	CONSTRAINT "autorizaciones_cae_ck" CHECK ("facturacion"."autorizaciones"."cae" ~ '^[0-9]{14}$')
);
--> statement-breakpoint
CREATE TABLE "facturacion"."catalogos_arca" (
	"ambiente" "facturacion"."ambiente" NOT NULL,
	"catalogo" text NOT NULL,
	"codigo" text NOT NULL,
	"descripcion" text NOT NULL,
	"extra" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actualizado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalogos_arca_ambiente_catalogo_codigo_pk" PRIMARY KEY("ambiente","catalogo","codigo")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."documentos_comprobante" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"tipo" text DEFAULT 'pdf' NOT NULL,
	"estado" "facturacion"."estado_documento" DEFAULT 'PENDIENTE' NOT NULL,
	"version_plantilla" text,
	"clave_almacenamiento" text,
	"sha256" char(64),
	"error" text,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	"actualizado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documentos_tipo_uk" UNIQUE("comprobante_id","tipo")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."eventos_comprobante" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "facturacion"."eventos_comprobante_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"tipo" text NOT NULL,
	"detalle" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor" uuid,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facturacion"."intentos_fiscales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"solicitud_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"punto_venta" integer NOT NULL,
	"tipo_comprobante" smallint NOT NULL,
	"numero_candidato" integer NOT NULL,
	"numero_intento" integer NOT NULL,
	"estado" "facturacion"."estado_intento" DEFAULT 'ENVIANDO' NOT NULL,
	"payload_enviado" jsonb NOT NULL,
	"respuesta" jsonb,
	"errores" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"observaciones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"correlacion" text,
	"iniciado_en" timestamp with time zone DEFAULT now() NOT NULL,
	"finalizado_en" timestamp with time zone,
	CONSTRAINT "intentos_org_id_uk" UNIQUE("organizacion_id","id"),
	CONSTRAINT "intentos_numero_intento_uk" UNIQUE("comprobante_id","numero_intento")
);
--> statement-breakpoint
CREATE TABLE "facturacion"."solicitudes_emision" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizacion_id" uuid NOT NULL,
	"comprobante_id" uuid NOT NULL,
	"emisor_id" uuid NOT NULL,
	"clave_idempotencia" text NOT NULL,
	"hash_contenido" char(64) NOT NULL,
	"solicitado_por" uuid NOT NULL,
	"estado" "facturacion"."estado_solicitud" DEFAULT 'activa' NOT NULL,
	"creado_en" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "solicitudes_org_id_uk" UNIQUE("organizacion_id","id"),
	CONSTRAINT "solicitudes_idempotencia_uk" UNIQUE("emisor_id","clave_idempotencia"),
	CONSTRAINT "solicitudes_clave_ck" CHECK (char_length("facturacion"."solicitudes_emision"."clave_idempotencia") between 1 and 255)
);
--> statement-breakpoint
ALTER TABLE "facturacion"."credenciales_arca" ADD CONSTRAINT "credenciales_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."puntos_venta" ADD CONSTRAINT "puntos_venta_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."secuencias_fiscales" ADD CONSTRAINT "secuencias_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."tickets_acceso" ADD CONSTRAINT "tickets_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."comprobante_asociados" ADD CONSTRAINT "asociados_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."comprobante_iva" ADD CONSTRAINT "iva_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."comprobante_lineas" ADD CONSTRAINT "lineas_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."comprobante_tributos" ADD CONSTRAINT "tributos_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."comprobantes" ADD CONSTRAINT "comprobantes_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."autorizaciones" ADD CONSTRAINT "autorizaciones_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."autorizaciones" ADD CONSTRAINT "autorizaciones_intento_fk" FOREIGN KEY ("organizacion_id","intento_id") REFERENCES "facturacion"."intentos_fiscales"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."autorizaciones" ADD CONSTRAINT "autorizaciones_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."documentos_comprobante" ADD CONSTRAINT "documentos_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."eventos_comprobante" ADD CONSTRAINT "eventos_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."intentos_fiscales" ADD CONSTRAINT "intentos_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."intentos_fiscales" ADD CONSTRAINT "intentos_solicitud_fk" FOREIGN KEY ("organizacion_id","solicitud_id") REFERENCES "facturacion"."solicitudes_emision"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."intentos_fiscales" ADD CONSTRAINT "intentos_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."solicitudes_emision" ADD CONSTRAINT "solicitudes_comprobante_fk" FOREIGN KEY ("organizacion_id","comprobante_id") REFERENCES "facturacion"."comprobantes"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facturacion"."solicitudes_emision" ADD CONSTRAINT "solicitudes_emisor_fk" FOREIGN KEY ("organizacion_id","emisor_id") REFERENCES "facturacion"."emisores"("organizacion_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credenciales_activa_uk" ON "facturacion"."credenciales_arca" USING btree ("emisor_id") WHERE "facturacion"."credenciales_arca"."estado" = 'activa';--> statement-breakpoint
CREATE INDEX "comprobantes_secuencia_idx" ON "facturacion"."comprobantes" USING btree ("emisor_id","punto_venta","tipo_comprobante","estado");--> statement-breakpoint
CREATE INDEX "comprobantes_referencia_idx" ON "facturacion"."comprobantes" USING btree ("organizacion_id","referencia_comercial");--> statement-breakpoint
CREATE INDEX "eventos_comprobante_idx" ON "facturacion"."eventos_comprobante" USING btree ("comprobante_id","creado_en");--> statement-breakpoint
CREATE UNIQUE INDEX "intentos_secuencia_abierta_uk" ON "facturacion"."intentos_fiscales" USING btree ("emisor_id","punto_venta","tipo_comprobante") WHERE "facturacion"."intentos_fiscales"."estado" in ('ENVIANDO', 'INCIERTO');--> statement-breakpoint
CREATE INDEX "intentos_comprobante_idx" ON "facturacion"."intentos_fiscales" USING btree ("comprobante_id");--> statement-breakpoint
CREATE UNIQUE INDEX "solicitudes_una_activa_uk" ON "facturacion"."solicitudes_emision" USING btree ("comprobante_id") WHERE "facturacion"."solicitudes_emision"."estado" = 'activa';