# Integración con ARCA (facturación electrónica)

Monorepo pnpm. Todo se puede probar sin certificado ni conexión a ARCA.

| Paquete | Qué es |
|---|---|
| [`@app/arca`](packages/arca) | Adaptador de ARCA: WSAA (firma CMS) y WSFEv1 v4.8. |
| [`@app/billing-db`](packages/billing-db) | Modelo de datos con RLS por institución, idempotencia, inmutabilidad y transiciones de estado. |
| [`@app/billing-pdf`](packages/billing-pdf) | PDF y QR de los 27 tipos de comprobante. |
| [`@app/arca-sim`](packages/arca-sim) | ARCA simulado (WSAA + WSFEv1) con fallas programables. **Es un modelo, no ARCA.** |
| [`@app/billing-core`](packages/billing-core) | El orquestador de la emisión: idempotencia, resultado incierto, conciliación, numeración, PDF. |
| [`@app/billing-worker`](packages/billing-worker) | Worker (pg-boss) que retoma lo que no pudo terminar: reintentos con espera, barrido de todas las instituciones, avisos. |
| [`@app/billing-api`](apps/billing-api) | API HTTP mínima para probar todo. |

## Primeros pasos

```
corepack pnpm@10.28.0 install          # o: npm i -g pnpm@10.28.0
pnpm test                              # ~420 pruebas
pnpm typecheck
pnpm --filter @app/billing-api recorrido     # recorrido guiado de punta a punta; guarda los PDF en apps/billing-api/out
pnpm --filter @app/billing-api dev           # banco de pruebas con API
```

## Qué está verificado y qué no

**Verificado (sin ARCA):** el flujo completo de emisión contra un ARCA simulado, incluidos todos los modos de falla (timeout
antes y después de que ARCA procese, 5xx, respuesta ilegible, proceso caído a mitad del envío, ARCA caída, numeración
desfasada, pedidos simultáneos a nivel de lógica); la matriz de 3 condiciones de emisor × 27 tipos; el PDF y el QR (el QR se decodifica del propio
PDF y se compara con lo que ARCA tiene registrado); la reproducibilidad del PDF; el aislamiento entre instituciones.

**Verificado contra ARCA real (homologación, 2026-12-05/06):** la autenticación WSAA (firma CMS, URL, SOAPAction), `FEDummy`, todos
los catálogos `FEParamGet*` (que ahora usan el simulador y el PDF) y `FECompUltimoAutorizado`. Hallazgos que corrigieron el
modelo: no existe la clase M (51 a 54 son A con leyenda), ARCA lista 36 tipos (se cubren 27), y el último autorizado responde 0 para
cualquier punto de venta.

**No verificado, depende de emitir en homologación (fase C):**
- `FECAESolicitar`, `FECompConsultar`, el formato de `Observaciones` y cómo trata ARCA un punto de venta no registrado.
- Qué tipos admite cada condición de emisor (el simulador lo modela de memoria) y las leyendas legales de cada tipo de PDF.
- Que el QR se escanee con un celular y con el validador de ARCA.

**Verificado contra un Postgres real (18, con un pool de conexiones) y el ARCA simulado:** 7 pruebas de concurrencia (`pnpm --filter @app/billing-core test:pg`,
sin Docker): 8 comprobantes de la misma secuencia a la vez, la misma clave de idempotencia y claves distintas sobre el mismo comprobante,
un solo login con muchas conexiones, 3 workers simultáneos y aislamiento entre instituciones con conexiones reutilizadas. No se encontró ningún
defecto. Rompiendo a propósito las protecciones, las pruebas detectan el advisory lock del ticket y el `FOR UPDATE` al reservar el número (carreras
que PGlite, con una sola conexión, no puede ver). **No detectan** el `FOR UPDATE` de `sincronizarSecuencia` ni los índices únicos parciales
(`solicitudes_una_activa_uk`, `intentos_secuencia_abierta_uk`): probablemente son defensas redundantes con otras capas, pero no está probado.
Y es el simulador de ARCA, no ARCA: lo que se ejercita es la base y el orquestador.

## Secretos

`certs/` (clave privada y CSR de homologación) está en `.gitignore`, igual que `*.key`, `*.crt` y `*.pem`. La clave privada
nunca se pega en un chat ni se sube al repositorio. En la base se guarda cifrada (AES-256-GCM, atada al emisor).
