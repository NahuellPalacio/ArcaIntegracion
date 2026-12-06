# @app/billing-worker

Worker que retoma, en segundo plano, los comprobantes que no pudieron terminar (ARCA caída, resultado incierto, proceso caído a mitad del envío...),
sobre [pg-boss](https://github.com/timgit/pg-boss): la cola vive en Postgres, en su propio esquema (`pgboss`), sin Redis ni otro servicio.

```ts
import { PgBoss } from "pg-boss";
import { crearWorker } from "@app/billing-worker";

const worker = crearWorker({
  boss: new PgBoss({ connectionString: process.env.DATABASE_URL_BOSS }), // sin iniciar: iniciar() lo arranca
  ctx,                                                                   // el Contexto del orquestador (billing-core)
  // Busca trabajo atrasado en TODAS las instituciones. Tiene que correr con el usuario de login de la aplicación (miembro de
  // app_facturacion), no con un superusuario: la función no rompe el aislamiento (ver billing-db, migración 0003).
  listarAtrasados: async (limite, antiguedad) =>
    (await poolApp.query("select * from facturacion.comprobantes_para_reprocesar($1, $2)", [limite, antiguedad]))
      .rows.map((r) => ({ org: r.organizacion_id, comprobanteId: r.comprobante_id, estado: r.estado })),
  alRevisar: (i) => alertas.avisar("comprobante esperando a una persona", i),
  alFallar: (i) => alertas.avisar("reproceso fallido: hay que mirarlo", i),
});
await worker.iniciar();
// quien recibe un pedido que quedó a medias:  await worker.encolar(org, comprobanteId);
// al apagar:                                  await worker.detener();
```

## Dos caminos hacia la misma cola

1. **`encolar(org, comprobanteId)`**: quien atiende un pedido que quedó a medias (la API, cuando responde 202) lo encola y listo.
2. **El barrido**, cada minuto: busca en todas las instituciones lo que quedó atrasado y lo encola. Es la red de seguridad para lo que nadie encoló
   (el proceso que atendía el pedido se cayó antes de hacerlo) y para lo que se agotó en la cola de fallidos.

Cada trabajo llama a `continuarEmision`, que es seguro de repetir: según el estado en que quedó el comprobante, retoma, concilia o no hace nada.
**Un resultado incierto nunca se reenvía a ciegas:** eso lo decide el orquestador, no el worker.

## Qué pasa con cada resultado

| Resultado de `continuarEmision` | El trabajo |
|---|---|
| `AUTORIZADO` o `RECHAZADO` | Se completa. Un rechazo de ARCA es un final, no una falla. |
| `REVISION_REQUERIDA` | Se completa **sin reintentar** y se avisa (`alRevisar`): lo decide una persona. |
| `PENDIENTE` por `SECUENCIA_OCUPADA` o `EN_PROCESO` | **No es una falla: es esperar el turno** (otro comprobante tiene la numeración, o otro proceso está enviando este). Se completa y se vuelve a encolar con una demora corta (de 3 a 30 s), sin gastar reintentos ni dar falsas alarmas. Tope: `maxEsperas` (120); si algo está realmente trabado, pasa a ser una falla. |
| Cualquier otro no terminado (ARCA caída, etc.) | Falla y pg-boss lo reintenta con espera creciente (default: 12 veces, desde 30 s, duplicando, hasta 15 min). |
| Reintentos agotados | Va a la cola de fallidos y se avisa (`alFallar`). **El comprobante no se pierde**: sigue pendiente en la base y el barrido lo vuelve a encontrar. |
| Comprobante inexistente, en un estado que no admite reproceso, o pedido mal formado | Directo a la cola de fallidos, sin reintentar (no tiene arreglo reintentando). |

Un trabajo por comprobante a la vez esperando (política `short` de pg-boss con `singletonKey`): encolar dos veces lo mismo no duplica. Un aviso que lanza una
excepción no rompe el trabajo. Los errores se guardan con su nombre y un mensaje corto, no el objeto entero.

## Opciones

| | |
|---|---|
| `concurrencia` | Trabajos en paralelo en este proceso. Default 4. |
| `sondeoSegundos` | Cada cuánto busca trabajo en la cola (mínimo 0,5). Default 2. |
| `reintentos` | `{ limite: 12, demoraSegundos: 30, demoraMaximaSegundos: 900 }`. |
| `vencimientoTrabajoSegundos` | Un trabajo que tarda más se da por perdido y se reintenta. Default 300. |
| `maxEsperas` | Veces seguidas esperando turno antes de contar como falla. Default 120. |
| `barrido` | `false` lo apaga; `{ cron: "* * * * *", limite: 200, antiguedadSegundos: 30 }`. La antigüedad evita tocar lo que cambió hace poco y puede estar en vuelo. |
| `alRevisar`, `alFallar`, `log` | Avisos y registro. Conectarlos a las alertas reales es tarea de quien despliega. |

Si la cola `facturacion.reprocesar` ya existía con otra política, `iniciar()` falla con un mensaje claro: la política no se puede cambiar una vez creada.

## Cómo está probado, y qué falta

- `pnpm test:pg` (levanta un Postgres descartable, ver `@app/billing-core`) o `TEST_DATABASE_URL=postgres://… pnpm test`: **18 pruebas contra un Postgres real y pg-boss de verdad**, con el
  ARCA simulado. No corren con PGlite (pg-boss necesita conexiones reales). Sin `TEST_DATABASE_URL` se saltean. Cubren: retomar un pendiente, deduplicar, el barrido en varias
  instituciones con un usuario de login de la aplicación, reintentos con espera, reintentos agotados (el comprobante no se pierde y el barrido lo recupera), revisión humana, rechazo,
  esperar turno sin gastar reintentos (y su tope), comprobante inexistente y pedido mal formado, dos workers sobre la misma cola, la política de la cola, y arranque y apagado.
  Las pruebas afirman sobre el **camino** que siguió el trabajo (con el registro del worker), no solo sobre el resultado final: una versión anterior de dos de ellas pasaba también cuando el
  código reintentaba lo que no tiene arreglo.
- Se probó rompiendo a propósito 15 decisiones del worker; las 15 ponen rojo al menos una prueba.
- Al escribirlas apareció un defecto real: con varios comprobantes de la misma secuencia procesándose a la vez, esperar el turno gastaba los reintentos y disparaba la alarma de "fallido" por
  una contención normal. Es la razón de la fila de `SECUENCIA_OCUPADA` de arriba.

**Lo que NO está probado ni resuelto:**
- **La API todavía no encola.** Hoy `POST /comprobantes/:id/emitir` responde 202 pero nadie llama a `encolar`: lo recupera el barrido (hasta un minuto de demora). Falta conectarlos.
- **Contención por secuencia:** el tope de espera funciona, pero lo ideal sería que pg-boss no despache dos comprobantes de la misma secuencia a la vez (concurrencia por grupo: `group`). Hoy se resuelve esperando y reencolando.
- **Dos workers, pero en el mismo proceso de prueba** (dos instancias de pg-boss sobre el mismo esquema). Varios procesos o máquinas distintas no se probaron.
- **Postgres:** probado con PostgreSQL 18, con conexiones directas. No con un pooler (pgBouncer) ni con una réplica.
- pg-boss crea y migra su propio esquema al arrancar (`start()`): el usuario de su conexión necesita permisos para eso. Lo prudente es un usuario propio para la cola, separado del de la aplicación.
- **ARCA real:** el worker corrió solo contra el simulador.
- Qué hacer con los trabajos de la cola de fallidos más allá del aviso (se conservan 30 días) es una decisión operativa que no está tomada.
