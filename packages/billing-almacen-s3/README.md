# @app/billing-almacen-s3

Almacén de PDF de comprobantes en un servicio compatible con S3 (AWS S3, MinIO, Cloudflare R2, GCS en modo interoperable). Implementa
`AlmacenDocumentos` de `@app/billing-core`, que hoy tiene solo `AlmacenMemoria` y `AlmacenDisco` (para pruebas).

Los PDF de comprobantes autorizados son documentos fiscales: tienen que ser durables, privados, cifrados y **no poder pisarse**.

```ts
import { AlmacenS3, crearClienteS3 } from "@app/billing-almacen-s3";

const almacen = new AlmacenS3({
  bucket: process.env.S3_BUCKET!,
  prefijo: "facturas",                              // opcional
  cliente: crearClienteS3({ region: "us-east-1" }), // credenciales: la cadena por defecto del SDK (rol, perfil, variables)
  // cifrado: { tipo: "aws:kms", kmsKeyId: "..." }  // default: AES256 (SSE-S3)
});
const ctx: Contexto = { transaccion, gateway, almacen, ahora };
```

Para MinIO u otro servicio: `crearClienteS3({ endpoint: "https://minio.interno:9000", forcePathStyle: true })`.

## Qué garantiza

- **Escritura única** (`If-None-Match: *`). Guardar de nuevo la misma clave con el **mismo** contenido es éxito (regenerar un PDF da el mismo archivo y la
  misma clave, que lleva el sha256). Con contenido **distinto** da `ConflictoDeContenido` y el original queda intacto.
- **Integridad:** cada escritura manda el sha256 del cuerpo y el servicio rechaza un cuerpo que no lo cumpla. Al leer, `leerDocumento` de billing-core vuelve a
  verificar el sha256 registrado en la base.
- **Cifrado en reposo** pedido en cada escritura (AES256 o KMS).
- **Sin URLs públicas:** solo lee y escribe con las credenciales de la app. **No tiene `borrar`** a propósito.
- **Claves estrictas:** letras, números, `.`, `-`, `_` y `/` entre segmentos; sin `..`, sin `//`, sin barra al principio ni al final. Un id armado a mano no se sale del prefijo.
- **Tope de memoria** al leer (25 MiB por defecto) y **reintentos** del SDK (3 intentos) ante fallas transitorias. Los errores no incluyen credenciales.

## Lo que NO hace: se configura en el bucket

El almacén no activa por su cuenta nada de esto; para documentos fiscales conviene configurarlo **antes** de usarlo:

- **Bloquear todo acceso público** del bucket.
- **Versionado** y **Object Lock** (modo cumplimiento o gobierno) con una retención acorde a lo que indiquen legales y contabilidad (confirmar el plazo).
  Es la defensa real contra el borrado y el pisado: la escritura única de este almacén depende de que el servicio soporte `If-None-Match`.
- Una política de la aplicación con lo mínimo: `s3:PutObject` y `s3:GetObject` sobre el prefijo, **sin** `s3:DeleteObject`, y `kms:GenerateDataKey`/`kms:Decrypt` si se usa KMS.
- Reglas de ciclo de vida (pasar a almacenamiento frío) y copia entre regiones si la continuidad lo pide.

## Cómo está probado, y qué falta

- `pnpm test`: 37 pruebas contra un **S3 falso en proceso** (`test/fake-s3.ts`): ida y vuelta de un PDF real, cabeceras enviadas, escritura única (idéntico sí, distinto no, escrituras
  simultáneas), claves, tope de memoria, errores 403 y 5xx con reintento, y el script de humo. Cada protección se probó rompiéndola a propósito.
- **Es una imitación de S3, no S3.** No prueba que S3, MinIO o R2 se comporten así. En particular:
  - Que el servicio elegido **soporte `If-None-Match`** (si no lo soporta, ignora el encabezado y **pisa en silencio**). Eso lo verifica `pnpm smoke`.
  - La configuración `WHEN_REQUIRED` de las sumas de verificación del cliente es una precaución para servicios compatibles de terceros; las pruebas con el servidor falso no demuestran que haga falta.
- **`pnpm smoke` contra un bucket real todavía no se corrió** (no hay uno): `S3_BUCKET=… pnpm --filter @app/billing-almacen-s3 smoke`. Hace ida y vuelta, escritura repetida, escritura distinta
  (tiene que rechazarse) y lectura de una clave inexistente; si el servicio pisa, sale con error y avisa. Deja objetos bajo `humo/`, que se borran a mano.
