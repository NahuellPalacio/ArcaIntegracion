import { ArcaValidationError } from "@app/arca";
import type { ArcaSim } from "@app/arca-sim";
import {
  ComprobanteInexistente,
  ConflictoIdempotencia,
  EmisorInexistente,
  EstadoInvalido,
  conciliar,
  crearBorrador,
  emitirComprobante,
  generarDocumento,
  leerDocumento,
  leerResultado,
  procesarPendientes,
  resolverRevision,
  sincronizarSecuencia,
  type Contexto,
} from "@app/billing-core";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ErrorAutenticacion, exigir, type Autenticador, type Permiso } from "./auth";
import { borradorSchema, fallaSchema, pendientesSchema, revisionSchema, secuenciaSchema, ultimoSimSchema } from "./esquemas";

export interface OpcionesApp {
  ctx: Contexto;
  /**
   * Cómo se sabe quién llama. Obligatorio a propósito: una API sin autenticación no es un valor por defecto aceptable.
   * Producción: `autenticadorDesdeEntorno()` (JWT). Desarrollo y pruebas: `autenticacionDev()`.
   */
  auth: Autenticador;
  /** Solo en desarrollo: habilita /dev/sim/* para programar fallas del ARCA simulado. */
  sim?: ArcaSim;
  logger?: boolean;
}

class ErrorHttp extends Error {
  constructor(
    readonly status: number,
    readonly codigo: string,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idDe = (req: FastifyRequest): string => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) throw new ErrorHttp(400, "PEDIDO_INVALIDO", "El id debe ser un uuid");
  return id;
};

/** Terminal = no hay nada más que esperar de ARCA. Todo lo demás se responde 202: el pedido está en marcha. */
const TERMINAL = new Set(["AUTORIZADO", "RECHAZADO"]);

export function crearApp(o: OpcionesApp): FastifyInstance {
  const app = Fastify({ logger: o.logger ?? false, bodyLimit: 1_000_000 });
  const { ctx, sim } = o;
  // Las rutas /dev/sim/* no piden autenticación: no pueden existir en producción.
  if (sim && process.env["NODE_ENV"] === "production") throw new Error("El ARCA simulado (/dev/sim/*) no se puede montar con NODE_ENV=production.");

  /** Autentica (401 si no hay identidad verificada) y autoriza (403 si el token no trae el permiso). */
  const quien = async (req: FastifyRequest, permiso: Permiso) => {
    const i = await o.auth(req);
    exigir(i, permiso);
    return i;
  };

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ErrorAutenticacion) {
      if (err.status === 401) reply.header("WWW-Authenticate", 'Bearer realm="facturacion"');
      return reply.code(err.status).send({ codigo: err.codigo, mensaje: err.message });
    }
    if (err instanceof ErrorHttp) return reply.code(err.status).send({ codigo: err.codigo, mensaje: err.message });
    if (err instanceof ZodError) {
      return reply.code(400).send({ codigo: "PEDIDO_INVALIDO", mensaje: "El pedido no es válido", detalle: err.issues.map((i) => ({ campo: i.path.join("."), problema: i.message })) });
    }
    if (err instanceof ArcaValidationError) return reply.code(422).send({ codigo: "VALIDACION", mensaje: err.message });
    if (err instanceof ComprobanteInexistente || err instanceof EmisorInexistente) return reply.code(404).send({ codigo: "NO_ENCONTRADO", mensaje: err.message });
    if (err instanceof ConflictoIdempotencia) return reply.code(409).send({ codigo: "CONFLICTO_IDEMPOTENCIA", mensaje: err.message });
    if (err instanceof EstadoInvalido) return reply.code(409).send({ codigo: "ESTADO_INVALIDO", mensaje: err.message });
    // Errores del propio Fastify (JSON mal formado, cuerpo demasiado grande...)
    if (typeof err.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ codigo: "PEDIDO_INVALIDO", mensaje: err.message });
    }
    // Nunca se devuelven detalles internos: van al log.
    req.log.error({ err }, "error no controlado");
    return reply.code(500).send({ codigo: "ERROR_INTERNO", mensaje: "Error interno" });
  });

  app.get("/health", async () => ({ ok: true }));

  // ----- Comprobantes ---------------------------------------------------------------------------
  app.post("/comprobantes", async (req, reply) => {
    const { org, usuario } = await quien(req, "emitir");
    const datos = borradorSchema.parse(req.body);
    const c = await crearBorrador(ctx, org, { ...datos, creadoPor: usuario });
    return reply.code(201).send({ id: c.id, estado: c.estado, hashContenido: c.hashContenido });
  });

  app.get("/comprobantes/:id", async (req) => {
    const { org } = await quien(req, "leer");
    return leerResultado(ctx, org, idDe(req));
  });

  app.post("/comprobantes/:id/emitir", async (req, reply) => {
    const { org, usuario } = await quien(req, "emitir");
    const clave = req.headers["idempotency-key"];
    if (typeof clave !== "string" || clave.length < 1 || clave.length > 255) {
      throw new ErrorHttp(400, "PEDIDO_INVALIDO", "Falta la cabecera Idempotency-Key (1 a 255 caracteres)");
    }
    const r = await emitirComprobante(ctx, { org, comprobanteId: idDe(req), claveIdempotencia: clave, solicitadoPor: usuario });
    return reply.code(TERMINAL.has(r.estado) ? 200 : 202).send(r);
  });

  app.post("/comprobantes/:id/conciliar", async (req, reply) => {
    const { org } = await quien(req, "emitir");
    const r = await conciliar(ctx, org, idDe(req));
    return reply.code(TERMINAL.has(r.estado) ? 200 : 202).send(r);
  });

  app.post("/comprobantes/:id/revision", async (req) => {
    const { org, usuario } = await quien(req, "administrar");
    const b = revisionSchema.parse(req.body);
    return resolverRevision(ctx, { org, comprobanteId: idDe(req), decision: b.decision, motivo: b.motivo, actor: usuario });
  });

  app.get("/comprobantes/:id/pdf", async (req, reply) => {
    const { org } = await quien(req, "leer");
    const id = idDe(req);
    await leerResultado(ctx, org, id); // 404 si no existe o es de otra institución
    const doc = await leerDocumento(ctx, org, id);
    if (!doc) throw new ErrorHttp(404, "SIN_DOCUMENTO", "El comprobante no tiene un PDF disponible");
    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `inline; filename="comprobante-${id}.pdf"`)
      .header("ETag", `"${doc.sha256}"`)
      .send(doc.pdf);
  });

  /** Regenera el PDF desde la autorización, sin volver a ARCA (p. ej. después de completar los datos fiscales del emisor). */
  app.post("/comprobantes/:id/pdf", async (req) => {
    const { org } = await quien(req, "emitir");
    return generarDocumento(ctx, org, idDe(req));
  });

  // ----- Operación -----------------------------------------------------------------------------
  /** Lo que correría un worker (pg-boss en producción). */
  app.post("/procesar-pendientes", async (req) => {
    const { org } = await quien(req, "administrar");
    const { limite } = pendientesSchema.parse(req.body ?? {});
    return procesarPendientes(ctx, org, limite);
  });

  app.post("/secuencias/sincronizar", async (req) => {
    const { org } = await quien(req, "administrar");
    const b = secuenciaSchema.parse(req.body);
    return sincronizarSecuencia(ctx, { org, emisorId: b.emisorId, puntoVenta: b.puntoVenta, tipoComprobante: b.tipoComprobante });
  });

  // ----- Solo desarrollo: ARCA simulado --------------------------------------------------------
  if (sim) {
    app.post("/dev/sim/fallas", async (req, reply) => {
      const b = fallaSchema.parse(req.body);
      sim.programar(b.metodo, b.falla, { veces: b.veces });
      return reply.code(201).send({ ok: true });
    });
    app.delete("/dev/sim/fallas", async () => {
      sim.limpiarFallas();
      return { ok: true };
    });
    app.get("/dev/sim/llamadas", async () => sim.llamadas.map((l) => ({ ...l, en: l.en.toISOString() })));
    app.get("/dev/sim/autorizados", async () => sim.todosLosAutorizados().map((a) => ({ cuit: a.cuit, puntoVenta: a.ptoVta, tipo: a.tipo, numero: a.nro, cae: a.cae, caeVto: a.caeVto, importe: a.det.impTotal })));
    app.post("/dev/sim/ultimo", async (req) => {
      const b = ultimoSimSchema.parse(req.body);
      sim.fijarUltimo(b.cuit, b.puntoVenta, b.tipoComprobante, b.numero);
      return { ok: true };
    });
  }

  return app;
}
