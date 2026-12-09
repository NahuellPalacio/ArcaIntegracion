# @nahuellpalacio/billing-pdf

Representación gráfica (PDF) y QR de comprobantes electrónicos **ya autorizados** por ARCA.

ARCA no devuelve ningún PDF por WSFEv1 (la respuesta trae CAE, vencimiento y número, nada más): el emisor
genera su propio comprobante, con el CAE y el QR que fija la especificación oficial. Este paquete hace eso.

Es una función pura de sus datos: no toca ARCA ni la base. Se puede regenerar las veces que haga falta sin volver a facturar.

## Uso

```ts
import { renderComprobantePdf } from "@nahuellpalacio/billing-pdf";

const { pdf, sha256, versionPlantilla, qrUrl } = await renderComprobantePdf({
  emisor: { cuit, razonSocial, domicilio, condicionIva: "IVA Responsable Inscripto" },
  receptor: { docTipo: 80, docNro, nombre, condicionIva: { id: 1 } },
  comprobante: { tipoComprobante: 1, puntoVenta: 3, numero: 42, /* importes, líneas, iva, tributos... */ },
  autorizacion: { cae: "70417054367476", caeVencimiento: "2026-12-14" },
});
// pdf: Buffer · sha256 → documentos_comprobante.sha256 · versionPlantilla → documentos_comprobante.version_plantilla
```

Los nombres de campo siguen los de las columnas de `@nahuellpalacio/billing-db`, así que mapear una fila de Drizzle es directo.
Todos los importes son `string` decimal; se operan con BigInt, nunca con floats.

**Marca de agua.** `marcaAgua: "HOMOLOGACIÓN · SIN VALIDEZ FISCAL"` imprime ese texto en diagonal, gris y casi transparente, sobre
cada página (hasta 60 caracteres). Sirve para los comprobantes de homologación, que tienen CAE y QR como uno real.
`@nahuellpalacio/billing-core` la pone sola cuando el emisor es de homologación.

Para ver los 27 tipos con datos ficticios: `pnpm --filter @nahuellpalacio/billing-pdf demo ./salida`.

## Tipos de comprobante

27 de los 36 tipos que lista ARCA, cada uno con su letra, código y tratamiento de IVA:

| Grupo | Códigos | IVA en el PDF |
|---|---|---|
| A | 1 Factura, 2 ND, 3 NC, 4 Recibo, 5 Nota de venta | Discriminado |
| B | 6, 7, 8, 9, 10 | Precios con IVA incluido + bloque "IVA Contenido" |
| C | 11, 12, 13, 15 | Sin IVA |
| A con leyenda | 51 Factura, 52 ND, 53 NC, 54 Recibo: `"Operación Sujeta a Retención"` | Discriminado, con la leyenda impresa bajo el título |
| FCE MiPyME | 201, 202, 203 (A) · 206, 207, 208 (B) · 211, 212, 213 (C) | Según la letra, más CBU y alias |

**No existe la clase M.** Se creyó que 51 a 54 eran Factura/ND/NC/Recibo M; el catálogo real de ARCA (`FEParamGetTiposCbte`,
capturado de homologación el 2026-12-05) los define como comprobantes **A con leyenda**. Los 9 tipos que no se cubren son de uso
especial: 34, 35, 39, 40 (comprobantes de la RG 1415), 49 (compra de bienes usados a consumidor final), 60 y 61 (cuenta de venta y
líquido producto), 63 y 64 (liquidaciones). La Factura E (exportación) no está en ese catálogo: va por WSFEX.

Un código que no esté en `src/catalogos.ts` **falla con un error explícito** (`PdfInputError`): no se imprime un
comprobante fiscal con un rótulo adivinado.

## Qué valida antes de dibujar

Un comprobante impreso con cifras que no cierran es peor que no imprimirlo. Se rechaza si:
`ImpTotal ≠ no gravado + neto + exento + IVA + tributos` · el IVA no coincide con el detalle de alícuotas ·
el neto no coincide con la suma de bases imponibles · los tributos no coinciden con su detalle · el CAE no tiene 14 dígitos ·
faltan fechas de servicio con concepto 2 o 3 · moneda `PES` con cotización ≠ 1 · importes con más de 2 decimales · no hay líneas.

## QR

Fuente: `https://www.arca.gob.ar/fe/qr/documentos/QRespecificaciones.pdf`. Texto codificado: `{URL}?p={JSON en Base64}`,
con `{URL} = https://www.arca.gob.ar/fe/qr/`, JSON versión 1 con los 13 campos en el orden de la especificación.

- **Test de referencia.** `test/qr.test.ts` reproduce **byte a byte** el ejemplo literal de la especificación (JSON y Base64).
- **Dominio.** El ejemplo del propio PDF de ARCA todavía usa `afip.gob.ar`. La base es configurable (`qrUrlBase`).
- **Números sin floats.** El JSON se arma a mano a partir de los strings: `1234.50` sale `1234.5`, `1.000000` sale `1`.
- **CAE.** `codAut` es numérico en la especificación, así que un CAE que empiece con 0 pierde el cero en el JSON.
- **Consumidor final.** Se informa siempre `tipoDocRec`/`nroDocRec` (99 y 0 si no está identificado).
- **Tamaño.** 96 pt (≈34 mm), corrección M, 4 módulos de zona de silencio. La especificación no fija tamaño ni nivel de corrección: son decisiones nuestras.

### Escaneo del QR

Medido sobre la página renderizada (PyMuPDF + jsQR, un decodificador más exigente que una cámara): se lee a partir de ~126 dpi
y **no** a 108 dpi. Un PDF visto en pantalla al 100 % de zoom (~96 dpi) queda en el límite: para escanear desde pantalla hay que
acercar el zoom. Impreso no hay problema. **Falta probarlo con un celular real y con la app de ARCA**; ver "Pendiente".

## Reproducibilidad

Con la misma entrada el PDF sale idéntico byte a byte: fuentes estándar de PDF (Helvetica, sin archivos de fuentes) y
`CreationDate` fijo (la fecha del comprobante). El `sha256` es estable, y `VERSION_PLANTILLA` debe subirse cuando cambie el diseño.

## Límites conocidos

- Fuente Helvetica estándar (WinAnsi): lo que no se pueda dibujar (CJK, emoji...) se reemplaza por `?` en lugar de salir roto.
- La tabla de condiciones de IVA del receptor es la de la RG 5616; si ARCA agrega una, se informa `receptor.condicionIva.descripcion`.
- QR y CAE se imprimen en el pie de **cada** página.

## Pendiente de verificar

1. **Rótulos legales.** El diseño sigue el formato habitual de factura electrónica, pero no hay una fuente oficial leída para cada leyenda.
   En comprobantes B se imprime "Régimen de Transparencia Fiscal al Consumidor" + "IVA Contenido"; "Otros Impuestos Nacionales Indirectos"
   solo si la app lo informa. Conviene que lo revise quien lleve la parte contable.
2. **FCE.** Se imprimen CBU y alias si se informan, pero no se exige ningún dato opcional de FCE (eso lo valida ARCA al autorizar).
3. **Escaneo real** del QR con celular y con el validador de ARCA, sobre PDF impreso y en pantalla.
4. **Catálogo de tipos** contra `FEParamGetTiposCbte` de homologación, cuando haya certificado.
