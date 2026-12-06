import { generateKeyPairSync } from "node:crypto";
import forge from "node-forge";

export interface CertificadoPrueba {
  certPem: string;
  privateKeyPem: string;
}

/**
 * Certificado autofirmado SOLO para el simulador (no sirve contra ARCA). Lleva el CUIT en el
 * `serialNumber` del subject ("CUIT 30000000007"), como los certificados reales de ARCA.
 */
export function crearCertificadoPrueba(opts: { cuit: string; alias?: string; dias?: number; desde?: Date }): CertificadoPrueba {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey.export({ type: "spki", format: "pem" }).toString());
  cert.serialNumber = Buffer.from(String(opts.cuit)).toString("hex").slice(0, 16);
  // Vigencia amplia y FIJA, no relativa a la fecha de hoy: el simulador valida contra SU reloj (que en las pruebas es un
  // reloj inyectado), y un certificado que "nace ayer" según el reloj real dejaba de valer apenas pasaban los días.
  const desde = opts.desde ?? new Date("2020-01-01T00:00:00Z");
  cert.validity.notBefore = desde;
  cert.validity.notAfter = new Date(desde.getTime() + (opts.dias ?? 20 * 365) * 86_400_000);
  const subject = [
    { name: "countryName", value: "AR" },
    { name: "organizationName", value: "arca-sim" },
    { name: "commonName", value: opts.alias ?? "sim-wsfe" },
    { type: "2.5.4.5", value: `CUIT ${opts.cuit}` },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(forge.pki.privateKeyFromPem(privateKeyPem), forge.md.sha256.create());
  return { certPem: forge.pki.certificateToPem(cert), privateKeyPem };
}

/** Huella SHA-256 (hex) del certificado: así identifica el simulador a quien se loguea. */
export function huellaDe(certPem: string): string {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(certPem))).getBytes();
  return forge.md.sha256.create().update(der).digest().toHex();
}
