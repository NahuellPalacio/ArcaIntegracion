# @app/arca

Adaptador de ARCA (WSAA + WSFEv1 v4.8). No depende de NestJS ni de la base de datos: la app le inyecta el almacén de tickets y el transporte.

## Qué hace

- `login()` / `ensureTicket()`: arma el TRA, lo firma como CMS (SHA-256, node-forge) y obtiene el ticket (12 h). `ensureTicket` serializa la renovación con un `TicketStore.withLock` (en Postgres: `pg_advisory_xact_lock`).
- `Wsfev1Client`: `caeSolicitar` (un comprobante por request), `compConsultar`, `compUltimoAutorizado`, `feDummy` y los catálogos (`getCondicionIvaReceptor`, `getPtosVenta`, etc.).
- Importes siempre como string decimal; la validación local usa BigInt (sin floats).
- `CondicionIVAReceptorId` es obligatorio (manual 4.8, RG 5616).

## Resultado incierto

`caeSolicitar` lanza `ArcaUncertainResultError` ante timeout, caída, SOAP Fault o respuesta ilegible, y marca `uncertain: true` ante errores 500/501/502. En esos casos **no reenviar**: conciliar con `compConsultar` (si devuelve `null`, ARCA no lo tiene).

## Qué está verificado contra ARCA real (homologación, 2026-12-05)

- **WSAA:** la firma CMS (SHA-256) de `signTra` es aceptada, junto con la URL y el SOAPAction `""` de `loginCms`, y la respuesta se parsea bien.
- **Un ticket por certificado y servicio:** con uno vigente, ARCA responde `ns1:coe.alreadyAuthenticated` ("El CEE ya posee un TA valido para el acceso al WSN solicitado"). Por eso hay que **guardar el ticket**: si se pierde, no hay forma de pedir otro hasta que venza (12 h). Por la misma razón `ensureTicket` no renueva antes de tiempo (margen 0): un ticket es vigente hasta que vence, porque un login anticipado solo lograría que ARCA lo rechace y demore las emisiones.
- **FEDummy** responde.
- **Un catálogo vacío** (p. ej. un CUIT sin puntos de venta para web services) llega como `602 "Sin Resultados: - Metodo FEParamGetPtosVenta"`. `list()` lo trata como lista vacía.
- **Todos los catálogos `FEParamGet*` se parsean bien** con las respuestas reales (36 tipos de comprobante, 36 de documento, 6 de IVA, 49 monedas, 11 tributos, 3 conceptos, condición IVA del receptor por clase A/B/C). Están capturados en `@app/arca-sim`.
- **No existe la clase M**: los códigos 51 a 54 son comprobantes A con leyenda "Operación Sujeta a Retención". La Factura E (19/20/21) no figura en el catálogo de WSFEv1.
- **`FECompUltimoAutorizado` responde `0` para cualquier punto de venta (1, 2, 99, 12345) y para los 36 tipos**, esté o no registrado: no sirve para saber qué puede emitir un CUIT. (`scripts/sondeo-tipos.ts`.)

## Qué falta validar contra homologación

El formato real de `Observaciones`, `FECAESolicitar` y `FECompConsultar` (hace falta emitir al menos un comprobante de prueba), cómo trata ARCA un punto de venta no registrado al emitir, y qué tipos admite cada condición de emisor. El simulador (`@app/arca-sim`) modela eso de memoria del manual.

```
ARCA_CUIT=... ARCA_CERT=./homo.crt ARCA_KEY=./homo.key ARCA_PTO_VTA=1 ARCA_CBTE_TIPO=11 pnpm smoke
ARCA_CAPTURAR=1 ...                      # además guarda las respuestas en certs/captura-homologacion.json
```

`pnpm sondeo` (solo lectura) pregunta el último autorizado de cada tipo del catálogo y guarda el resultado en `certs/sondeo-tipos-homologacion.json`.

El script **no emite comprobantes**. Guarda el ticket en `certs/ticket-homologacion.json` (en `.gitignore`) y lo reutiliza; cada paso se informa por separado.
