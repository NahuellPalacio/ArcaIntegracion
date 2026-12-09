import type { Content, TDocumentDefinitions, TableCell } from "pdfmake/interfaces";
import {
  ALICUOTAS_IVA,
  CONDICION_IVA_RECEPTOR,
  SIMBOLO_MONEDA,
  TIPOS_COMPROBANTE,
  TIPOS_DOC,
  TRIBUTOS,
  nombreCorto,
  type TipoComprobanteInfo,
} from "./catalogos";
import { aCentavos, formatFecha, formatMoneda, formatNumero, limpiarTexto, pad } from "./formato";
import type { PdfInput } from "./types";

/** Se guarda en `documentos_comprobante.version_plantilla`. Subirla cuando cambie el diseño o los textos. */
export const VERSION_PLANTILLA = "arca-pdf/1.1.0";

const MARGEN = 28;
const ALTO_PIE = 112;
/**
 * Lado del QR en puntos (96 pt ≈ 34 mm). La URL de un comprobante (~300 bytes) con corrección M da la versión 13
 * (69 módulos) + 8 de zona de silencio = 77: ~0,44 mm por módulo impreso. En pantalla a 100 % de zoom queda
 * en ~2 px por módulo, que ya es poco para algunas cámaras: ver README ("Escaneo del QR").
 */
const QR_PT = 96;
const GRIS = "#eeeeee";
const t = (s: string): string => limpiarTexto(s);

const campo = (label: string, valor: string): Content => ({
  text: [{ text: `${label}: `, bold: true }, valor],
  margin: [0, 1, 0, 1],
});

const caja = {
  hLineWidth: () => 0.8,
  vLineWidth: () => 0.8,
  paddingLeft: () => 7,
  paddingRight: () => 7,
  paddingTop: () => 5,
  paddingBottom: () => 5,
};

function cabecera(i: PdfInput, tipo: TipoComprobanteInfo): Content {
  const { emisor: e, comprobante: c } = i;
  const emisor: Content = {
    stack: [
      ...(e.logoDataUri ? [{ image: e.logoDataUri, fit: [150, 48], margin: [0, 0, 0, 6] } as Content] : []),
      { text: t(e.razonSocial), fontSize: 13, bold: true, margin: [0, 0, 0, 6] },
      campo("Domicilio Comercial", t(e.domicilio)),
      campo("Condición frente al IVA", t(e.condicionIva)),
    ],
  };
  const letra: Content = {
    stack: [
      { text: tipo.letra, fontSize: 36, bold: true, alignment: "center" },
      { text: `COD. ${pad(tipo.codigo, 2)}`, fontSize: 7, bold: true, alignment: "center" },
    ],
    margin: [0, 4, 0, 0],
  };
  const comprobante: Content = {
    stack: [
      { text: tipo.titulo, fontSize: tipo.fce ? 10 : 15, bold: true, margin: [0, 0, 0, tipo.leyenda ? 2 : 6] },
      ...(tipo.leyenda ? [{ text: tipo.leyenda.toUpperCase(), fontSize: 7.5, bold: true, margin: [0, 0, 0, 5] } as Content] : []),
      campo("Punto de Venta", pad(c.puntoVenta, 4)),
      campo("Comp. Nro", pad(c.numero, 8)),
      campo("Fecha de Emisión", formatFecha(c.fechaComprobante)),
      campo("CUIT", e.cuit),
      ...(e.ingresosBrutos ? [campo("Ingresos Brutos", t(e.ingresosBrutos))] : []),
      ...(e.inicioActividades ? [campo("Fecha de Inicio de Actividades", formatFecha(e.inicioActividades))] : []),
    ],
  };
  return {
    table: { widths: ["*", 64, "*"], body: [[emisor, letra, comprobante]] },
    layout: caja,
  };
}

function bloqueReceptor(i: PdfInput): Content {
  const { receptor: r, comprobante: c } = i;
  const docRotulo = TIPOS_DOC.get(r.docTipo) ?? `Doc. (${r.docTipo})`;
  const sinIdentificar = r.docTipo === 99 && /^0+$/.test(r.docNro);
  const condicion = r.condicionIva.descripcion ?? CONDICION_IVA_RECEPTOR.get(r.condicionIva.id);
  if (!condicion) {
    throw new RangeError(`Condición IVA del receptor ${r.condicionIva.id} sin descripción: informarla en receptor.condicionIva.descripcion`);
  }
  const filas: Content[][] = [
    [
      campo(sinIdentificar ? "Documento" : docRotulo, sinIdentificar ? "Sin identificar" : r.docNro),
      campo("Apellido y Nombre / Razón Social", t(r.nombre ?? (sinIdentificar ? "Consumidor Final" : "—"))),
    ],
    [campo("Condición frente al IVA", t(condicion)), campo("Domicilio", t(r.domicilio ?? "—"))],
    [
      campo("Condición de venta", t(c.condicionVenta ?? "—")),
      c.moneda === "PES"
        ? { text: "" }
        : campo("Moneda / Cotización", `${c.moneda} / ${formatNumero(c.cotizacion, 2, 6)}`),
    ],
  ];
  return { table: { widths: ["35%", "*"], body: filas as TableCell[][] }, layout: caja, margin: [0, 6, 0, 0] };
}

function bloquePeriodo(i: PdfInput): Content | null {
  const c = i.comprobante;
  if (c.concepto === 1) return null;
  return {
    table: {
      widths: ["*", "*", "*"],
      body: [
        [
          campo("Período Facturado Desde", formatFecha(c.fechaServicioDesde!)),
          campo("Hasta", formatFecha(c.fechaServicioHasta!)),
          campo("Fecha de Vto. para el pago", formatFecha(c.fechaVtoPago!)),
        ],
      ],
    },
    layout: caja,
    margin: [0, 6, 0, 0],
  };
}

function bloqueAsociados(i: PdfInput): Content | null {
  const { asociados } = i.comprobante;
  if (asociados.length === 0) return null;
  const items = asociados.map((a) => {
    const info = TIPOS_COMPROBANTE.get(a.tipo);
    const nombre = info ? nombreCorto(info) : `Comprobante tipo ${a.tipo}`;
    return `${nombre} ${pad(a.puntoVenta, 4)}-${pad(a.numero, 8)}${a.fecha ? ` (${formatFecha(a.fecha)})` : ""}`;
  });
  return {
    table: { widths: ["*"], body: [[campo("Comprobantes asociados", items.join(" · "))]] },
    layout: caja,
    margin: [0, 6, 0, 0],
  };
}

function tablaLineas(i: PdfInput, tipo: TipoComprobanteInfo): Content {
  const disc = tipo.iva === "discrimina";
  const th = (s: string, alignment: "left" | "right" | "center" = "left"): TableCell => ({
    text: s,
    bold: true,
    fillColor: GRIS,
    alignment,
    fontSize: 8,
  });
  const cabeza: TableCell[] = [
    th("Código"),
    th("Producto / Servicio"),
    th("Cantidad", "right"),
    th("U. Medida"),
    th("Precio Unit.", "right"),
    th("% Bonif.", "right"),
    ...(disc ? [th("Alícuota IVA", "right")] : []),
    th("Subtotal", "right"),
  ];
  const cuerpo: TableCell[][] = i.comprobante.lineas.map((l) => [
    { text: t(l.codigo ?? "") },
    { text: t(l.descripcion) },
    { text: formatNumero(l.cantidad, 2, 4), alignment: "right" },
    { text: t(l.unidadMedida ?? "unidades") },
    { text: formatNumero(l.precioUnitario, 2, 4), alignment: "right" },
    { text: formatNumero(l.bonificacionPct ?? "0", 2, 2), alignment: "right" },
    ...(disc
      ? [{ text: l.alicuotaIvaId === undefined ? "—" : (ALICUOTAS_IVA.get(l.alicuotaIvaId)?.rotulo ?? `Id ${l.alicuotaIvaId}`), alignment: "right" } as TableCell]
      : []),
    { text: formatMoneda(l.importe), alignment: "right" },
  ]);
  return {
    table: {
      headerRows: 1,
      dontBreakRows: true,
      widths: disc ? [40, "*", 44, 46, 58, 38, 44, 62] : [44, "*", 48, 52, 62, 42, 66],
      body: [cabeza, ...cuerpo],
    },
    layout: {
      hLineWidth: (idx: number, node: { table: { body: unknown[] } }) => (idx === 0 || idx === 1 || idx === node.table.body.length ? 0.8 : 0.2),
      vLineWidth: () => 0,
      hLineColor: () => "#666666",
      paddingTop: () => 3,
      paddingBottom: () => 3,
    },
    margin: [0, 8, 0, 0],
  };
}

function filaTotal(label: string, valor: string, negrita = false): TableCell[] {
  return [
    { text: label, alignment: "right", bold: negrita },
    { text: valor, alignment: "right", bold: negrita },
  ];
}

function bloqueTotales(i: PdfInput, tipo: TipoComprobanteInfo): Content {
  const c = i.comprobante;
  const sim = SIMBOLO_MONEDA[c.moneda] ?? c.moneda;
  const m = (s: string): string => `${sim} ${formatMoneda(s)}`;
  const distintoDeCero = (s: string): boolean => aCentavos(s) !== 0n;
  const filas: TableCell[][] = [];

  if (tipo.iva === "discrimina") {
    filas.push(filaTotal("Importe Neto Gravado:", m(c.impNeto)));
    if (distintoDeCero(c.impTotConc)) filas.push(filaTotal("Importe No Gravado:", m(c.impTotConc)));
    if (distintoDeCero(c.impOpEx)) filas.push(filaTotal("Importe Exento:", m(c.impOpEx)));
    const ordenadas = [...c.iva].sort(
      (a, b) => (ALICUOTAS_IVA.get(a.alicuotaId)?.orden ?? 99) - (ALICUOTAS_IVA.get(b.alicuotaId)?.orden ?? 99),
    );
    for (const x of ordenadas) {
      filas.push(filaTotal(`IVA ${ALICUOTAS_IVA.get(x.alicuotaId)?.rotulo ?? `(Id ${x.alicuotaId})`}:`, m(x.importe)));
    }
    filas.push(filaTotal("Importe Otros Tributos:", m(c.impTrib)));
  } else {
    // B y C: los precios de las líneas ya incluyen IVA; solo se muestran el subtotal y los tributos.
    if (distintoDeCero(c.impTrib)) {
      const subtotal = (aCentavos(c.impTotal) - aCentavos(c.impTrib)).toString().padStart(3, "0");
      filas.push(filaTotal("Subtotal:", m(`${subtotal.slice(0, -2)}.${subtotal.slice(-2)}`)));
      filas.push(filaTotal("Importe Otros Tributos:", m(c.impTrib)));
    }
  }
  filas.push(filaTotal("Importe Total:", m(c.impTotal), true));

  return {
    unbreakable: true,
    margin: [0, 8, 0, 0],
    columns: [
      { width: "*", text: "" },
      {
        width: 250,
        table: { widths: ["*", 90], body: filas },
        layout: { hLineWidth: () => 0, vLineWidth: () => 0, paddingTop: () => 2, paddingBottom: () => 2 },
      },
    ],
  };
}

function bloqueTransparencia(i: PdfInput, tipo: TipoComprobanteInfo): Content | null {
  if (tipo.iva !== "contenido") return null;
  const c = i.comprobante;
  const sim = SIMBOLO_MONEDA[c.moneda] ?? c.moneda;
  const filas: Content[] = [
    { text: "Régimen de Transparencia Fiscal al Consumidor", bold: true, fontSize: 8 },
    campo("IVA Contenido", `${sim} ${formatMoneda(c.impIva)}`),
  ];
  if (c.otrosImpuestosNacionalesIndirectos !== undefined) {
    filas.push(campo("Otros Impuestos Nacionales Indirectos", `${sim} ${formatMoneda(c.otrosImpuestosNacionalesIndirectos)}`));
  }
  return { table: { widths: ["*"], body: [[{ stack: filas }]] }, layout: caja, margin: [0, 8, 0, 0], unbreakable: true };
}

function bloqueTributos(i: PdfInput): Content | null {
  const { tributos, moneda } = i.comprobante;
  if (tributos.length === 0) return null;
  const sim = SIMBOLO_MONEDA[moneda] ?? moneda;
  const head: TableCell[] = ["Tributo", "Base imponible", "Alícuota %", "Importe"].map((s, k) => ({
    text: s,
    bold: true,
    fillColor: GRIS,
    fontSize: 8,
    alignment: k === 0 ? "left" : "right",
  }));
  const body: TableCell[][] = tributos.map((x) => [
    { text: t(x.descripcion ?? TRIBUTOS.get(x.tributoId) ?? `Tributo ${x.tributoId}`) },
    { text: `${sim} ${formatMoneda(x.baseImp)}`, alignment: "right" },
    { text: formatNumero(x.alicuota, 2, 2), alignment: "right" },
    { text: `${sim} ${formatMoneda(x.importe)}`, alignment: "right" },
  ]);
  return {
    unbreakable: true,
    margin: [0, 8, 0, 0],
    table: { headerRows: 1, widths: ["*", 90, 60, 90], body: [head, ...body] },
    layout: { hLineWidth: () => 0.2, vLineWidth: () => 0, hLineColor: () => "#666666", paddingTop: () => 2, paddingBottom: () => 2 },
  };
}

function bloqueFce(i: PdfInput): Content | null {
  const f = i.comprobante.fce;
  if (!f) return null;
  return {
    table: {
      widths: ["*"],
      body: [[{ stack: [campo("CBU del emisor", t(f.cbu)), ...(f.alias ? [campo("Alias CBU", t(f.alias))] : [])] }]],
    },
    layout: caja,
    margin: [0, 8, 0, 0],
    unbreakable: true,
  };
}

function bloqueObservaciones(i: PdfInput): Content | null {
  const o = i.comprobante.observaciones;
  if (!o) return null;
  return {
    margin: [0, 8, 0, 0],
    stack: [{ text: "Observaciones", bold: true }, { text: limpiarTexto(o, { multilinea: true }) }],
  };
}

export function buildDocDefinition(i: PdfInput, tipo: TipoComprobanteInfo, qrPngDataUri: string): TDocumentDefinitions {
  const { emisor: e, comprobante: c, autorizacion: a } = i;
  const numeroCompleto = `${pad(c.puntoVenta, 4)}-${pad(c.numero, 8)}`;
  const contenido: Content[] = [
    {
      table: { widths: ["*"], body: [[{ text: i.copia ?? "ORIGINAL", bold: true, alignment: "center", fontSize: 10 }]] },
      layout: caja,
    },
    cabecera(i, tipo),
    bloquePeriodo(i),
    bloqueReceptor(i),
    bloqueAsociados(i),
    tablaLineas(i, tipo),
    bloqueTributos(i),
    bloqueTotales(i, tipo),
    bloqueTransparencia(i, tipo),
    bloqueFce(i),
    bloqueObservaciones(i),
  ].filter((x): x is Content => x !== null);

  return {
    pageSize: "A4",
    pageMargins: [MARGEN, MARGEN, MARGEN, ALTO_PIE],
    defaultStyle: { font: "Helvetica", fontSize: 8.5 },
    info: {
      title: `${tipo.titulo} ${tipo.letra} ${numeroCompleto}`,
      author: t(e.razonSocial),
      subject: `CUIT ${e.cuit} - CAE ${a.cae}`,
      creator: VERSION_PLANTILLA,
      producer: VERSION_PLANTILLA,
      // Fija: con la misma entrada el PDF sale idéntico byte a byte (el sha256 de `documentos_comprobante` es estable).
      creationDate: new Date(`${c.fechaComprobante}T12:00:00Z`),
    },
    content: contenido,
    // Gris y casi transparente: se lee de un vistazo y no tapa los datos. Fuente y ángulo, los del documento.
    ...(i.marcaAgua ? { watermark: { text: limpiarTexto(i.marcaAgua), color: "#6b7280", opacity: 0.18, bold: true } } : {}),
    footer: (pagina: number, paginas: number): Content => ({
      margin: [MARGEN, 4, MARGEN, 0],
      columns: [
        { image: qrPngDataUri, fit: [QR_PT, QR_PT], width: QR_PT + 6 },
        {
          width: "*",
          margin: [6, 28, 0, 0],
          stack: [
            { text: "Comprobante Autorizado", bold: true, fontSize: 10, margin: [0, 0, 0, 3] },
            { text: [{ text: "CAE N°: ", bold: true }, a.cae] },
            { text: [{ text: "Fecha de Vto. de CAE: ", bold: true }, formatFecha(a.caeVencimiento)] },
          ],
        },
        { width: 80, text: `Pág. ${pagina}/${paginas}`, alignment: "right", margin: [0, QR_PT - 12, 0, 0] },
      ],
    }),
  };
}
