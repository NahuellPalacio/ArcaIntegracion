import forge from "node-forge";

/** Falla al validar el CMS: se traduce en un SOAP Fault del WSAA simulado. */
export class CmsInvalido extends Error {
  constructor(
    readonly faultCode: string,
    message: string,
  ) {
    super(message);
    this.name = "CmsInvalido";
  }
}

/** Junta los bytes de un OCTET STRING, sea primitivo o construido (BER), envuelto o no en una etiqueta explícita. */
function bytesDe(nodo: forge.asn1.Asn1): string {
  return typeof nodo.value === "string" ? nodo.value : (nodo.value as forge.asn1.Asn1[]).map(bytesDe).join("");
}

export interface CmsVerificado {
  /** El TRA firmado, en texto. */
  tra: string;
  certPem: string;
  huella: string;
}

/**
 * Verifica un CMS/PKCS#7 SignedData como lo haría el WSAA: el digest del contenido coincide con el atributo
 * messageDigest y la firma sobre los atributos autenticados es válida con la clave pública del certificado incluido.
 * (node-forge no implementa verify() para SignedData, por eso se hace a mano.)
 */
export function verificarCms(base64: string, ahora: Date): CmsVerificado {
  let msg: forge.pkcs7.PkcsSignedData;
  try {
    msg = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.decode64(base64))) as forge.pkcs7.PkcsSignedData;
  } catch {
    throw new CmsInvalido("ns1:cms.bad", "CMS mal formado");
  }
  // rawCapture no está en los tipos públicos de node-forge. Ojo: `msg.content` queda VACÍO al parsear un SignedData;
  // el contenido firmado hay que sacarlo del ASN.1 capturado.
  const raw = (msg as unknown as {
    rawCapture?: { authenticatedAttributes?: forge.asn1.Asn1[]; signature?: string; content?: forge.asn1.Asn1 };
  }).rawCapture;
  const cert = msg.certificates?.[0];
  if (!cert || !raw?.authenticatedAttributes || !raw.signature || !raw.content) {
    throw new CmsInvalido("ns1:cms.bad", "CMS sin certificado, contenido o firma");
  }

  const bytes = bytesDe(raw.content);
  const digest = forge.md.sha256.create().update(bytes).digest().bytes();
  const atributo = raw.authenticatedAttributes.find((a) => {
    const oid = (a.value as forge.asn1.Asn1[])[0];
    return oid && forge.asn1.derToOid(oid.value as string) === forge.pki.oids["messageDigest"];
  });
  const declarado = atributo ? ((((atributo.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[])[0]!.value) as string) : undefined;
  if (declarado !== digest) throw new CmsInvalido("ns1:cms.sign.invalid", "El digest del contenido no coincide con el firmado");

  const conjunto = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, raw.authenticatedAttributes);
  const aFirmar = forge.md.sha256.create().update(forge.asn1.toDer(conjunto).getBytes()).digest().bytes();
  let valida = false;
  try {
    valida = (cert.publicKey as forge.pki.rsa.PublicKey).verify(aFirmar, raw.signature);
  } catch {
    valida = false;
  }
  if (!valida) throw new CmsInvalido("ns1:cms.sign.invalid", "Firma inválida");

  if (ahora < cert.validity.notBefore || ahora > cert.validity.notAfter) {
    throw new CmsInvalido("ns1:cms.cert.expired", "Certificado expirado o aún no vigente");
  }

  const certPem = forge.pki.certificateToPem(cert);
  const huella = forge.md.sha256
    .create()
    .update(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes())
    .digest()
    .toHex();
  return { tra: forge.util.decodeUtf8(bytes), certPem, huella };
}
