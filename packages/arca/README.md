# @nahuellpalacio/arca

Adaptador de ARCA (WSAA + WSFEv1 v4.8). No depende de NestJS ni de la base de datos: la app le inyecta el almacén de tickets y el transporte.

## Qué hace

- `login()` / `ensureTicket()`: arma el TRA, lo firma como CMS (SHA-256, node-forge) y obtiene el ticket (12 h). `ensureTicket` serializa la renovación con un `TicketStore.withLock` (en Postgres: `pg_advisory_xact_lock`).
- `Wsfev1Client`: `caeSolicitar` (un comprobante por request), `compConsultar`, `compUltimoAutorizado`, `feDummy` y los catálogos (`getCondicionIvaReceptor`, `getPtosVenta`, etc.).
- Importes siempre como string decimal; la validación local usa BigInt (sin floats).
- `CondicionIVAReceptorId` es obligatorio (manual 4.8, RG 5616).
- Padrón (`src/padron.ts`): `PadronA13Client.getPersona` (Consulta a Padrón Alcance 13, manual v1.4: nombre o razón social y los domicilios fiscal y legal/real) y `ConstanciaInscripcionClient.getPersona` (constancia de inscripción `getPersona_v2`, manual V.4.1: impuestos inscriptos). `condicionIvaSugerida()` deduce la condición frente al IVA: 20 (monotributo) y 30 (IVA) salen del manual; 32 (IVA exento) y 34 (no alcanzado) no están en el manual, se toman de lo que usan otras bibliotecas y también se reconocen por la descripción. Cada servicio pide su propio ticket (`ws_sr_padron_a13`, `ws_sr_constancia_inscripcion`) y el certificado tiene que tenerlo autorizado. Los SOAP Fault documentados se traducen a `ArcaPadronError` (`inexistente`, `inactiva`, `no-autorizado`, `invalida`). **No verificado contra ARCA real**: armado según los manuales.

## Resultado incierto

`caeSolicitar` lanza `ArcaUncertainResultError` ante timeout, caída, SOAP Fault o respuesta ilegible, y marca `uncertain: true` ante errores 500/501/502. En esos casos **no reenviar**: conciliar con `compConsultar` (si devuelve `null`, ARCA no lo tiene).

## Qué está verificado contra ARCA real (homologación, 2026-12-05)

- **WSAA:** la firma CMS (SHA-256) de `signTra` es aceptada, junto con la URL y el SOAPAction `""` de `loginCms`, y la respuesta se parsea bien.
- **Un ticket por certificado y servicio:** con uno vigente, ARCA responde `ns1:coe.alreadyAuthenticated` ("El CEE ya posee un TA valido para el acceso al WSN solicitado"). Por eso hay que **guardar el ticket**: si se pierde, no hay forma de pedir otro hasta que venza (12 h). Por la misma razón `ensureTicket` no renueva antes de tiempo (margen 0): un ticket es vigente hasta que vence, porque un login anticipado solo lograría que ARCA lo rechace y demore las emisiones.
- **FEDummy** responde.
- **Un catálogo vacío** (p. ej. un CUIT sin puntos de venta para web services) llega como `602 "Sin Resultados: - Metodo FEParamGetPtosVenta"`. `list()` lo trata como lista vacía.
- **Todos los catálogos `FEParamGet*` se parsean bien** con las respuestas reales (36 tipos de comprobante, 36 de documento, 6 de IVA, 49 monedas, 11 tributos, 3 conceptos, condición IVA del receptor por clase A/B/C). Están capturados en `@nahuellpalacio/arca-sim`.
- **No existe la clase M**: los códigos 51 a 54 son comprobantes A con leyenda "Operación Sujeta a Retención". La Factura E (19/20/21) no figura en el catálogo de WSFEv1.
- **`FECompUltimoAutorizado` responde `0` para cualquier punto de venta (1, 2, 99, 12345) y para los 36 tipos**, esté o no registrado: no sirve para saber qué puede emitir un CUIT. (`scripts/sondeo-tipos.ts`.)

## Verificado emitiendo en homologación (2026-12-06)

Una Factura C (tipo 11, punto de venta 1, consumidor final) fue aprobada por `FECAESolicitar` y `FECompConsultar` devolvió el mismo comprobante. Las respuestas reales están en `test/fixtures/` (CUIT redactado) y `test/respuestas-reales.test.ts` las parsea:

- **El detalle de `FECAESolicitar` es `FeDetResp → FECAEDetResponse`** (no `FEDetResponse`: error que compartían el parser y el simulador). Trae `Resultado`, `CAE`, `CAEFchVto`, `CbteDesde`/`CbteHasta`/`CbteFch`; la cabecera trae `FchProceso`, `Reproceso` y `Resultado`.
- Una aprobación limpia **no trae `Observaciones`**.
- **`FECompConsultar`**: `ResultGet` con el CAE en `CodAutorizacion`, el vencimiento en `FchVto`, importes **sin decimales** (`1000`) y `CondicionIVAReceptorId` (el manual 4.8 no lo documenta).
- ARCA aceptó emitir en el punto de venta 1 aunque `FEParamGetPtosVenta` lo devuelve vacío.

Un rechazo llega con `Resultado R`, `<CAE />` vacío y el motivo en uno de **dos lugares distintos**, y el parser lee ambos:
- `<Errors><Err><Code>…</Code><Msg>…</Msg></Err></Errors>` al final del resultado, fuera del detalle (visto: `10016`).
- `<Observaciones><Obs><Code>…</Code><Msg>…</Msg></Obs></Observaciones>` dentro de `FECAEDetResponse` (visto: `10242`).

Una aprobación **con observaciones** trae `Resultado A`, el CAE y `<Observaciones><Obs>` dentro del detalle (visto: `10017`, receptor de una Factura A que no figura en los padrones). La observación informa, no rechaza.

ARCA aceptó una Factura B y una C del mismo CUIT, y aprobó un `DocTipo 80` con CUIT de dígito verificador inválido sin observaciones (en una Factura C; en una A, ARCA sí observó que el CUIT no estaba en los padrones). Por eso `assertComprobante` valida el dígito verificador del receptor (`esCuitValido`, DocTipo 80, 86 y 87). También aceptó el formato del pedido con `CbtesAsoc` (nota de crédito), `Tributos` + `Iva` con dos alícuotas, y las fechas de servicio (concepto 2).

## Qué falta validar contra homologación

Otros códigos de rechazo y observaciones (solo se vieron `10016` y `10242`), y qué tipos admite cada condición de emisor en producción (en homologación, este CUIT emitió B y C). El simulador (`@nahuellpalacio/arca-sim`) modela eso de memoria del manual.

```
ARCA_CUIT=... ARCA_CERT=./homo.crt ARCA_KEY=./homo.key ARCA_PTO_VTA=1 ARCA_CBTE_TIPO=11 pnpm smoke
ARCA_CAPTURAR=1 ...                      # además guarda las respuestas en certs/captura-homologacion.json
```

`pnpm sondeo` (solo lectura) pregunta el último autorizado de cada tipo del catálogo y guarda el resultado en `certs/sondeo-tipos-homologacion.json`.

El script **no emite comprobantes**. Guarda el ticket en `certs/ticket-homologacion.json` (en `.gitignore`) y lo reutiliza; cada paso se informa por separado.

### Protecciones del ticket (scripts)

ARCA da un solo ticket de 12 h por certificado y servicio, y si se pierde hay que esperar a que venza. Por eso los scripts (`src/ticket-archivo.ts`):

- **No piden un ticket nuevo sin permiso.** Si no hay un ticket vigente guardado, se detienen antes de llamar a ARCA (código de salida 3). Para pedirlo a propósito: `ARCA_PERMITIR_LOGIN=1`. El permiso autoriza, no obliga: con un ticket vigente no se hace login.
- **Guardan de forma segura.** Archivo temporal + renombrado, y se vuelve a leer lo escrito. Además dejan una copia en `ticket-homologacion.json.bak`; si el principal se daña, se usa la copia.
- **Si no se puede guardar, frenan** (código 4) e intentan dejar una copia de emergencia en la carpeta temporal del sistema; el mensaje dice dónde.
- **Un archivo dañado no cuenta como "sin ticket"**: se informa y no se pide otro por las dudas.
- **Sin margen de renovación.** Un ticket es vigente hasta que vence: pedir otro antes da `coe.alreadyAuthenticated`.

El formato del archivo es el JSON del ticket, igual que antes: uno copiado desde otra PC sirve tal cual. Tests: `test/ticket-archivo.test.ts`.
