# @nahuellpalacio/billing-db

Modelo de datos de la facturación electrónica con ARCA: Drizzle + PostgreSQL con RLS por institución.
Todo vive en el esquema `facturacion`. Las colas las maneja pg-boss en su propio esquema (`pgboss`), por eso no hay tabla de trabajos acá.

## Tablas

```mermaid
erDiagram
  emisores ||--o{ credenciales_arca : tiene
  emisores ||--o{ tickets_acceso : tiene
  emisores ||--o{ puntos_venta : tiene
  emisores ||--o{ secuencias_fiscales : numera
  emisores ||--o{ comprobantes : emite
  comprobantes ||--o{ comprobante_lineas : detalle
  comprobantes ||--o{ comprobante_iva : alicuotas
  comprobantes ||--o{ comprobante_tributos : tributos
  comprobantes ||--o{ comprobante_asociados : asociados
  comprobantes ||--o{ solicitudes_emision : "pedidos (idempotencia)"
  solicitudes_emision ||--o{ intentos_fiscales : "envíos a ARCA"
  comprobantes ||--o| autorizaciones : "CAE (solo agregar)"
  intentos_fiscales ||--o| autorizaciones : origina
  comprobantes ||--o{ documentos_comprobante : "PDF y QR"
  comprobantes ||--o{ eventos_comprobante : "bitácora (solo agregar)"
  comprobantes |o--o{ comprobantes : "corrige a"
```

`catalogos_arca` (condición IVA del receptor, tipos de comprobante, monedas) es la única tabla sin RLS: son datos públicos de ARCA.

## Lo que garantiza la base, sin depender del código

- **Aislamiento por institución.** RLS con `FORCE` en las 15 tablas con datos. Sin `app.organizacion_id` no se ve ni se escribe nada. Las claves foráneas son compuestas `(organizacion_id, id)`: una fila no puede apuntar a datos de otra institución, aunque conozca su uuid (las claves foráneas simples se verifican salteando RLS).
- **Un CUIT, un dueño.** `unique(cuit, ambiente)` global: dos instituciones no pueden numerar sobre el mismo CUIT.
- **Idempotencia.** Clave única por emisor, y una sola solicitud activa por comprobante aunque lleguen claves distintas.
- **Un escritor por secuencia.** Índice parcial único: un solo intento abierto (`ENVIANDO` o `INCIERTO`) por emisor, punto de venta y tipo. Un resultado incierto sigue bloqueando hasta que se concilia.
- **Importes exactos.** `numeric` y un `CHECK` con la regla del manual: `ImpTotal = no gravado + neto + exento + IVA + tributos`.
- **Transiciones de estado válidas** en comprobantes e intentos. `AUTORIZADO` y `RECHAZADO` son finales.
- **Inmutabilidad.** Un comprobante `AUTORIZADO` no admite ningún cambio. Pasado `BORRADOR`, el contenido y el detalle quedan congelados: se corrige con una versión nueva (`origen_id`). `autorizaciones` y `eventos_comprobante` son de solo agregado, por trigger y por permisos.
- **Nunca `AUTORIZADO` sin CAE.** Un trigger diferido verifica al cerrar la transacción que exista el registro de autorización, y que coincida con el comprobante, el emisor, el punto de venta, el tipo y el número del intento.
- **El último número de una secuencia no retrocede.**

## Datos fiscales del emisor

`emisores` guarda, además del CUIT y la razón social, lo que hace falta para imprimir el comprobante y que ARCA no devuelve:
`domicilio_comercial`, `condicion_iva` (el texto tal como se imprime), `ingresos_brutos` e `inicio_actividades`. Son opcionales
(migración `0002`, solo agrega columnas); sin ellos el comprobante se autoriza igual pero el PDF queda en `ERROR` hasta completarlos.

## Cómo se usa

```ts
import { withOrg } from "@nahuellpalacio/billing-db";

// API y workers: siempre dentro de withOrg, con la institución del pedido o del trabajo de pg-boss.
await withOrg(db, organizacionId, async (tx) => {
  /* consultas */
});
```

La aplicación ejecuta `set local role app_facturacion` dentro de cada transacción (ver `withOrg`): el rol lo crea la migración 0001, sin `BYPASSRLS`, y le da membresía al rol que corre la migración. Esto importa sobre todo en un Postgres administrado (Neon y similares), donde el rol de conexión suele tener `BYPASSRLS`: con `SET ROLE` deja de saltear RLS. Si el rol de conexión no puede crear roles, la migración lo avisa y sigue; en ese caso RLS con `FORCE` rige igual para el dueño de las tablas, pero no para un rol con `BYPASSRLS`. Un superusuario saltea RLS: nunca conectar la app con uno. La ruta de las migraciones se obtiene con `rutaMigraciones()` de `@nahuellpalacio/billing-db/migraciones`.

Las claves privadas y los tickets se cifran con `encryptSecret` (AES-256-GCM). El contexto del cifrado ata cada secreto a su institución y emisor.

## Pendiente de decidir al integrarlo

1. Agregar la clave foránea de `organizacion_id` a la tabla de organizaciones existente (acá queda sin referencia porque no tenemos su esquema).
2. De dónde salen las llaves maestras (`KeyRing`): gestor de secretos del despliegue, nunca la base ni Git.
3. Retención de `payload_enviado`, `respuesta` y `respuesta_cruda` de ARCA (datos personales del receptor).
4. Quién borra o archiva borradores viejos.

## Pruebas

`pnpm test` aplica las migraciones sobre un Postgres real (PGlite) y verifica cada garantía de arriba, entrando como el rol de la aplicación.
