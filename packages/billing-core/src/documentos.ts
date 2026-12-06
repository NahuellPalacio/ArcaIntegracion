import { autorizaciones, documentosComprobante, emisores } from "@nahuellpalacio/billing-db";
import { renderComprobantePdf } from "@nahuellpalacio/billing-pdf";
import { and, eq } from "drizzle-orm";
import { cargarContenido, cargarFila, evento } from "./comprobantes";
import { aPdfInput } from "./contenido";
import { EstadoInvalido, type Contexto } from "./tipos";
import { mensaje, sha256 } from "./util";

const pad = (n: number, w: number) => String(n).padStart(w, "0");

export interface DocumentoGenerado {
  estado: "DISPONIBLE" | "ERROR";
  sha256?: string;
  claveAlmacenamiento?: string;
  error?: string;
}

/**
 * Genera el PDF de un comprobante AUTORIZADO desde sus datos y su autorización, sin tocar ARCA, y lo guarda.
 * Un fallo acá (p. ej. al emisor le faltan datos fiscales) queda registrado como ERROR y NO afecta lo fiscal:
 * el comprobante sigue autorizado y el PDF se puede regenerar cuando se corrija la causa.
 */
export async function generarDocumento(ctx: Contexto, org: string, comprobanteId: string): Promise<DocumentoGenerado> {
  const datos = await ctx.transaccion(org, async (tx) => {
    const fila = await cargarFila(tx, org, comprobanteId);
    if (fila.estado !== "AUTORIZADO") throw new EstadoInvalido(`Solo se genera el PDF de un comprobante AUTORIZADO (está ${fila.estado})`);
    const [emisor] = await tx.select().from(emisores).where(and(eq(emisores.id, fila.emisorId), eq(emisores.organizacionId, org))).limit(1);
    const [aut] = await tx.select().from(autorizaciones).where(and(eq(autorizaciones.comprobanteId, fila.id), eq(autorizaciones.organizacionId, org))).limit(1);
    const contenido = await cargarContenido(tx, org, fila);
    return { fila, emisor: emisor!, aut: aut!, contenido };
  });

  const guardar = (valores: { estado: "DISPONIBLE" | "ERROR"; sha256?: string; claveAlmacenamiento?: string; versionPlantilla?: string; error?: string }) =>
    ctx.transaccion(org, async (tx) => {
      const set = {
        estado: valores.estado,
        sha256: valores.sha256 ?? null,
        claveAlmacenamiento: valores.claveAlmacenamiento ?? null,
        versionPlantilla: valores.versionPlantilla ?? null,
        error: valores.error ?? null,
        actualizadoEn: ctx.ahora(),
      };
      await tx
        .insert(documentosComprobante)
        .values({ organizacionId: org, comprobanteId, tipo: "pdf", ...set })
        .onConflictDoUpdate({ target: [documentosComprobante.comprobanteId, documentosComprobante.tipo], set });
      await evento(tx, org, comprobanteId, valores.estado === "DISPONIBLE" ? "DOCUMENTO_GENERADO" : "DOCUMENTO_ERROR", {
        sha256: valores.sha256,
        error: valores.error,
      });
    });

  try {
    const { fila, emisor, aut, contenido } = datos;
    const r = await renderComprobantePdf(aPdfInput(contenido, aut.numero, emisor, { cae: aut.cae, caeVencimiento: aut.caeVencimiento }));
    const clave = `${org}/${emisor.id}/${pad(fila.tipoComprobante, 3)}-${pad(fila.puntoVenta, 5)}-${pad(aut.numero, 8)}-${r.sha256.slice(0, 16)}.pdf`;
    await ctx.almacen.guardar(clave, r.pdf);
    await guardar({ estado: "DISPONIBLE", sha256: r.sha256, claveAlmacenamiento: clave, versionPlantilla: r.versionPlantilla });
    return { estado: "DISPONIBLE", sha256: r.sha256, claveAlmacenamiento: clave };
  } catch (e) {
    const error = mensaje(e);
    await guardar({ estado: "ERROR", error });
    return { estado: "ERROR", error };
  }
}

/** Lee el PDF guardado y verifica su integridad contra el sha256 registrado. Devuelve null si no hay documento disponible. */
export async function leerDocumento(ctx: Contexto, org: string, comprobanteId: string): Promise<{ pdf: Buffer; sha256: string } | null> {
  const [d] = await ctx.transaccion(org, (tx) =>
    tx
      .select()
      .from(documentosComprobante)
      .where(and(eq(documentosComprobante.comprobanteId, comprobanteId), eq(documentosComprobante.organizacionId, org), eq(documentosComprobante.tipo, "pdf")))
      .limit(1),
  );
  if (!d || d.estado !== "DISPONIBLE" || !d.claveAlmacenamiento || !d.sha256) return null;
  const pdf = await ctx.almacen.leer(d.claveAlmacenamiento);
  if (sha256(pdf) !== d.sha256) throw new Error(`El documento ${d.claveAlmacenamiento} no coincide con su sha256 registrado`);
  return { pdf, sha256: d.sha256 };
}
