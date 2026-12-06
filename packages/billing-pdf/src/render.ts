import { createHash } from "node:crypto";
import PdfPrinter from "pdfmake";
import QRCode from "qrcode";
import { VERSION_PLANTILLA, buildDocDefinition } from "./plantilla";
import { QR_URL_BASE, buildQrUrl } from "./qr";
import type { PdfInput } from "./types";
import { validarPdfInput } from "./validar";

/** Helvetica estándar de PDF: no hay archivos de fuentes que distribuir y el resultado es determinista. */
const FUENTES = {
  Helvetica: {
    normal: "Helvetica",
    bold: "Helvetica-Bold",
    italics: "Helvetica-Oblique",
    bolditalics: "Helvetica-BoldOblique",
  },
};

export interface PdfGenerado {
  pdf: Buffer;
  /** Para `documentos_comprobante.sha256`. */
  sha256: string;
  /** Para `documentos_comprobante.version_plantilla`. */
  versionPlantilla: string;
  /** Texto exacto que quedó codificado en el QR. */
  qrUrl: string;
}

export interface RenderOpciones {
  /** Default: https://www.arca.gob.ar/fe/qr/ */
  qrUrlBase?: string;
}

/**
 * Genera la representación gráfica de un comprobante YA autorizado. No toca ARCA ni la base: es una función
 * de sus datos, por lo que se puede regenerar las veces que haga falta sin volver a facturar.
 */
export async function renderComprobantePdf(input: PdfInput, opts: RenderOpciones = {}): Promise<PdfGenerado> {
  const tipo = validarPdfInput(input);
  const qrUrl = buildQrUrl(input, opts.qrUrlBase ?? QR_URL_BASE);
  // Corrección de errores M y 4 módulos de margen (zona de silencio) para que lo lea cualquier cámara.
  const qrPng = await QRCode.toDataURL(qrUrl, { errorCorrectionLevel: "M", margin: 4, scale: 6, type: "image/png" });

  const doc = new PdfPrinter(FUENTES).createPdfKitDocument(buildDocDefinition(input, tipo, qrPng));
  const trozos: Buffer[] = [];
  const fin = new Promise<void>((resolve, reject) => {
    doc.on("end", resolve);
    doc.on("error", reject);
  });
  doc.on("data", (t: Buffer) => trozos.push(t));
  doc.end();
  await fin;

  const pdf = Buffer.concat(trozos);
  return { pdf, sha256: createHash("sha256").update(pdf).digest("hex"), versionPlantilla: VERSION_PLANTILLA, qrUrl };
}
