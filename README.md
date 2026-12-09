# Integración con ARCA (facturación electrónica)

Monorepo pnpm. Todo se puede probar sin certificado ni conexión a ARCA.

| Paquete | Qué es |
|---|---|
| [`@nahuellpalacio/arca`](packages/arca) | Adaptador de ARCA: WSAA (firma CMS) y WSFEv1 v4.8. |
| [`@nahuellpalacio/billing-db`](packages/billing-db) | Modelo de datos con RLS por institución, idempotencia, inmutabilidad y transiciones de estado. |
| [`@nahuellpalacio/billing-pdf`](packages/billing-pdf) | PDF y QR de los 27 tipos de comprobante. |
| [`@nahuellpalacio/arca-sim`](packages/arca-sim) | ARCA simulado (WSAA + WSFEv1) con fallas programables. **Es un modelo, no ARCA.** |
| [`@nahuellpalacio/billing-core`](packages/billing-core) | El orquestador de la emisión: idempotencia, resultado incierto, conciliación, numeración, PDF. |
| [`@nahuellpalacio/billing-api`](apps/billing-api) | API HTTP mínima para probar todo. |

## Primeros pasos

```
corepack pnpm@10.28.0 install          # o: npm i -g pnpm@10.28.0
pnpm test                              # ~420 pruebas
pnpm typecheck
pnpm --filter @nahuellpalacio/billing-api recorrido     # recorrido guiado de punta a punta; guarda los PDF en apps/billing-api/out
pnpm --filter @nahuellpalacio/billing-api dev           # banco de pruebas con API
pnpm --filter @nahuellpalacio/billing-api emitir-homologacion   # un comprobante de prueba contra ARCA homologación (por defecto solo muestra el plan)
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

**Verificado contra ARCA real, emitiendo (homologación, 2026-12-06):** una Factura C (tipo 11, punto de venta 1, consumidor final, $1000,00) fue **aprobada**, y `FECompConsultar` devolvió el mismo comprobante (mismo CAE, vencimiento, número, fecha de proceso e importes). El PDF generado con esos datos tiene un QR que se decodifica y coincide con lo registrado en ARCA. Hallazgos que corrigieron el código:
- El detalle de la respuesta de `FECAESolicitar` se llama `FECAEDetResponse`, no `FEDetResponse`. El parser y el simulador compartían el error: los tests pasaban y ARCA real hubiera dejado todo en revisión. Ahora hay tests con las respuestas reales (`packages/arca/test/fixtures`).
- Una aprobación sin observaciones **no trae** el elemento `Observaciones`.
- `FECompConsultar` devuelve los importes sin decimales (`1000`) y sí trae `CondicionIVAReceptorId`, aunque el manual no lo documenta.
- ARCA aceptó emitir en el punto de venta 1 aunque `FEParamGetPtosVenta` lo devuelve vacío, y aceptó una Factura C de este CUIT (qué condición tiene el CUIT en ARCA no está verificado).
- En esa emisión el CAE venció a los 10 días (observado en todas las aprobaciones de ese día).

**Verificado contra ARCA real, segunda ronda (2026-12-06):** con el orquestador corregido, el camino completo funciona (autoriza, consulta, concilia y genera el PDF en una corrida): Factura C nº 2 y Factura B nº 1 (con IVA 21 %, total $1210,00), ambas con `FECompConsultar` coincidente.
- **ARCA aceptó una Factura B y una Factura C del mismo CUIT.** El simulador rechazaría una de las dos según la condición del emisor, así que esa regla del simulador (un modelo) **no se cumple en homologación para este CUIT**. No se sabe si en producción sí.
- **Rechazos reales, dos formatos distintos** (ambos con `Resultado R` y `<CAE />` vacío):
  - `10016` ("El numero o fecha del comprobante no se corresponde con el proximo a autorizar") llegó en `<Errors>`, **afuera** del detalle. Se provocó con una fecha 60 días atrás: ARCA no dio un error específico de ventana de fechas, usó el mismo código que para una numeración fuera de orden.
  - `10242` ("El campo Condicion IVA receptor no es un valor permitido") llegó en `<Observaciones><Obs>`, **dentro** del detalle. Se provocó con `CondicionIVAReceptorId` 99.
- **ARCA no validó el CUIT del receptor:** aprobó un `DocTipo 80` con CUIT de dígito verificador inválido (y combinado con condición "consumidor final") sin ninguna observación. Por eso la validación es nuestra: `assertComprobante` (y con él `crearBorrador` y la API, que responde 422) rechaza localmente un CUIT, CUIL o CDI de receptor (DocTipo 80, 86, 87) cuyo dígito verificador no cierra, sin repetir el número en el mensaje. Valida el **formato**: que la persona exista en el padrón lo consulta ARCA (observación `10017` en la Factura A), y no lo validamos nosotros.
- Un rechazo no consumió el número: el siguiente comprobante autorizado siguió la numeración.

**Verificado contra ARCA real, tercera ronda (2026-12-06):** los tres tipos de comprobante que faltaban fueron autorizados, cada uno con `FECompConsultar` coincidente y su PDF:
- **Nota de crédito C** (tipo 13) con `CbtesAsoc` apuntando a la Factura C nº 2: ARCA aceptó el formato del pedido.
- **Factura A** (tipo 1) con dos alícuotas de IVA (10,5 % y 21 %) y una percepción de Ingresos Brutos (`Tributos`): total $1792,50. ARCA aceptó el orden de `Tributos` e `Iva` del pedido.
- **Factura C de servicios** (concepto 2) con `FchServDesde`, `FchServHasta` y `FchVtoPago`.
- **Aprobación con observaciones**, formato real: `Resultado A` y `<Observaciones><Obs>` dentro del detalle, antes del CAE. La Factura A salió con la observación `10017` ("DocNro … no se encuentra registrado en los padrones de AFIP o se encuentra inactivo"): ARCA sí consulta el padrón del receptor en la Factura A (observa, no rechaza), pero no lo hizo en la Factura C con un CUIT inválido.

**No verificado, depende de seguir emitiendo en homologación (fase C):**
- Otros códigos de rechazo y observaciones; solo se vieron `10016`, `10242` y `10017`.
- Qué tipos admite cada condición de emisor en producción, y las leyendas legales de cada tipo de PDF.
- Notas de débito, comprobantes en moneda extranjera, y los tipos FCE MiPyME y de uso especial.
- Que el QR se escanee con un celular y con el validador de ARCA (decodifica bien, pero no se escaneó con la app).

**Verificado contra un Postgres real (18, con un pool de conexiones) y el ARCA simulado:** 7 pruebas de concurrencia (`pnpm --filter @nahuellpalacio/billing-core test:pg`,
sin Docker): 8 comprobantes de la misma secuencia a la vez, la misma clave de idempotencia y claves distintas sobre el mismo comprobante,
un solo login con muchas conexiones, 3 workers simultáneos y aislamiento entre instituciones con conexiones reutilizadas. No se encontró ningún
defecto. Rompiendo a propósito las protecciones, las pruebas detectan el advisory lock del ticket y el `FOR UPDATE` al reservar el número (carreras
que PGlite, con una sola conexión, no puede ver). **No detectan** el `FOR UPDATE` de `sincronizarSecuencia` ni los índices únicos parciales
(`solicitudes_una_activa_uk`, `intentos_secuencia_abierta_uk`): probablemente son defensas redundantes con otras capas, pero no está probado.
Y es el simulador de ARCA, no ARCA: lo que se ejercita es la base y el orquestador.

## Secretos

`certs/` (clave privada y CSR de homologación) está en `.gitignore`, igual que `*.key`, `*.crt` y `*.pem`. La clave privada
nunca se pega en un chat ni se sube al repositorio. En la base se guarda cifrada (AES-256-GCM, atada al emisor).

## Publicación en npm

`@nahuellpalacio/arca`, `billing-db`, `billing-pdf`, `billing-core` y `arca-sim` se publican en npm con acceso público; los consume
PagitoPacientes. `apps/billing-api` no se publica. Cada paquete compila a `dist/` (ESM + `.d.ts`, Node 22) y publica solo `dist/`, el
README y, en `billing-db`, `drizzle/` (migraciones y journal). Los paquetes se dependen entre sí como `peerDependencies`, para que la
app tenga una sola copia de cada uno y de `drizzle-orm`.

```
pnpm build                              # dist/ de cada paquete
pnpm -r exec pnpm pack --pack-destination ../../tarballs   # para probar los tarballs antes de publicar
npm login
pnpm -r publish --access public         # en orden de dependencias; workspace:^ se publica como ^<versión>
```

Versión en bloque: subir la misma versión en los cinco `package.json` antes de publicar.

## Licencia

MIT. Ver [LICENSE](LICENSE); cada paquete publicado lleva su copia.
