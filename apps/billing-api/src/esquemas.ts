import { z } from "zod";

// Decimales como string, con la precisión exacta que guarda la base: nada se redondea en silencio.
const monto = z.string().regex(/^\d{1,13}(\.\d{1,2})?$/, "importe decimal con hasta 2 decimales");
const cantidad = z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, "decimal con hasta 4 decimales");
const cotizacion = z.string().regex(/^\d{1,4}(\.\d{1,6})?$/, "cotización con hasta 6 decimales");
const porcentaje = z.string().regex(/^\d{1,4}(\.\d{1,2})?$/, "porcentaje con hasta 2 decimales");
const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "fecha YYYY-MM-DD");
const entero = z.number().int();

const linea = z
  .object({
    codigo: z.string().max(50).optional(),
    descripcion: z.string().min(1).max(500),
    cantidad,
    unidadMedida: z.string().max(30).optional(),
    precioUnitario: cantidad,
    bonificacionPct: porcentaje.optional(),
    alicuotaIvaId: entero.optional(),
    importe: monto,
  })
  .strict();

export const borradorSchema = z
  .object({
    emisorId: z.string().uuid(),
    puntoVenta: entero.min(1).max(99999),
    tipoComprobante: entero.min(1).max(999),
    concepto: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    referenciaComercial: z.string().max(200).optional(),
    receptor: z
      .object({
        docTipo: entero.min(0).max(99),
        docNro: z.string().regex(/^\d{1,11}$/),
        nombre: z.string().max(200).optional(),
        domicilio: z.string().max(300).optional(),
        condicionIvaId: entero,
      })
      .strict(),
    fechaComprobante: fecha,
    fechaServicioDesde: fecha.optional(),
    fechaServicioHasta: fecha.optional(),
    fechaVtoPago: fecha.optional(),
    moneda: z.string().length(3),
    cotizacion,
    impTotal: monto,
    impTotConc: monto,
    impNeto: monto,
    impOpEx: monto,
    impTrib: monto,
    impIva: monto,
    lineas: z.array(linea).min(1).max(500),
    iva: z.array(z.object({ alicuotaId: entero, baseImp: monto, importe: monto }).strict()).max(10).default([]),
    tributos: z
      .array(z.object({ tributoId: entero, descripcion: z.string().max(200).optional(), baseImp: monto, alicuota: porcentaje, importe: monto }).strict())
      .max(20)
      .default([]),
    asociados: z
      .array(z.object({ tipo: entero, puntoVenta: entero, numero: entero, cuit: z.string().regex(/^\d{11}$/).optional(), fecha: fecha.optional() }).strict())
      .max(20)
      .default([]),
    condicionVenta: z.string().max(100).optional(),
    observaciones: z.string().max(2000).optional(),
    fce: z.object({ cbu: z.string().regex(/^\d{22}$/), alias: z.string().max(50).optional() }).strict().optional(),
    otrosImpuestosNacionalesIndirectos: monto.optional(),
  })
  .strict();

export const revisionSchema = z.object({ decision: z.enum(["REINTENTAR", "RECHAZAR"]), motivo: z.string().min(1).max(500) }).strict();
export const pendientesSchema = z.object({ limite: z.number().int().min(1).max(200).default(20) }).strict();
export const secuenciaSchema = z.object({ emisorId: z.string().uuid(), puntoVenta: entero.min(1), tipoComprobante: entero.min(1) }).strict();

// --- Solo desarrollo: control del ARCA simulado ---
const obs = z.array(z.object({ code: entero, msg: z.string() }));
export const fallaSchema = z.object({
  metodo: z.string().min(1),
  veces: z.number().int().min(1).max(100).default(1),
  falla: z.discriminatedUnion("tipo", [
    z.object({ tipo: z.literal("timeout") }),
    z.object({ tipo: z.literal("timeout-despues") }),
    z.object({ tipo: z.literal("http-500") }),
    z.object({ tipo: z.literal("soap-fault"), code: z.string().optional(), msg: z.string().optional() }),
    z.object({ tipo: z.literal("infra"), code: z.union([z.literal(500), z.literal(501), z.literal(502)]).optional() }),
    z.object({ tipo: z.literal("infra-despues"), code: z.union([z.literal(500), z.literal(501), z.literal(502)]).optional() }),
    z.object({ tipo: z.literal("basura") }),
    z.object({ tipo: z.literal("lento"), ms: z.number().int().min(1).max(60_000) }),
    z.object({ tipo: z.literal("rechazar"), obs }),
    z.object({ tipo: z.literal("aprobar-con-observaciones"), obs }),
  ]),
});
export const ultimoSimSchema = z.object({ cuit: z.string().regex(/^\d{11}$/), puntoVenta: entero.min(1), tipoComprobante: entero.min(1), numero: entero.min(0) }).strict();
