import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, secretContext, type KeyRing } from "../src/secret-crypto";

const ring: KeyRing = { currentVersion: 2, keys: { 1: randomBytes(32), 2: randomBytes(32) } };
const ctx = secretContext({ organizacionId: "org-1", emisorId: "emisor-1", proposito: "clave-privada" });
const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg...\n-----END PRIVATE KEY-----";

describe("cifrado de secretos", () => {
  it("cifra y descifra", () => {
    const enc = encryptSecret(pem, ring, ctx);
    expect(Buffer.from(enc.ciphertext).toString("utf8")).not.toContain("PRIVATE KEY");
    expect(decryptSecret(enc, ring, ctx)).toBe(pem);
    expect(enc.keyVersion).toBe(2);
  });

  it("cada cifrado usa un IV distinto", () => {
    expect(Buffer.from(encryptSecret(pem, ring, ctx).iv).equals(Buffer.from(encryptSecret(pem, ring, ctx).iv))).toBe(false);
  });

  it("falla si se copia el cifrado a otro emisor o institución", () => {
    const enc = encryptSecret(pem, ring, ctx);
    const otro = secretContext({ organizacionId: "org-2", emisorId: "emisor-1", proposito: "clave-privada" });
    expect(() => decryptSecret(enc, ring, otro)).toThrow();
  });

  it("detecta manipulación del texto cifrado", () => {
    const enc = encryptSecret(pem, ring, ctx);
    const roto = { ...enc, ciphertext: Uint8Array.from(enc.ciphertext, (b, i) => (i === 0 ? b ^ 1 : b)) };
    expect(() => decryptSecret(roto, ring, ctx)).toThrow();
  });

  it("sigue descifrando con una versión anterior tras rotar la llave", () => {
    const viejo: KeyRing = { currentVersion: 1, keys: ring.keys };
    const enc = encryptSecret(pem, viejo, ctx);
    expect(decryptSecret(enc, ring, ctx)).toBe(pem); // ring ya rotó a la versión 2
  });

  it("rechaza llaves que no sean de 32 bytes", () => {
    expect(() => encryptSecret(pem, { currentVersion: 1, keys: { 1: randomBytes(16) } }, ctx)).toThrow(/32 bytes/);
  });
});
