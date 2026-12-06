import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Cifrado de secretos (clave privada del certificado, ticket de WSAA) con AES-256-GCM.
 * Las llaves maestras NO van en la base ni en Git: se inyectan desde el gestor de secretos del despliegue.
 * El "contexto" (AAD) ata el texto cifrado a su fila: copiarlo a otra institución o emisor hace fallar el descifrado.
 */
export interface KeyRing {
  currentVersion: number;
  /** versión -> llave de 32 bytes */
  keys: Record<number, Uint8Array>;
}

export interface EncryptedSecret {
  ciphertext: Uint8Array;
  iv: Uint8Array;
  tag: Uint8Array;
  keyVersion: number;
}

export function secretContext(parts: { organizacionId: string; emisorId: string; proposito: string }): string {
  return `${parts.organizacionId}:${parts.emisorId}:${parts.proposito}`;
}

function keyFor(ring: KeyRing, version: number): Uint8Array {
  const key = ring.keys[version];
  if (!key || key.length !== 32) throw new Error(`No hay llave maestra de 32 bytes para la versión ${version}`);
  return key;
}

export function encryptSecret(plaintext: string, ring: KeyRing, context: string): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(ring, ring.currentVersion), iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag(), keyVersion: ring.currentVersion };
}

export function decryptSecret(secret: EncryptedSecret, ring: KeyRing, context: string): string {
  const decipher = createDecipheriv("aes-256-gcm", keyFor(ring, secret.keyVersion), secret.iv);
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(Buffer.from(secret.tag));
  return Buffer.concat([decipher.update(secret.ciphertext), decipher.final()]).toString("utf8");
}
