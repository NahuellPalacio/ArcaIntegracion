import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { AlmacenDocumentos } from "@app/billing-core";
import { renderComprobantePdf, muestra } from "@app/billing-pdf";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AlmacenS3,
  ConflictoDeContenido,
  DocumentoNoExiste,
  ErrorDeAlmacen,
  crearClienteS3,
  validarClave,
} from "../src";
import { FakeS3 } from "./fake-s3";

const SECRETO = "clave-secreta-que-no-debe-aparecer-jamas";
let fake: FakeS3;
let endpoint: string;
beforeAll(async () => {
  fake = new FakeS3();
  endpoint = await fake.iniciar();
});
afterAll(() => fake.cerrar());
beforeEach(() => {
  fake.objetos.clear();
  fake.peticiones.length = 0;
  fake.fallas = [];
});

const cliente = () => crearClienteS3({ endpoint, forcePathStyle: true, credenciales: { accessKeyId: "AKIAFAKE", secretAccessKey: SECRETO } });
const almacen = (o: Partial<ConstructorParameters<typeof AlmacenS3>[0]> = {}) => new AlmacenS3({ bucket: fake.bucket, cliente: cliente(), ...o });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("base64");
const clave = () => `${randomUUID()}/${randomUUID()}/011-00001-00000001-${randomUUID().replace(/-/g, "").slice(0, 16)}.pdf`;

describe("guardar y leer", () => {
  it("un PDF real vuelve idéntico, byte a byte", async () => {
    const { pdf, sha256 } = await renderComprobantePdf(muestra(6));
    const a = almacen();
    const k = clave();
    await a.guardar(k, pdf);
    const leido = await a.leer(k);
    expect(leido.equals(pdf)).toBe(true);
    expect(createHash("sha256").update(leido).digest("hex")).toBe(sha256);
  });

  it("encaja en la interfaz del orquestador", () => {
    const a: AlmacenDocumentos = almacen();
    expect(a).toBeInstanceOf(AlmacenS3);
  });

  it("manda tipo, sha256, escritura condicional y cifrado, y no usa aws-chunked", async () => {
    const datos = Buffer.from("%PDF-1.4 contenido de prueba");
    const k = clave();
    await almacen().guardar(k, datos);
    const [put] = fake.de("PUT");
    expect(put!.ruta).toBe(`/${fake.bucket}/${k}`);
    expect(put!.cabeceras["content-type"]).toBe("application/pdf");
    expect(put!.cabeceras["x-amz-checksum-sha256"]).toBe(sha(datos)); // el servicio puede rechazar un cuerpo corrupto
    expect(put!.cabeceras["if-none-match"]).toBe("*"); // escritura única
    expect(put!.cabeceras["x-amz-server-side-encryption"]).toBe("AES256");
    expect(String(put!.cabeceras["content-encoding"] ?? "")).not.toContain("aws-chunked");
  });

  it("cifrado con KMS: manda la clave", async () => {
    await almacen({ cifrado: { tipo: "aws:kms", kmsKeyId: "arn:aws:kms:us-east-1:111122223333:key/abc" } }).guardar(clave(), Buffer.from("x"));
    const [put] = fake.de("PUT");
    expect(put!.cabeceras["x-amz-server-side-encryption"]).toBe("aws:kms");
    expect(put!.cabeceras["x-amz-server-side-encryption-aws-kms-key-id"]).toBe("arn:aws:kms:us-east-1:111122223333:key/abc");
  });

  it("el prefijo queda en la ruta, y las claves se leen con el mismo prefijo", async () => {
    const a = almacen({ prefijo: "produccion/facturas" });
    const k = clave();
    await a.guardar(k, Buffer.from("hola"));
    expect([...fake.objetos.keys()]).toEqual([`produccion/facturas/${k}`]);
    expect((await a.leer(k)).toString()).toBe("hola");
  });

  it("un documento que no existe da DocumentoNoExiste", async () => {
    const k = clave();
    const err = await almacen().leer(k).catch((e) => e);
    expect(err).toBeInstanceOf(DocumentoNoExiste);
    expect((err as Error).message).toContain(k);
  });
});

describe("escritura única: un comprobante emitido no se pisa", () => {
  it("guardar lo mismo dos veces es éxito (regenerar un PDF da el mismo archivo y la misma clave)", async () => {
    const a = almacen();
    const k = clave();
    const datos = Buffer.from("%PDF mismo contenido");
    await a.guardar(k, datos);
    await a.guardar(k, datos);
    expect(fake.objetos.size).toBe(1);
    expect(fake.de("PUT")).toHaveLength(2);
    expect(fake.de("HEAD")).toHaveLength(1); // la segunda vez verificó que era lo mismo
  });

  it("guardar contenido DISTINTO en una clave existente es un error y el original queda intacto", async () => {
    const a = almacen();
    const k = clave();
    await a.guardar(k, Buffer.from("original"));
    const err = await a.guardar(k, Buffer.from("otro contenido")).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictoDeContenido);
    expect((await a.leer(k)).toString()).toBe("original");
  });

  it("si el objeto existente se escribió sin sha256 registrado, se compara byte a byte", async () => {
    const a = almacen();
    const k = clave();
    fake.objetos.set(k, { cuerpo: Buffer.from("viejo sin sha"), sha256: undefined });
    await a.guardar(k, Buffer.from("viejo sin sha")); // igual: éxito
    await expect(a.guardar(k, Buffer.from("distinto"))).rejects.toBeInstanceOf(ConflictoDeContenido);
  });

  it("dos escrituras simultáneas de la misma clave: con el mismo contenido ganan las dos; con contenido distinto, gana una sola", async () => {
    const a = almacen();
    const k1 = clave();
    const r1 = await Promise.allSettled([a.guardar(k1, Buffer.from("igual")), a.guardar(k1, Buffer.from("igual"))]);
    expect(r1.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const k2 = clave();
    const r2 = await Promise.allSettled([a.guardar(k2, Buffer.from("uno")), a.guardar(k2, Buffer.from("dos"))]);
    expect(r2.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(r2.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(["uno", "dos"]).toContain((await a.leer(k2)).toString());
  });
});

describe("claves", () => {
  const malas = ["", "../secreto", "/absoluta", "a//b", "a/../b", "a/./b", "termina/", "con espacio.pdf", "a\\b", "línea\nnueva", "a?b", "a#b", "%2e%2e/x", ".oculto/x", "x".repeat(901)];
  it.each(malas.map((m) => [JSON.stringify(m.length > 40 ? `${m.slice(0, 10)}…(${m.length})` : m), m] as const))("%s se rechaza ANTES de llamar al servicio", async (_n, m) => {
    const a = almacen();
    await expect(a.guardar(m, Buffer.from("x"))).rejects.toThrow(/Clave de almacenamiento inválida/);
    await expect(a.leer(m)).rejects.toThrow(/Clave de almacenamiento inválida/);
    expect(fake.peticiones).toHaveLength(0);
  });

  it.each(["a.pdf", "11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222/011-00001-00000001-0123456789abcdef.pdf", "a/b-c_d.e/f"])("%s es válida", (k) => {
    expect(() => validarClave(k)).not.toThrow();
  });

  it("un prefijo inválido se rechaza al construir", () => {
    expect(() => almacen({ prefijo: "../fuera" })).toThrow(/inválida/);
    expect(() => almacen({ prefijo: "/raiz" })).toThrow(/inválida/);
    expect(() => almacen({ bucket: "" })).toThrow(/bucket/);
  });
});

describe("límites y errores del servicio", () => {
  it("no baja a memoria un documento que pasa el tope", async () => {
    const a = almacen({ maxBytes: 100 });
    const k = clave();
    fake.objetos.set(k, { cuerpo: Buffer.alloc(500, 1) });
    const err = await a.leer(k).catch((e) => e);
    expect(err).toBeInstanceOf(ErrorDeAlmacen);
    expect((err as Error).message).toMatch(/pesa 500 bytes y el tope es 100/);
  });

  it("un error de acceso (403) da un ErrorDeAlmacen sin credenciales en el mensaje", async () => {
    fake.fallas = [{ status: 403, codigo: "AccessDenied" }];
    const err = await almacen().guardar(clave(), Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(ErrorDeAlmacen);
    expect((err as Error).message).toMatch(/AccessDenied|HTTP 403/);
    expect(JSON.stringify([(err as Error).message, (err as Error).stack])).not.toContain(SECRETO);
    expect((err as Error).message).not.toMatch(/AKIAFAKE|Authorization|Signature/i);
  });

  it("una falla transitoria (503) se reintenta y la escritura sale", async () => {
    fake.fallas = [{ status: 503, codigo: "SlowDown" }];
    const k = clave();
    await almacen().guardar(k, Buffer.from("después del reintento"));
    expect(fake.de("PUT").length).toBeGreaterThanOrEqual(2);
    expect((await almacen().leer(k)).toString()).toBe("después del reintento");
  });

  it("si el servicio sigue fallando, se da por vencido con un ErrorDeAlmacen y no guarda nada", async () => {
    fake.fallas = Array.from({ length: 10 }, () => ({ status: 500, codigo: "InternalError" }));
    const err = await almacen().guardar(clave(), Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(ErrorDeAlmacen);
    expect(fake.objetos.size).toBe(0);
  });

  it("un bucket que no existe da un ErrorDeAlmacen (no se confunde con 'no existe el documento' al guardar)", async () => {
    const err = await almacen({ bucket: "otro-bucket" }).guardar(clave(), Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(ErrorDeAlmacen);
    expect(err).not.toBeInstanceOf(DocumentoNoExiste);
  });
});

describe("pnpm smoke (el script de verificación contra un bucket real), probado contra el servidor falso", () => {
  const correr = (env: Record<string, string>) =>
    promisify(execFile)(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/smoke.ts"], {
      env: { ...process.env, AWS_ACCESS_KEY_ID: "AKIAFAKE", AWS_SECRET_ACCESS_KEY: SECRETO, S3_BUCKET: fake.bucket, S3_ENDPOINT: endpoint, S3_FORCE_PATH_STYLE: "1", ...env },
    }).then(
      (r) => ({ codigo: 0, salida: r.stdout }),
      (e: { code?: number; stdout?: string }) => ({ codigo: e.code ?? 1, salida: e.stdout ?? "" }),
    );

  it("con un servicio que respeta la escritura única: sale 0 y pasan los cuatro pasos", async () => {
    const r = await correr({});
    expect(r.salida.match(/✓/g)).toHaveLength(4);
    expect(r.salida).not.toContain("✗");
    expect(r.codigo).toBe(0);
  });

  it("con un servicio que IGNORA If-None-Match (los comprobantes se podrían pisar): lo detecta, avisa y sale distinto de 0", async () => {
    fake.ignorarEscrituraCondicional = true;
    try {
      const r = await correr({});
      expect(r.codigo).not.toBe(0);
      expect(r.salida).toMatch(/EL SERVICIO NO RESPETÓ If-None-Match/);
      expect(r.salida).toMatch(/versionado y Object Lock/);
    } finally {
      fake.ignorarEscrituraCondicional = false;
    }
  });

  it("sin S3_BUCKET no hace nada y avisa", async () => {
    const r = await correr({ S3_BUCKET: "" });
    expect(r.codigo).not.toBe(0);
  });
});
