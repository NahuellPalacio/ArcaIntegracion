/**
 * Un S3 de mentira, en proceso, solo para probar el cliente: path-style (/bucket/clave), pide la firma SigV4 (que exista, no la
 * valida), aplica la escritura condicional (If-None-Match: * -> 412), verifica el sha256 declarado (-> 400 BadDigest), devuelve los
 * errores en XML como S3, y permite inyectar fallas.
 *
 * ES UNA IMITACIÓN. No prueba que S3, MinIO o R2 se comporten así: para eso está `pnpm smoke`, que corre contra un bucket real.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Peticion {
  metodo: string;
  ruta: string;
  cabeceras: IncomingMessage["headers"];
  cuerpo: Buffer;
}
interface Objeto {
  cuerpo: Buffer;
  sha256?: string;
  tipo?: string;
}

export class FakeS3 {
  readonly objetos = new Map<string, Objeto>();
  readonly peticiones: Peticion[] = [];
  /** Se consumen de a una por pedido, en orden, antes de procesarlo (para simular 503, 403...). */
  fallas: Array<{ status: number; codigo: string }> = [];
  /** Simula un servicio que NO soporta la escritura condicional: ignora If-None-Match y pisa (lo que `pnpm smoke` debe detectar). */
  ignorarEscrituraCondicional = false;
  private servidor?: Server;
  constructor(readonly bucket = "comprobantes-test") {}

  async iniciar(): Promise<string> {
    this.servidor = createServer((req, res) => void this.atender(req, res));
    await new Promise<void>((r) => this.servidor!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.servidor.address() as AddressInfo).port}`;
  }
  async cerrar(): Promise<void> {
    await new Promise<void>((r) => (this.servidor ? this.servidor.close(() => r()) : r()));
  }
  /** Lo que se mandó con ese método, en orden. */
  de(metodo: string): Peticion[] {
    return this.peticiones.filter((p) => p.metodo === metodo);
  }

  private error(res: ServerResponse, status: number, codigo: string, mensaje: string, esHead = false) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${codigo}</Code><Message>${mensaje}</Message><RequestId>fake</RequestId></Error>`;
    res.writeHead(status, { "content-type": "application/xml", ...(esHead ? {} : { "content-length": Buffer.byteLength(xml) }) });
    res.end(esHead ? undefined : xml);
  }

  private async atender(req: IncomingMessage, res: ServerResponse) {
    const trozos: Buffer[] = [];
    for await (const t of req) trozos.push(t as Buffer);
    const cuerpo = Buffer.concat(trozos);
    const metodo = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://fake");
    this.peticiones.push({ metodo, ruta: decodeURIComponent(url.pathname), cabeceras: req.headers, cuerpo });
    const esHead = metodo === "HEAD";

    const inyectada = this.fallas.shift();
    if (inyectada) return this.error(res, inyectada.status, inyectada.codigo, "falla inyectada", esHead);
    if (!String(req.headers["authorization"] ?? "").startsWith("AWS4-HMAC-SHA256 Credential=")) {
      return this.error(res, 403, "AccessDenied", "Request is missing a valid SigV4 signature", esHead);
    }
    const [, bucket, ...resto] = decodeURIComponent(url.pathname).split("/");
    if (bucket !== this.bucket) return this.error(res, 404, "NoSuchBucket", "The specified bucket does not exist", esHead);
    const clave = resto.join("/");
    if (!clave) return this.error(res, 400, "InvalidRequest", "Falta la clave", esHead);
    if (String(req.headers["content-encoding"] ?? "").includes("aws-chunked")) {
      return this.error(res, 501, "NotImplemented", "aws-chunked no soportado por este fake (ni por muchos S3 compatibles)", esHead);
    }

    if (metodo === "PUT") {
      const declarado = req.headers["x-amz-checksum-sha256"];
      const real = createHash("sha256").update(cuerpo).digest("base64");
      if (typeof declarado === "string" && declarado !== real) return this.error(res, 400, "BadDigest", "The SHA256 you specified did not match the calculated checksum", false);
      if (!this.ignorarEscrituraCondicional && req.headers["if-none-match"] === "*" && this.objetos.has(clave)) {
        return this.error(res, 412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold", false);
      }
      this.objetos.set(clave, { cuerpo, sha256: typeof declarado === "string" ? declarado : undefined, tipo: String(req.headers["content-type"] ?? "") });
      res.writeHead(200, { etag: `"${createHash("md5").update(cuerpo).digest("hex")}"`, ...(typeof declarado === "string" ? { "x-amz-checksum-sha256": declarado } : {}) });
      return res.end();
    }
    const o = this.objetos.get(clave);
    if (!o) return this.error(res, 404, "NoSuchKey", "The specified key does not exist.", esHead);
    if (metodo === "HEAD") {
      res.writeHead(200, {
        "content-length": o.cuerpo.length,
        "content-type": o.tipo ?? "application/octet-stream",
        ...(o.sha256 && String(req.headers["x-amz-checksum-mode"]).toUpperCase() === "ENABLED" ? { "x-amz-checksum-sha256": o.sha256 } : {}),
      });
      return res.end();
    }
    if (metodo === "GET") {
      res.writeHead(200, { "content-length": o.cuerpo.length, "content-type": o.tipo ?? "application/octet-stream" });
      return res.end(o.cuerpo);
    }
    return this.error(res, 405, "MethodNotAllowed", "Método no soportado");
  }
}
