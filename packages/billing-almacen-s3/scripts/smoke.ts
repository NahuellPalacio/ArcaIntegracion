/**
 * Prueba de humo contra un bucket REAL (S3, MinIO, R2...). Es lo único que verifica de verdad que el servicio elegido soporta la
 * escritura única (If-None-Match) y que las credenciales y el cifrado funcionan: las pruebas automáticas usan un servidor falso.
 *
 *   S3_BUCKET=mi-bucket S3_REGION=us-east-1 pnpm --filter @app/billing-almacen-s3 smoke
 *
 * Variables: S3_BUCKET (obligatoria) · S3_REGION · S3_ENDPOINT y S3_FORCE_PATH_STYLE=1 (MinIO y similares) · S3_PREFIJO ·
 * S3_KMS_KEY_ID (cifrado con KMS en vez de AES256). Las credenciales salen de la cadena por defecto del SDK (variables
 * AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, perfil, rol...).
 *
 * Deja objetos bajo `humo/` (la app no necesita borrar): se borran a mano. Usar un bucket de prueba.
 */
import { randomUUID } from "node:crypto";
import { AlmacenS3, ConflictoDeContenido, DocumentoNoExiste, crearClienteS3 } from "../src";

const bucket = process.env["S3_BUCKET"];
if (!bucket) {
  console.error("Falta S3_BUCKET.");
  process.exit(1);
}
const almacen = new AlmacenS3({
  bucket,
  prefijo: process.env["S3_PREFIJO"] || undefined,
  cliente: crearClienteS3({ region: process.env["S3_REGION"], endpoint: process.env["S3_ENDPOINT"], forcePathStyle: process.env["S3_FORCE_PATH_STYLE"] === "1" }),
  cifrado: process.env["S3_KMS_KEY_ID"] ? { tipo: "aws:kms", kmsKeyId: process.env["S3_KMS_KEY_ID"] } : { tipo: "AES256" },
});

let fallas = 0;
const paso = async (nombre: string, f: () => Promise<string | void>) => {
  try {
    const detalle = await f();
    console.log(`✓ ${nombre}${detalle ? `: ${detalle}` : ""}`);
  } catch (e) {
    fallas++;
    console.log(`✗ ${nombre}: ${e instanceof Error ? `${e.name}: ${e.message}` : e}`);
  }
};

const clave = `humo/${randomUUID()}/prueba.pdf`;
const a = Buffer.from(`%PDF-1.4 humo A ${randomUUID()}`);
const b = Buffer.from(`%PDF-1.4 humo B ${randomUUID()}`);

await paso("guardar y leer devuelve los mismos bytes", async () => {
  await almacen.guardar(clave, a);
  if (!(await almacen.leer(clave)).equals(a)) throw new Error("lo leído no coincide con lo guardado");
});
await paso("guardar lo mismo otra vez es éxito (idempotente)", () => almacen.guardar(clave, a));
await paso("guardar contenido DISTINTO en la misma clave se rechaza (escritura única)", async () => {
  try {
    await almacen.guardar(clave, b);
  } catch (e) {
    if (e instanceof ConflictoDeContenido) return;
    throw e;
  }
  const quedo = await almacen.leer(clave);
  throw new Error(
    `EL SERVICIO NO RESPETÓ If-None-Match: ${quedo.equals(b) ? "el documento FUE PISADO" : "no se rechazó la escritura"}. ` +
      "Los comprobantes SE PUEDEN PISAR en este servicio: activá el versionado y Object Lock del bucket antes de usarlo.",
  );
});
await paso("leer una clave que no existe da DocumentoNoExiste", async () => {
  try {
    await almacen.leer(`humo/${randomUUID()}/no-existe.pdf`);
  } catch (e) {
    if (e instanceof DocumentoNoExiste) return;
    throw e;
  }
  throw new Error("no falló");
});

console.log(fallas === 0 ? `\nTodo bien. Borrá a mano lo que quedó en ${bucket}/${process.env["S3_PREFIJO"] ? `${process.env["S3_PREFIJO"]}/` : ""}humo/` : `\n${fallas} paso(s) con error.`);
process.exit(fallas === 0 ? 0 : 1);
