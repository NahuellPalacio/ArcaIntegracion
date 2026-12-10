# @nahuellpalacio/arca-sim

ARCA simulado (WSAA + WSFEv1) para probar de punta a punta sin certificado ni red. Habla SOAP: el cliente real de `@nahuellpalacio/arca`
(`login`, `ensureTicket`, `Wsfev1Client`) funciona contra él sin cambios.

> ⚠ **Los catálogos son reales, las reglas siguen siendo un modelo.** Los catálogos (tipos de comprobante, documento, IVA,
> monedas, tributos, conceptos, condiciones de IVA por clase) se sirven desde `src/captura-homologacion.ts`, capturado de ARCA
> homologación el 2026-12-05 (regenerar con `pnpm importar-captura`). En cambio, qué tipos admite cada condición de emisor, las
> ventanas de fecha y el resto de las validaciones de `FECAESolicitar` están modelados de memoria del manual y se contrastan
> emitiendo en homologación. Los códigos de error propios van en el rango **9xxxx** con el prefijo `[SIM]` para que nadie los
> confunda con los de ARCA.

## Qué hace

**WSAA** — verifica de verdad la firma CMS que genera `signTra` (digest del contenido + firma RSA sobre los atributos
autenticados), la vigencia del certificado y la ventana del TRA. Entrega un ticket de 12 h y responde
`coe.alreadyAuthenticated` si ya hay uno vigente para ese certificado, como ARCA.

**WSFEv1** — `FEDummy`, `FECompUltimoAutorizado`, `FECompConsultar`, `FECAESolicitar` y los `FEParamGet*`. Con estado: la
numeración avanza solo con las aprobaciones, un número repetido se rechaza (10016), y `FECompConsultar` devuelve el CAE
guardado. Un rechazo no consume número.

**Reglas que aplica a cada comprobante** (todas modeladas, ver `src/catalogos.ts` y `src/reglas.ts`): tipos que admite cada
condición de emisor (RI / Monotributo / Exento), numeración, importes, IVA contra alícuota, receptor (CUIT en clase A),
condición de IVA del receptor por clase, ventana de fecha (5 días productos, 10 servicios), comprobante asociado en notas de
crédito/débito (debe existir), CBU en FCE. Junta **todos** los motivos de rechazo, como ARCA.

**Padrón** — `getPersona` del A13 y `getPersona_v2` de la constancia de inscripción, con la forma de los ejemplos de los
manuales. Exige el ticket del servicio correspondiente y que `cuitRepresentada` sea la del ticket; responde los errores
documentados (inexistente, inactiva, id inválido, token inválido). `PADRON_PRUEBA` trae personas inventadas: una obra social
exenta (30111111118), una prepaga responsable inscripta (30222222229), un monotributista (20333333334) y una CUIT inactiva
(30444444440); se cargan con `new ArcaSim({ padron: PADRON_PRUEBA })` o `cargarPadron()`. `EmisorSim.servicios` limita qué
servicios autoriza el WSAA simulado (default: `wsfe` y los dos de padrón). El formato de los SOAP Fault del padrón no está en los
manuales (los textos sí).

## Fallas que se pueden programar

```ts
sim.programar("FECAESolicitar", { tipo: "timeout-despues" });
```

| `tipo` | Qué pasa en ARCA | Qué ve el cliente |
|---|---|---|
| `timeout` | no procesa | se pierde el pedido |
| `timeout-despues` | **procesa y autoriza** | se pierde la respuesta |
| `infra` (500/501/502) | no procesa | error de infraestructura |
| `infra-despues` | **procesa y autoriza** | error de infraestructura |
| `http-500`, `soap-fault`, `basura` | no procesa | respuesta inutilizable |
| `lento` `{ ms }` | procesa tarde | el cliente se rinde por timeout |
| `rechazar` `{ obs }` | rechaza | R con esas observaciones |
| `aprobar-con-observaciones` `{ obs }` | aprueba | A con observaciones |

Los dos casos "…después" son los peligrosos: ARCA ya registró el comprobante y el cliente no lo sabe. Se pueden apuntar a un
comprobante puntual con `{ cuando: (p) => p.nro === 2 }`. Otros controles: `fijarUltimo` (simula que otro sistema emitió por
fuera), `autorizado()`, `todosLosAutorizados()`, `llamadas` y `llamadasA(método)`.

## Cómo se usa

```ts
const sim = new ArcaSim({ ahora: () => reloj });                 // reloj inyectable
sim.registrarEmisor({ cuit, condicion: "RI", ptosVenta: [1], certPem });
await login({ env: "homologacion", certPem, privateKeyPem, transport: sim.transport });  // en proceso

const { url, close } = await sim.listen(4010);                   // o por HTTP: /wsaa y /wsfev1
const transport = ArcaSim.transportHacia(url);
```

`crearCertificadoPrueba({ cuit })` genera un certificado autofirmado con el CUIT en el `serialNumber`, como los de ARCA.

## Qué ya es real y qué falta contrastar

Real (capturado o confirmado contra ARCA): los catálogos; `coe.alreadyAuthenticated` y su mensaje; el `602 Sin Resultados` de
un catálogo vacío; que `FECompUltimoAutorizado` responde 0 para cualquier punto de venta y para los 36 tipos; que no existe la
clase M (51 a 54 son A con leyenda). El simulador solo aplica reglas de emisión a 27 de los 36 tipos (los otros 9 son de uso
especial: se pueden consultar, no emitir).

También real (emitiendo en homologación, 2026-12-06): una Factura C aprobada y su `FECompConsultar`. De ahí salió una corrección:
el detalle de `FECAESolicitar` se llama `FECAEDetResponse` (el simulador y el parser usaban `FEDetResponse`, y los tests pasaban
igual). Las respuestas reales están en `packages/arca/test/fixtures`.

Diferencias conocidas con ARCA real que el simulador todavía no reproduce: `FECompConsultar` real devuelve los importes **sin
decimales** (`1000`; el simulador, `1000.00`), trae `CondicionIVAReceptorId` y `EmisionTipo`, y ARCA real aceptó emitir en un punto
de venta que `FEParamGetPtosVenta` no lista (el simulador lo rechaza).

Los rechazos reales vistos (`packages/arca/test/fixtures`): `10016` llega en `<Errors>` fuera del detalle (ARCA lo usó también para una
fecha de 60 días atrás, donde el simulador modela otra ventana de fechas) y `10242` llega en `<Observaciones><Obs>` dentro del detalle
(valor de `CondicionIVAReceptorId` inexistente; el simulador usa un código propio 90006 para otra regla). ARCA real aceptó una
Factura B y una C del mismo CUIT, y no validó el dígito verificador del CUIT del receptor (esa validación la hace ahora `@nahuellpalacio/arca` antes de enviar): reglas que el simulador modela distinto.

Falta contrastar emitiendo en homologación: otros códigos de rechazo, las ventanas de fecha reales, y los demás códigos de falla del
WSAA (salvo `alreadyAuthenticated`, son reconstruidos).
