import jsQR from "jsqr";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

export interface PaginaLeida {
  /** Texto de la página, una línea por renglón. */
  texto: string;
  /** Contenido de cada QR que se pudo decodificar de las imágenes de la página. */
  qr: string[];
}

/** pdfjs entrega la imagen como RGBA, RGB, gris de 8 bits o 1 bit por píxel: se normaliza a RGBA para jsQR. */
function aRgba(data: Uint8Array | Uint8ClampedArray, w: number, h: number): Uint8ClampedArray {
  const n = w * h;
  const out = new Uint8ClampedArray(n * 4);
  if (data.length === n * 4) {
    out.set(data);
  } else if (data.length === n * 3) {
    for (let p = 0; p < n; p++) {
      out[p * 4] = data[p * 3]!;
      out[p * 4 + 1] = data[p * 3 + 1]!;
      out[p * 4 + 2] = data[p * 3 + 2]!;
      out[p * 4 + 3] = 255;
    }
  } else if (data.length === n) {
    for (let p = 0; p < n; p++) out.set([data[p]!, data[p]!, data[p]!, 255], p * 4);
  } else {
    const fila = Math.ceil(w / 8);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const bit = (data[y * fila + (x >> 3)]! >> (7 - (x & 7))) & 1;
        const v = bit ? 255 : 0;
        out.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
  }
  return out;
}

export async function leerPdf(buf: Buffer): Promise<PaginaLeida[]> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0, useSystemFonts: true, isEvalSupported: false }).promise;
  const paginas: PaginaLeida[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);

    const contenido = await page.getTextContent();
    const lineas: string[] = [];
    let linea = "";
    let ultimaY: number | null = null;
    for (const it of contenido.items) {
      if (!("str" in it)) continue;
      const y = it.transform[5] as number;
      if (ultimaY !== null && Math.abs(y - ultimaY) > 2) {
        lineas.push(linea);
        linea = "";
      }
      linea += `${it.str} `;
      ultimaY = y;
    }
    lineas.push(linea);

    const qr: string[] = [];
    const ops = await page.getOperatorList();
    for (let k = 0; k < ops.fnArray.length; k++) {
      if (ops.fnArray[k] !== pdfjs.OPS.paintImageXObject) continue;
      const nombre = ops.argsArray[k][0] as string;
      const almacen = nombre.startsWith("g_") ? page.commonObjs : page.objs;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const img = await new Promise<any>((resolve) => almacen.get(nombre, resolve));
      if (!img?.data) continue;
      const hallado = jsQR(aRgba(img.data, img.width, img.height), img.width, img.height);
      if (hallado) qr.push(hallado.data);
    }
    paginas.push({ texto: lineas.join("\n"), qr });
  }
  return paginas;
}

/** Colapsa espacios para poder buscar "Comp. Nro: 00000042" aunque pdfjs separe el rótulo en negrita del valor. */
export const plano = (s: string): string => s.replace(/\s+/g, " ").trim();
