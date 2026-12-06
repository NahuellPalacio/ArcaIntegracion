import jsQR from "jsqr";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

/** pdfjs entrega la imagen como RGBA, RGB, gris de 8 bits o 1 bit por píxel: se normaliza a RGBA para jsQR. */
function aRgba(data: Uint8Array | Uint8ClampedArray, w: number, h: number): Uint8ClampedArray {
  const n = w * h;
  const out = new Uint8ClampedArray(n * 4);
  if (data.length === n * 4) out.set(data);
  else if (data.length === n * 3) {
    for (let p = 0; p < n; p++) out.set([data[p * 3]!, data[p * 3 + 1]!, data[p * 3 + 2]!, 255], p * 4);
  } else if (data.length === n) {
    for (let p = 0; p < n; p++) out.set([data[p]!, data[p]!, data[p]!, 255], p * 4);
  } else {
    const fila = Math.ceil(w / 8);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const v = (data[y * fila + (x >> 3)]! >> (7 - (x & 7))) & 1 ? 255 : 0;
        out.set([v, v, v, 255], (y * w + x) * 4);
      }
  }
  return out;
}

/** Texto de la primera página y contenido de los QR que se decodifican de sus imágenes. */
export async function leerPdf(buf: Buffer): Promise<{ texto: string; qr: string[]; paginas: number }> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0, useSystemFonts: true, isEvalSupported: false }).promise;
  const page = await doc.getPage(1);
  const contenido = await page.getTextContent();
  const texto = contenido.items.map((i) => ("str" in i ? i.str : "")).join(" ").replace(/\s+/g, " ");
  const qr: string[] = [];
  const ops = await page.getOperatorList();
  for (let k = 0; k < ops.fnArray.length; k++) {
    if (ops.fnArray[k] !== pdfjs.OPS.paintImageXObject) continue;
    const nombre = ops.argsArray[k][0] as string;
    const almacen = nombre.startsWith("g_") ? page.commonObjs : page.objs;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const img = await new Promise<any>((resolve) => almacen.get(nombre, resolve));
    const r = img?.data ? jsQR(aRgba(img.data, img.width, img.height), img.width, img.height) : null;
    if (r) qr.push(r.data);
  }
  return { texto, qr, paginas: doc.numPages };
}

/** El JSON que ARCA especifica dentro del QR. */
export const datosDelQr = (url: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(new URL(url).searchParams.get("p")!, "base64").toString("utf8"));
