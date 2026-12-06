/**
 * Almacén de PDF en un servicio compatible con S3 (AWS S3, MinIO, Cloudflare R2, GCS en modo interoperable...).
 *
 * Los PDF de comprobantes autorizados son documentos fiscales: tienen que ser durables, privados, cifrados y NO poder pisarse.
 *  - Escritura única: `If-None-Match: *`. Si la clave ya existe con el MISMO contenido, es éxito (regenerar un PDF da el mismo
 *    archivo byte a byte y la misma clave, que lleva el sha256); con contenido DISTINTO, es un error, no se pisa.
 *  - Integridad: se manda el sha256 del cuerpo (`x-amz-checksum-sha256`) y el servicio rechaza un cuerpo que no lo cumpla.
 *    Al leer, `leerDocumento` de billing-core vuelve a verificar el sha256 registrado en la base.
 *  - Cifrado en reposo pedido en cada escritura (AES256 o KMS).
 *  - Sin URLs públicas: este almacén solo lee y escribe con las credenciales de la app.
 *  - La clave se valida estricta (sin `..`, sin barras al principio ni dobles): un id armado a mano no se sale del prefijo.
 *
 * Lo que NO hace: versionado, retención ni bloqueo de objetos (Object Lock / WORM). Eso se configura en el bucket, y para
 * documentos fiscales conviene (ver README).
 */
import { createHash } from "node:crypto";
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import type { AlmacenDocumentos } from "@app/billing-core";

export class DocumentoNoExiste extends Error {
  constructor(clave: string) {
    super(`No existe el documento ${clave}`);
    this.name = "DocumentoNoExiste";
  }
}
export class ConflictoDeContenido extends Error {
  constructor(clave: string) {
    super(`Ya existe un documento en ${clave} con contenido distinto: los comprobantes no se pisan`);
    this.name = "ConflictoDeContenido";
  }
}
export class ErrorDeAlmacen extends Error {
  constructor(operacion: string, clave: string, causa: unknown) {
    super(`No se pudo ${operacion} ${clave}: ${motivo(causa)}`, { cause: causa });
    this.name = "ErrorDeAlmacen";
  }
}

/** El motivo de un error del SDK, sin credenciales ni cabeceras (el mensaje del SDK no las trae, pero tampoco se las copia). */
function motivo(e: unknown): string {
  const x = e as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  return [x.name, x.$metadata?.httpStatusCode ? `HTTP ${x.$metadata.httpStatusCode}` : undefined, x.message].filter(Boolean).join(" · ");
}

const estado = (e: unknown): number | undefined => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const nombreDe = (e: unknown): string | undefined => (e as { name?: string }).name;

/** Letras, números, punto, guion, guion bajo y barra entre segmentos; sin `..`, sin `//`, sin barra al principio ni al final. */
const CLAVE_VALIDA = /^[A-Za-z0-9][A-Za-z0-9._\-]*(\/[A-Za-z0-9][A-Za-z0-9._\-]*)*$/;
export function validarClave(clave: string): void {
  if (typeof clave !== "string" || clave.length === 0 || clave.length > 900 || !CLAVE_VALIDA.test(clave) || clave.split("/").some((s) => s === ".." || s === ".")) {
    throw new Error("Clave de almacenamiento inválida");
  }
}

export interface OpcionesClienteS3 {
  region?: string;
  /** Para MinIO, R2, etc. */
  endpoint?: string;
  /** MinIO y similares lo necesitan (bucket en la ruta, no en el nombre de host). */
  forcePathStyle?: boolean;
  /** Si no se da, se usa la cadena por defecto del SDK (variables de entorno, perfil, rol de la instancia...). */
  credenciales?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

/**
 * Un cliente S3 con la configuración que pide este almacén. `requestChecksumCalculation/responseChecksumValidation: WHEN_REQUIRED`
 * es una PRECAUCIÓN para servicios compatibles de terceros (MinIO, R2...), que no siempre aceptan las sumas de verificación que
 * el SDK agrega por su cuenta; el sha256 del documento se manda explícito en cada escritura. Las pruebas con el servidor falso no
 * demuestran que haga falta (sin esto también pasan): lo que sí verifica `pnpm smoke` es el servicio real que se vaya a usar.
 */
export function crearClienteS3(o: OpcionesClienteS3 = {}): S3Client {
  const cfg: S3ClientConfig = {
    region: o.region ?? "us-east-1",
    endpoint: o.endpoint,
    forcePathStyle: o.forcePathStyle,
    credentials: o.credenciales,
    maxAttempts: 3,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  };
  return new S3Client(cfg);
}

export interface OpcionesAlmacenS3 {
  bucket: string;
  /** Carpeta dentro del bucket (sin barras al principio ni al final). */
  prefijo?: string;
  cliente: S3Client;
  /** Cifrado en reposo en cada escritura. Default: AES256 (SSE-S3). */
  cifrado?: { tipo: "AES256" } | { tipo: "aws:kms"; kmsKeyId?: string };
  /** Tope de lo que se lee a memoria. Default 25 MiB. */
  maxBytes?: number;
}

export class AlmacenS3 implements AlmacenDocumentos {
  private readonly prefijo: string;
  private readonly maxBytes: number;
  private readonly cifrado: NonNullable<OpcionesAlmacenS3["cifrado"]>;

  constructor(private readonly o: OpcionesAlmacenS3) {
    if (!o.bucket) throw new Error("Falta el bucket");
    const p = o.prefijo ?? "";
    if (p !== "") validarClave(p);
    this.prefijo = p;
    this.maxBytes = o.maxBytes ?? 25 * 1024 * 1024;
    this.cifrado = o.cifrado ?? { tipo: "AES256" };
  }

  private llave(clave: string): string {
    validarClave(clave);
    return this.prefijo ? `${this.prefijo}/${clave}` : clave;
  }

  async guardar(clave: string, datos: Buffer): Promise<void> {
    const Key = this.llave(clave);
    const sha = createHash("sha256").update(datos).digest("base64");
    try {
      await this.o.cliente.send(
        new PutObjectCommand({
          Bucket: this.o.bucket,
          Key,
          Body: datos,
          ContentLength: datos.length,
          ContentType: "application/pdf",
          ChecksumSHA256: sha,
          IfNoneMatch: "*", // escritura única
          ServerSideEncryption: this.cifrado.tipo,
          ...(this.cifrado.tipo === "aws:kms" && this.cifrado.kmsKeyId ? { SSEKMSKeyId: this.cifrado.kmsKeyId } : {}),
        }),
      );
    } catch (e) {
      if (estado(e) === 412 || nombreDe(e) === "PreconditionFailed") {
        // Ya existe: es éxito solo si es EXACTAMENTE lo mismo.
        if (await this.mismoContenido(Key, sha, datos)) return;
        throw new ConflictoDeContenido(clave);
      }
      throw new ErrorDeAlmacen("guardar", clave, e);
    }
  }

  private async mismoContenido(Key: string, sha: string, datos: Buffer): Promise<boolean> {
    try {
      const h = await this.o.cliente.send(new HeadObjectCommand({ Bucket: this.o.bucket, Key, ChecksumMode: "ENABLED" }));
      if (h.ChecksumSHA256 !== undefined) return h.ChecksumSHA256 === sha;
      // El objeto se escribió sin sha256 registrado: se compara byte a byte.
      return (await this.leerBytes(Key, Key)).equals(datos);
    } catch (e) {
      throw new ErrorDeAlmacen("verificar el contenido de", Key, e);
    }
  }

  async leer(clave: string): Promise<Buffer> {
    return this.leerBytes(this.llave(clave), clave);
  }

  private async leerBytes(Key: string, clave: string): Promise<Buffer> {
    try {
      const r = await this.o.cliente.send(new GetObjectCommand({ Bucket: this.o.bucket, Key }));
      if (r.ContentLength !== undefined && r.ContentLength > this.maxBytes) {
        (r.Body as { destroy?: () => void } | undefined)?.destroy?.(); // en Node el cuerpo es un stream: no se baja lo que no se va a usar
        throw new Error(`el documento pesa ${r.ContentLength} bytes y el tope es ${this.maxBytes}`);
      }
      if (!r.Body) throw new Error("la respuesta no trae cuerpo");
      const bytes = Buffer.from(await r.Body.transformToByteArray());
      if (bytes.length > this.maxBytes) throw new Error(`el documento pesa ${bytes.length} bytes y el tope es ${this.maxBytes}`);
      return bytes;
    } catch (e) {
      if (nombreDe(e) === "NoSuchKey" || estado(e) === 404) throw new DocumentoNoExiste(clave);
      throw new ErrorDeAlmacen("leer", clave, e);
    }
  }
}
