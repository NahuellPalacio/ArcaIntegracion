# @nahuellpalacio/billing-api

API HTTP mínima (Fastify) sobre `@nahuellpalacio/billing-core`, para probar todo sin ARCA. Es una capa fina: toda la lógica está en el
core, así que esta API se puede reemplazar por el módulo NestJS de la app real sin reescribir nada.

## Levantarlo

```
pnpm --filter @nahuellpalacio/billing-api dev          # Postgres (PGlite) + ARCA simulado por HTTP + API, todo en memoria
pnpm --filter @nahuellpalacio/billing-api recorrido    # recorrido guiado: 8 casos de punta a punta, guarda los PDF en ./out
pnpm --filter @nahuellpalacio/billing-api test
```

`dev` imprime la organización, el usuario, el emisor de prueba y las rutas. El recorrido ejecuta: factura A, nota de crédito
que la anula, factura B, un rechazo por regla de ARCA, idempotencia, respuesta perdida con ARCA que sí autorizó, pedido
perdido antes de llegar, y 502 con ARCA sin atender consultas; y al final comprueba que **la base y ARCA coinciden**.

## Emitir un comprobante de prueba en ARCA (homologación)

```
pnpm --filter @nahuellpalacio/billing-api emitir-homologacion
```

Pasa por el mismo orquestador de producción (borrador validado → número según ARCA → `FECAESolicitar` → `FECompConsultar` → PDF), pero emite **un solo comprobante por corrida** y es cauteloso a propósito, porque un comprobante autorizado no se borra (solo se anula con una nota de crédito) y ARCA da un único ticket de 12 h:

- **Por defecto es un plan**: valida el comprobante, muestra el pedido exacto que enviaría y **no llama a ARCA**.
- **Emitir** exige `ARCA_PERMITIR_EMISION=1`. **Pedir un ticket nuevo** exige además `ARCA_PERMITIR_LOGIN=1`: son dos permisos distintos. Sin ticket vigente y sin el segundo, se detiene antes de ARCA (código 3).
- El ticket vive en un archivo con las protecciones de `@nahuellpalacio/arca` (`certs/ticket-homologacion.json` + copia). Nunca se pide uno nuevo a mitad de la emisión.
- Cada intercambio con ARCA se guarda en `certs/capturas-emision/` con Token, Sign y CUIT redactados; el **pedido se escribe antes de enviarlo**. Ahí se ve el formato real de las respuestas (p. ej. `Observaciones`).
- El resultado (también un rechazo) y el PDF quedan en `apps/billing-api/out/homologacion/`. Todo en carpetas ignoradas por git.
- Tras emitir consulta a ARCA el mismo número y verifica que CAE, número e importe coinciden.

Variables:

| | |
|---|---|
| `ARCA_CERT`, `ARCA_KEY` (`ARCA_KEY_PASS`) | Certificado y clave de homologación. Obligatorias. |
| `ARCA_CBTE_TIPO` | Obligatoria y sin valor por defecto, se elige: `6` Factura B, `11` Factura C, `8`/`13` nota de crédito B/C… |
| `ARCA_CUIT` | Opcional: por defecto se toma del certificado (`serialNumber=CUIT …` del subject). Es el **único dato real** del emisor y nunca va al repositorio. |
| `ARCA_PTO_VTA` | Default 1. |
| `ARCA_ASOCIADO_NRO` | Obligatoria en notas de crédito/débito: nº del comprobante que corrigen. |
| `ARCA_CONCEPTO` | `2` (servicios) o `3` (productos y servicios): agrega las fechas del servicio (hoy) y del pago (a 10 días). Sin esto, el concepto de la muestra del tipo. |
| `ARCA_RECUPERAR_NRO` | Recupera un comprobante que ARCA ya autorizó pero que acá no quedó registrado: consulta ese número (solo lectura, nunca emite ni pide ticket), verifica que coincida y genera el PDF. |
| `ARCA_PROVOCAR_RECHAZO` | `fecha-antigua` o `condicion-iva-invalida`: altera el comprobante a propósito para ver cómo rechaza ARCA (solo al emitir). Un CUIT de receptor inválido ya no se puede enviar: lo frena la validación local del dígito verificador. |
| `EMISOR_RAZON_SOCIAL`, `EMISOR_DOMICILIO`, `EMISOR_CONDICION_IVA`, `EMISOR_IIBB`, `EMISOR_INICIO_ACTIVIDADES` | Opcionales. Por defecto son **ficticios** ("EMISOR DE PRUEBA (HOMOLOGACIÓN)", condición según la letra: C → Responsable Monotributo). WSFEv1 no los recibe: solo se imprimen en el PDF. Se pueden pisar para ver el PDF con otros datos. |

Los importes y el detalle son los datos de muestra (ficticios) del tipo elegido, con el receptor como consumidor final en B y C. En la app real, los datos del emisor los carga la institución desde el front y quedan en `emisores` (con RLS por institución), no en el código.

**Límite:** la base es Postgres en memoria (PGlite). Si el proceso muere con la emisión a medias no se puede retomar desde acá: hay que consultar a ARCA (`FECompConsultar`) con el número que quedó en las capturas. Los tests (`test/homologacion.test.ts`) corren contra el simulador.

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
