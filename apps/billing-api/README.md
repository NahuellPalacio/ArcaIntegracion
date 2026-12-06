# @app/billing-api

API HTTP mínima (Fastify) sobre `@app/billing-core`, para probar todo sin ARCA. Es una capa fina: toda la lógica está en el
core, así que esta API se puede reemplazar por el módulo NestJS de la app real sin reescribir nada.

## Levantarlo

```
pnpm --filter @app/billing-api dev          # Postgres (PGlite) + ARCA simulado por HTTP + API, todo en memoria
pnpm --filter @app/billing-api recorrido    # recorrido guiado: 8 casos de punta a punta, guarda los PDF en ./out
pnpm --filter @app/billing-api test
```

`dev` imprime la organización, el usuario, el emisor de prueba y las rutas. El recorrido ejecuta: factura A, nota de crédito
que la anula, factura B, un rechazo por regla de ARCA, idempotencia, respuesta perdida con ARCA que sí autorizó, pedido
perdido antes de llegar, y 502 con ARCA sin atender consultas; y al final comprueba que **la base y ARCA coinciden**.

## Rutas

| | |
|---|---|
| `POST /comprobantes` | Crea un borrador. 201, o 400 (cuerpo inválido), 422 (importes que no cierran), 404 (emisor inexistente). |
| `POST /comprobantes/:id/emitir` | Pide el CAE. **`Idempotency-Key` obligatoria.** 200 si terminó (AUTORIZADO o RECHAZADO), **202** si sigue en marcha. |
| `GET /comprobantes/:id` | Estado actual. |
| `GET /comprobantes/:id/pdf` · `POST …/pdf` | Baja el PDF · lo regenera sin tocar ARCA. |
| `POST /comprobantes/:id/conciliar` · `…/revision` | Conciliar un incierto · resolver una revisión (`REINTENTAR` o `RECHAZAR`). |
| `POST /procesar-pendientes` | Lo que correría un worker. |
| `POST /secuencias/sincronizar` | Alinea una secuencia con el último número de ARCA. |
| `POST /dev/sim/fallas` · `GET /dev/sim/llamadas` · `GET /dev/sim/autorizados` · `POST /dev/sim/ultimo` | Solo con simulador: programar fallas y ver qué recibió ARCA. |

Los errores tienen la forma `{ codigo, mensaje }`; los 500 no filtran detalles internos.

## ⚠ Autenticación: solo desarrollo

La identidad llega en las cabeceras `x-organizacion-id` y `x-usuario-id`, **sin ninguna verificación**. La app real tiene que
derivar la institución y el usuario de su sesión, nunca de lo que mande el cliente: de eso depende el aislamiento entre
instituciones.
