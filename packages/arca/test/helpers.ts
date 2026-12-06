import forge from "node-forge";
import type { Transport } from "../src/transport";
import type { ComprobanteInput } from "../src/wsfev1";

/** Certificado autofirmado SOLO para pruebas (no sirve contra ARCA). */
export function makeTestCert() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000 * 365);
  const attrs = [{ name: "commonName", value: "test-institucion" }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    certPem: forge.pki.certificateToPem(cert),
    privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}

export const soap = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"><soap:Body>${body}</soap:Body></soap:Envelope>`;

export function fakeTransport(responses: Array<string | Error>) {
  const calls: { url: string; body: string; soapAction: string }[] = [];
  const transport: Transport = async (req) => {
    calls.push({ url: req.url, body: req.body, soapAction: req.soapAction });
    const next = responses.shift();
    if (next === undefined) throw new Error("sin más respuestas simuladas");
    if (next instanceof Error) throw next;
    return { status: 200, text: next };
  };
  return { transport, calls };
}

export const facturaC: ComprobanteInput = {
  ptoVta: 2,
  cbteTipo: 11,
  concepto: 2,
  docTipo: 99,
  docNro: "0",
  cbteNro: 8,
  cbteFch: "20261201",
  impTotal: "1500.00",
  impTotConc: "0.00",
  impNeto: "1500.00",
  impOpEx: "0.00",
  impTrib: "0.00",
  impIVA: "0.00",
  fchServDesde: "20261101",
  fchServHasta: "20261130",
  fchVtoPago: "20261215",
  monId: "PES",
  monCotiz: "1",
  condicionIvaReceptorId: 5,
};

export const facturaB: ComprobanteInput = {
  ptoVta: 2,
  cbteTipo: 6,
  concepto: 1,
  docTipo: 96,
  docNro: "30111222",
  cbteNro: 5,
  cbteFch: "20261201",
  impTotal: "184.05",
  impTotConc: "0.00",
  impNeto: "150.00",
  impOpEx: "0.00",
  impTrib: "7.80",
  impIVA: "26.25",
  monId: "PES",
  monCotiz: "1",
  condicionIvaReceptorId: 5,
  iva: [
    { id: 5, baseImp: "100.00", importe: "21.00" },
    { id: 4, baseImp: "50.00", importe: "5.25" },
  ],
  tributos: [{ id: 99, desc: "Impuesto Municipal Matanza", baseImp: "150.00", alic: "5.20", importe: "7.80" }],
};
