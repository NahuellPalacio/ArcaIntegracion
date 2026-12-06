/**
 * Worker que retoma, en segundo plano, los comprobantes que no pudieron terminar (ARCA caída, resultado incierto, proceso caído a
 * mitad del envío...), sobre pg-boss (la cola vive en Postgres, en su propio esquema).
 *
 * Dos caminos hacia la misma cola:
 *  1. `encolar(org, comprobanteId)`: quien recibe un pedido que quedó a medias lo encola y listo.
 *  2. El BARRIDO periódico: cada tanto busca en TODAS las instituciones lo que quedó atrasado (por la función
 *     `facturacion.comprobantes_para_reprocesar`, que no rompe el aislamiento) y lo encola. Es la red de seguridad para lo que
 *     nadie encoló: el proceso que atendía el pedido se cayó antes de hacerlo, por ejemplo.
 *
 * Cada trabajo llama a `continuarEmision`, que es seguro de repetir: según el estado en que quedó el comprobante, retoma, concilia
 * o no hace nada. Nunca reenvía a ciegas un resultado incierto (eso lo decide el orquestador, no el worker).
 *
 * Qué pasa con cada resultado:
 *  - AUTORIZADO o RECHAZADO: terminó, el trabajo se completa.
 *  - REVISION_REQUERIDA: lo tiene que mirar una persona; se completa SIN reintentar y se avisa (`alRevisar`).
 *  - SECUENCIA_OCUPADA o EN_PROCESO: no es una falla, es esperar el turno (otro comprobante tiene la numeración, o otro proceso
 *    está enviando este mismo). El trabajo se completa y se vuelve a encolar con una demora corta, SIN gastar reintentos ni dar
 *    falsas alarmas. Tiene un tope (`maxEsperas`): si algo está realmente trabado, pasa a ser una falla.
 *  - Cualquier otro PENDIENTE, ENVIANDO o RESULTADO_INCIERTO (ARCA caída, p. ej.): todavía no terminó; el trabajo falla y pg-boss lo
 *    reintenta con espera creciente.
 *  - Reintentos agotados: el trabajo pasa a la cola de fallidos y se avisa (`alFallar`). El comprobante NO se pierde: sigue
 *    pendiente en la base y el barrido lo vuelve a encontrar.
 *  - Comprobante inexistente, en un estado que no admite reproceso o con un pedido mal formado: no tiene sentido reintentar, va
 *    directo a la cola de fallidos.
 */
import {
  ComprobanteInexistente,
  EmisorInexistente,
  EstadoInvalido,
  continuarEmision,
  type Contexto,
  type ResultadoEmision,
} from "@app/billing-core";
import type { PgBoss, Job, JobResult } from "pg-boss";

export const COLA_REPROCESO = "facturacion.reprocesar";
export const COLA_FALLIDOS = "facturacion.reprocesar.fallidos";
export const COLA_BARRIDO = "facturacion.barrido";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINALES = new Set(["AUTORIZADO", "RECHAZADO"]);
/** Motivos de ResultadoEmision que significan "no es mi turno", no "falló". */
const ESPERA_DE_TURNO = new Set(["SECUENCIA_OCUPADA", "EN_PROCESO"]);

export interface Atrasado {
  org: string;
  comprobanteId: string;
  estado: string;
}
export interface InfoTrabajo {
  org: string;
  comprobanteId: string;
  trabajoId: string;
  intentos: number;
}
export interface Registro {
  info(msg: string, datos?: object): void;
  warn(msg: string, datos?: object): void;
  error(msg: string, datos?: object): void;
}
const sinRegistro: Registro = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface OpcionesWorker {
  /** Sin iniciar: `iniciar()` lo arranca. La conexión y el esquema de pg-boss los decide quien lo construye. */
  boss: PgBoss;
  ctx: Contexto;
  /** Busca trabajo atrasado en TODAS las instituciones (ver `facturacion.comprobantes_para_reprocesar`). */
  listarAtrasados: (limite: number, antiguedadSegundos: number) => Promise<Atrasado[]>;
  /** Trabajos en paralelo en este proceso. Default 4. */
  concurrencia?: number;
  /** Cada cuánto busca trabajo nuevo en la cola, en segundos (mínimo 0,5). Default 2. */
  sondeoSegundos?: number;
  /** Default: 12 reintentos, empezando en 30 s, duplicando, hasta 15 min. */
  reintentos?: { limite?: number; demoraSegundos?: number; demoraMaximaSegundos?: number };
  /** Un trabajo que tarda más que esto se da por perdido y se reintenta. Default 300 s. */
  vencimientoTrabajoSegundos?: number;
  /** Cuántas veces seguidas un comprobante puede quedar esperando su turno antes de contar como una falla. Default 120 (unos 40 min). */
  maxEsperas?: number;
  /** `false` apaga el barrido. Default: cada minuto, hasta 200 comprobantes, sin tocar lo que cambió hace menos de 30 s. */
  barrido?: false | { cron?: string; limite?: number; antiguedadSegundos?: number };
  /** Un comprobante espera a una persona. */
  alRevisar?: (i: InfoTrabajo) => void | Promise<void>;
  /** Se agotaron los reintentos (o el pedido no tiene arreglo): hay que mirarlo. */
  alFallar?: (i: InfoTrabajo & { razon: string }) => void | Promise<void>;
  log?: Registro;
}

export interface Worker {
  iniciar(): Promise<void>;
  /** Espera a que terminen los trabajos en curso (hasta `timeoutMs`) y cierra. */
  detener(timeoutMs?: number): Promise<void>;
  /** Encola el reproceso de un comprobante. Devuelve el id del trabajo, o `null` si ya había uno esperando para ese comprobante. */
  encolar(org: string, comprobanteId: string, o?: { demoraSegundos?: number }): Promise<string | null>;
  /** Una pasada del barrido, a mano. Devuelve cuántos trabajos se encolaron (sin contar los que ya estaban). */
  barrer(): Promise<number>;
}

interface Pedido {
  org: string;
  comprobanteId: string;
  /** Cuántas veces seguidas quedó esperando su turno (lo escribe el propio worker al volver a encolar). */
  esperas?: number;
}
const esPedido = (x: unknown): x is Pedido => {
  if (typeof x !== "object" || x === null) return false;
  const p = x as Pedido;
  const esperasOk = p.esperas === undefined || (Number.isInteger(p.esperas) && p.esperas >= 0 && p.esperas < 1_000_000);
  return typeof p.org === "string" && UUID.test(p.org) && typeof p.comprobanteId === "string" && UUID.test(p.comprobanteId) && esperasOk;
};

/** Lo que se guarda del error: su nombre y un mensaje corto, no el objeto entero (puede traer datos del comprobante). */
const resumenDeError = (e: unknown) => ({ error: e instanceof Error ? e.name : "Error", mensaje: (e instanceof Error ? e.message : String(e)).slice(0, 300) });

export function crearWorker(o: OpcionesWorker): Worker {
  const { boss, ctx } = o;
  const log = o.log ?? sinRegistro;
  const concurrencia = o.concurrencia ?? 4;
  const sondeo = o.sondeoSegundos ?? 2;
  const reint = { limite: o.reintentos?.limite ?? 12, demora: o.reintentos?.demoraSegundos ?? 30, maxima: o.reintentos?.demoraMaximaSegundos ?? 900 };
  const maxEsperas = o.maxEsperas ?? 120;
  const barrido = o.barrido === false ? false : { cron: o.barrido?.cron ?? "* * * * *", limite: o.barrido?.limite ?? 200, antiguedad: o.barrido?.antiguedadSegundos ?? 30 };
  let iniciado = false;

  const avisar = async <T>(nombre: string, f: ((x: T) => void | Promise<void>) | undefined, x: T) => {
    try {
      await f?.(x);
    } catch (e) {
      log.error(`falló el aviso ${nombre}`, resumenDeError(e)); // un aviso que falla no puede romper el trabajo
    }
  };

  async function procesar(job: Job<unknown>): Promise<JobResult> {
    if (!esPedido(job.data)) {
      log.error("pedido de reproceso mal formado: va a la cola de fallidos", { trabajoId: job.id });
      return { id: job.id, status: "deadletter", output: { razon: "pedido mal formado" } };
    }
    const { org, comprobanteId } = job.data;
    const info: InfoTrabajo = { org, comprobanteId, trabajoId: job.id, intentos: job.retryCount + 1 };
    let r: ResultadoEmision;
    try {
      r = await continuarEmision(ctx, org, comprobanteId);
    } catch (e) {
      if (e instanceof ComprobanteInexistente || e instanceof EstadoInvalido || e instanceof EmisorInexistente) {
        log.error("reproceso sin arreglo: va a la cola de fallidos", { ...info, ...resumenDeError(e) });
        return { id: job.id, status: "deadletter", output: resumenDeError(e) };
      }
      log.warn("el reproceso falló, se reintenta", { ...info, ...resumenDeError(e) });
      return { id: job.id, status: "failed", output: resumenDeError(e) };
    }
    if (TERMINALES.has(r.estado)) {
      log.info("comprobante terminado", { ...info, estado: r.estado, numero: r.numero });
      return { id: job.id, status: "completed", output: { estado: r.estado, numero: r.numero } };
    }
    if (r.estado === "REVISION_REQUERIDA") {
      log.warn("el comprobante espera a una persona", { ...info, motivo: r.motivo });
      await avisar("alRevisar", o.alRevisar, info);
      return { id: job.id, status: "completed", output: { estado: r.estado, motivo: r.motivo } };
    }
    if (r.motivo !== undefined && ESPERA_DE_TURNO.has(r.motivo)) {
      const esperas = (job.data.esperas ?? 0) + 1;
      if (esperas <= maxEsperas) {
        // No es una falla: se completa este trabajo y se encola otro un poco más adelante (la espera crece despacio, hasta 30 s).
        const demora = Math.min(30, 2 + esperas);
        await boss.send(COLA_REPROCESO, { org, comprobanteId, esperas } satisfies Pedido, { singletonKey: comprobanteId, startAfter: demora });
        log.info("el comprobante espera su turno", { ...info, motivo: r.motivo, esperas, demoraSegundos: demora });
        return { id: job.id, status: "completed", output: { estado: r.estado, motivo: r.motivo, esperas } };
      }
      log.warn("el comprobante lleva demasiado esperando su turno: cuenta como falla", { ...info, motivo: r.motivo, esperas });
    }
    log.info("el comprobante todavía no terminó, se reintenta", { ...info, estado: r.estado, motivo: r.motivo });
    return { id: job.id, status: "failed", output: { estado: r.estado, motivo: r.motivo } };
  }

  const w: Worker = {
    async iniciar() {
      if (iniciado) return;
      iniciado = true;
      boss.on("error", (e: unknown) => log.error("error de pg-boss", resumenDeError(e)));
      await boss.start();

      // La cola de fallidos primero: la de reproceso apunta a ella. Se conserva 30 días.
      const dias30 = 30 * 24 * 3600;
      await boss.createQueue(COLA_FALLIDOS, { retentionSeconds: dias30 });
      const ajustes = {
        retryLimit: reint.limite,
        retryDelay: reint.demora,
        retryBackoff: true,
        retryDelayMax: reint.maxima,
        expireInSeconds: o.vencimientoTrabajoSegundos ?? 300,
        retentionSeconds: dias30,
        deadLetter: COLA_FALLIDOS,
      };
      // 'short': a lo sumo UN trabajo esperando por comprobante (singletonKey); si ya hay uno, otro encolado se descarta.
      await boss.createQueue(COLA_REPROCESO, { policy: "short", ...ajustes });
      // Si la cola ya existía, se alinean los ajustes (reintentos, vencimiento...). La política NO se puede cambiar después de crearla:
      // si es otra, es mejor frenar acá que seguir con una cola que no deduplica como se cree.
      await boss.updateQueue(COLA_REPROCESO, ajustes);
      const existente = await boss.getQueue(COLA_REPROCESO);
      if (existente?.policy !== "short") {
        throw new Error(`La cola ${COLA_REPROCESO} existe con la política "${existente?.policy}" y tiene que ser "short". La política no se puede cambiar: hay que crear la cola de nuevo.`);
      }
      await boss.createQueue(COLA_BARRIDO, { policy: "short", retryLimit: 0, expireInSeconds: 120 }); // si falla, lo reintenta la próxima pasada

      await boss.work(COLA_REPROCESO, { localConcurrency: concurrencia, perJobResults: true, pollingIntervalSeconds: sondeo }, async (jobs) => Promise.all(jobs.map((j) => procesar(j))));

      await boss.work(COLA_FALLIDOS, { perJobResults: true, pollingIntervalSeconds: sondeo }, async (jobs) => {
        const out: JobResult[] = [];
        for (const j of jobs) {
          const d = j.data as Partial<Pedido> | null;
          const info: InfoTrabajo & { razon: string } = { org: String(d?.org ?? ""), comprobanteId: String(d?.comprobanteId ?? ""), trabajoId: j.id, intentos: j.retryCount + 1, razon: "reintentos agotados o pedido sin arreglo" };
          log.error("reproceso fallido: hay que mirar el comprobante", info);
          await avisar("alFallar", o.alFallar, info);
          out.push({ id: j.id, status: "completed" });
        }
        return out;
      });

      if (barrido) {
        await boss.work(COLA_BARRIDO, { perJobResults: true, pollingIntervalSeconds: sondeo }, async (jobs) => {
          const n = await w.barrer();
          return jobs.map((j) => ({ id: j.id, status: "completed" as const, output: { encolados: n } }));
        });
        await boss.schedule(COLA_BARRIDO, barrido.cron);
      }
    },

    async detener(timeoutMs = 30_000) {
      if (!iniciado) return;
      iniciado = false;
      await boss.stop({ graceful: true, timeout: timeoutMs });
    },

    async encolar(org, comprobanteId, opts = {}) {
      if (!UUID.test(org) || !UUID.test(comprobanteId)) throw new Error("org y comprobanteId tienen que ser uuid");
      return boss.send(COLA_REPROCESO, { org, comprobanteId } satisfies Pedido, {
        singletonKey: comprobanteId,
        ...(opts.demoraSegundos ? { startAfter: opts.demoraSegundos } : {}),
      });
    },

    async barrer() {
      if (!barrido) return 0;
      const atrasados = await o.listarAtrasados(barrido.limite, barrido.antiguedad);
      let nuevos = 0;
      for (const a of atrasados) {
        if (await w.encolar(a.org, a.comprobanteId)) nuevos++;
      }
      if (atrasados.length > 0) log.info("barrido", { atrasados: atrasados.length, encolados: nuevos });
      return nuevos;
    },
  };
  return w;
}
