# @app/billing-core

El orquestador de la emisión: lleva un comprobante de BORRADOR a AUTORIZADO (o RECHAZADO) hablando con ARCA, y deja la base
siempre consistente aunque ARCA falle, se corte la red o se caiga el proceso. No depende de ningún framework HTTP.

## El flujo

```
crearBorrador ──► emitirComprobante(clave de idempotencia)
                    1. solicitud (idempotencia) + BORRADOR → PENDIENTE
                    2. ¿último número en ARCA?  ──► reserva el número y deja el intento ENVIANDO en la base, ANTES de enviar
                    3. FECAESolicitar
                    4. según la respuesta:
                         A  → AUTORIZADO  (intento, autorización, secuencia y comprobante en UNA transacción) → PDF
                         R  → RECHAZADO
                         ✗  (timeout, caída, Fault, 5xx, ilegible, error inesperado) → RESULTADO_INCIERTO → conciliar
```

`procesarPendientes` es lo que correría un worker (pg-boss): retoma, en orden, lo que quedó PENDIENTE, ENVIANDO o incierto.

## Las decisiones que importan

**Un resultado incierto nunca se reenvía a ciegas.** Se concilia con `FECompConsultar` en ese número:
ARCA lo tiene y es el nuestro → se registra el CAE de ARCA · no lo tiene → se descarta el intento y se reenvía con el mismo número ·
tiene otro comprobante (importe, documento, fecha, concepto) → **revisión humana**, jamás se asume que es nuestro ·
no se pudo consultar → sigue incierto. Mientras hay un intento abierto, esa secuencia espera: el siguiente comprobante
queda `PENDIENTE (SECUENCIA_OCUPADA)`.

**El número lo da ARCA.** Antes de reservar se consulta el último autorizado. Secuencia nueva: se adopta ese número. Si no
coincide con el de la base (otro sistema emitió por fuera), la secuencia se **bloquea** y el comprobante pasa a
`REVISION_REQUERIDA`; se destraba con `sincronizarSecuencia` + `resolverRevision`. Solo avanza: si ARCA informa un número menor
que la base es una anomalía a investigar. Un intento abierto tiene prioridad sobre esta comparación (si no, un envío
incierto que ARCA sí procesó se confundiría con una inconsistencia).

**Idempotencia.** Misma clave → mismo resultado, sin volver a ARCA. Misma clave para otro comprobante o contenido →
`ConflictoIdempotencia`. Otra clave para un comprobante ya pedido → `EstadoInvalido`.

**El PDF nunca compromete lo fiscal.** Se genera después de autorizar; si falla (p. ej. al emisor le faltan datos fiscales) queda
`documentos_comprobante.estado = ERROR` y se regenera con `generarDocumento`, que da el mismo archivo byte a byte.

**Errores 6xx de ARCA** (token, CUIT, permisos) no dicen nada del comprobante: el intento se descarta y queda PENDIENTE.
Un error de cabecera de otro tipo (p. ej. punto de venta no habilitado) es un rechazo definitivo.

## Piezas

| | |
|---|---|
| `crearBorrador` | Valida lo que ARCA va a exigir antes de escribir: un borrador imposible de autorizar no llega a existir. |
| `emitirComprobante`, `continuarEmision`, `conciliar`, `procesarPendientes` | El flujo. |
| `resolverRevision`, `sincronizarSecuencia` | Operación humana sobre lo que quedó en revisión. |
| `generarDocumento`, `leerDocumento` | PDF y QR (de `@app/billing-pdf`), con verificación de integridad por sha256. |
| `registrarCredencial`, `DbTicketStore`, `crearFabricaGateway` | Certificado y clave cifrados (AES-256-GCM) y ticket de WSAA en la base, con lock de Postgres. |
| `AlmacenMemoria`, `AlmacenDisco` | Dónde se guardan los PDF (pruebas). Producción: `AlmacenS3` de [`@app/billing-almacen-s3`](../billing-almacen-s3). |

El `Contexto` inyecta la transacción (`withOrg` + rol `app_facturacion`), el gateway de ARCA, el almacén y el reloj.

## Cómo se prueba

`pnpm --filter @app/billing-core test`: Postgres real (PGlite) con las migraciones + ARCA simulado, sin mocks de la lógica.
Incluye la **matriz de 3 condiciones de emisor × 27 tipos**, donde cada comprobante autorizado se verifica contra ARCA y su PDF
se decodifica (el QR leído del PDF coincide con lo que ARCA tiene). Las pruebas de mutación hechas durante el desarrollo
(romper a propósito la espera de secuencia, el manejo de lo incierto y la comparación al conciliar) se ponen rojas.

## Límites conocidos

- **PGlite tiene una sola conexión**: no ejercita el bloqueo real entre conexiones (`FOR UPDATE`, advisory locks, carreras
  sobre índices únicos). La lógica está pensada para eso, pero hay que probarla contra un Postgres real antes de producción.
- No hay worker: `procesarPendientes` hay que invocarlo (cron, pg-boss). Procesa por orden de creación del comprobante.
- Si ARCA rechaza un token que nosotros creemos vigente, hoy no se invalida el ticket guardado.
- Retención de `respuesta_cruda` y `payload_enviado` (datos personales del receptor): sin decidir (ver `@app/billing-db`).
