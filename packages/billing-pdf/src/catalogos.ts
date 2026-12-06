/**
 * Catálogos mínimos para ROTULAR el PDF. La fuente de verdad son los catálogos de ARCA (FEParamGetTiposCbte,
 * FEParamGetTiposDoc, FEParamGetCondicionIvaReceptor...), que la app guarda en `catalogos_arca`. Un código que no esté acá
 * falla con un error explícito: no se imprime un comprobante fiscal con un rótulo adivinado.
 *
 * Contrastado con ARCA homologación el 2026-12-05 (FEParamGet*). Hallazgo: ARCA lista 36 tipos y NO existe la clase M; los
 * códigos 51 a 54 son comprobantes A "con Leyenda 'Operación Sujeta a Retención'". De los 36 se cubren 27; los 9 restantes
 * son de uso especial (34, 35, 39, 40, 49, 60, 61, 63, 64).
 */
export type Letra = "A" | "B" | "C";
export type Clase = "factura" | "nota-debito" | "nota-credito" | "recibo" | "nota-venta";
/** discrimina: IVA discriminado (A) · contenido: precios con IVA incluido e "IVA contenido" (B) · ninguno: C */
export type TratamientoIva = "discrimina" | "contenido" | "ninguno";

export interface TipoComprobanteInfo {
  codigo: number;
  titulo: string;
  letra: Letra;
  clase: Clase;
  /** Factura de Crédito Electrónica MiPyME */
  fce: boolean;
  iva: TratamientoIva;
  /** Leyenda que se imprime junto al título (comprobantes A "con leyenda": códigos 51 a 54). */
  leyenda?: string;
}

const IVA_POR_LETRA: Record<Letra, TratamientoIva> = { A: "discrimina", B: "contenido", C: "ninguno" };

export const LEYENDA_RETENCION = "Operación Sujeta a Retención";

function tipo(codigo: number, titulo: string, letra: Letra, clase: Clase, o: { fce?: boolean; leyenda?: string } = {}): [number, TipoComprobanteInfo] {
  return [codigo, { codigo, titulo, letra, clase, fce: o.fce ?? false, iva: IVA_POR_LETRA[letra], ...(o.leyenda ? { leyenda: o.leyenda } : {}) }];
}

const FCE = "ELECTRÓNICA MiPyMEs (FCE)";
const RET = { leyenda: LEYENDA_RETENCION };

export const TIPOS_COMPROBANTE: ReadonlyMap<number, TipoComprobanteInfo> = new Map([
  tipo(1, "FACTURA", "A", "factura"),
  tipo(2, "NOTA DE DÉBITO", "A", "nota-debito"),
  tipo(3, "NOTA DE CRÉDITO", "A", "nota-credito"),
  tipo(4, "RECIBO", "A", "recibo"),
  tipo(5, "NOTA DE VENTA AL CONTADO", "A", "nota-venta"),
  tipo(6, "FACTURA", "B", "factura"),
  tipo(7, "NOTA DE DÉBITO", "B", "nota-debito"),
  tipo(8, "NOTA DE CRÉDITO", "B", "nota-credito"),
  tipo(9, "RECIBO", "B", "recibo"),
  tipo(10, "NOTA DE VENTA AL CONTADO", "B", "nota-venta"),
  tipo(11, "FACTURA", "C", "factura"),
  tipo(12, "NOTA DE DÉBITO", "C", "nota-debito"),
  tipo(13, "NOTA DE CRÉDITO", "C", "nota-credito"),
  tipo(15, "RECIBO", "C", "recibo"),
  tipo(51, "FACTURA", "A", "factura", RET),
  tipo(52, "NOTA DE DÉBITO", "A", "nota-debito", RET),
  tipo(53, "NOTA DE CRÉDITO", "A", "nota-credito", RET),
  tipo(54, "RECIBO", "A", "recibo", RET),
  tipo(201, `FACTURA DE CRÉDITO ${FCE}`, "A", "factura", { fce: true }),
  tipo(202, `NOTA DE DÉBITO ${FCE}`, "A", "nota-debito", { fce: true }),
  tipo(203, `NOTA DE CRÉDITO ${FCE}`, "A", "nota-credito", { fce: true }),
  tipo(206, `FACTURA DE CRÉDITO ${FCE}`, "B", "factura", { fce: true }),
  tipo(207, `NOTA DE DÉBITO ${FCE}`, "B", "nota-debito", { fce: true }),
  tipo(208, `NOTA DE CRÉDITO ${FCE}`, "B", "nota-credito", { fce: true }),
  tipo(211, `FACTURA DE CRÉDITO ${FCE}`, "C", "factura", { fce: true }),
  tipo(212, `NOTA DE DÉBITO ${FCE}`, "C", "nota-debito", { fce: true }),
  tipo(213, `NOTA DE CRÉDITO ${FCE}`, "C", "nota-credito", { fce: true }),
]);

/** Nombre corto para referenciar un comprobante asociado: "Factura A". */
export function nombreCorto(t: TipoComprobanteInfo): string {
  const base = t.titulo.charAt(0) + t.titulo.slice(1).toLowerCase();
  if (t.fce) return `${base.split(" electrónica")[0]} FCE ${t.letra}`;
  return `${base} ${t.letra}${t.leyenda ? " con leyenda" : ""}`;
}

/**
 * La factura "del mismo grupo" de un tipo. Es una convención de los DATOS DE MUESTRA para armar una nota de crédito o débito
 * que referencie algo coherente; no una regla de ARCA.
 */
export function facturaDelGrupo(codigo: number): number {
  const t = TIPOS_COMPROBANTE.get(codigo);
  if (!t) throw new RangeError(`Tipo de comprobante desconocido: ${codigo}`);
  if (t.leyenda) return 51;
  return (t.fce ? { A: 201, B: 206, C: 211 } : { A: 1, B: 6, C: 11 })[t.letra];
}

/** Id de alícuota de WSFEv1 -> rótulo. (Los ids 1 y 2 no son del catálogo de IVA de ARCA: se usan para no gravado y exento.) */
export const ALICUOTAS_IVA: ReadonlyMap<number, { rotulo: string; orden: number }> = new Map([
  [1, { rotulo: "No Gravado", orden: 0 }],
  [2, { rotulo: "Exento", orden: 1 }],
  [3, { rotulo: "0%", orden: 2 }],
  [9, { rotulo: "2,5%", orden: 3 }],
  [8, { rotulo: "5%", orden: 4 }],
  [4, { rotulo: "10,5%", orden: 5 }],
  [5, { rotulo: "21%", orden: 6 }],
  [6, { rotulo: "27%", orden: 7 }],
]);

/** FEParamGetTiposDoc (real). */
export const TIPOS_DOC: ReadonlyMap<number, string> = new Map([
  [80, "CUIT"], [86, "CUIL"], [87, "CDI"], [89, "LE"], [90, "LC"], [91, "CI Extranjera"], [92, "En trámite"],
  [93, "Acta de nacimiento"], [94, "Pasaporte"], [95, "CI Bs. As. RNP"], [96, "DNI"], [99, "Doc. (otro)"],
  [0, "CI Policía Federal"], [1, "CI Buenos Aires"], [2, "CI Catamarca"], [3, "CI Córdoba"], [4, "CI Corrientes"],
  [5, "CI Entre Ríos"], [6, "CI Jujuy"], [7, "CI Mendoza"], [8, "CI La Rioja"], [9, "CI Salta"], [10, "CI San Juan"],
  [11, "CI San Luis"], [12, "CI Santa Fe"], [13, "CI Santiago del Estero"], [14, "CI Tucumán"], [16, "CI Chaco"],
  [17, "CI Chubut"], [18, "CI Formosa"], [19, "CI Misiones"], [20, "CI Neuquén"], [21, "CI La Pampa"], [22, "CI Río Negro"],
  [23, "CI Santa Cruz"], [24, "CI Tierra del Fuego"],
]);

/** CondicionIVAReceptorId (RG 5616). Real (FEParamGetCondicionIvaReceptor). */
export const CONDICION_IVA_RECEPTOR: ReadonlyMap<number, string> = new Map([
  [1, "IVA Responsable Inscripto"],
  [4, "IVA Sujeto Exento"],
  [5, "Consumidor Final"],
  [6, "Responsable Monotributo"],
  [7, "Sujeto No Categorizado"],
  [8, "Proveedor del Exterior"],
  [9, "Cliente del Exterior"],
  [10, "IVA Liberado – Ley N° 19.640"],
  [13, "Monotributista Social"],
  [15, "IVA No Alcanzado"],
  [16, "Monotributo Trabajador Independiente Promovido"],
]);

/** FEParamGetTiposTributos (real). */
export const TRIBUTOS: ReadonlyMap<number, string> = new Map([
  [1, "Impuestos nacionales"],
  [2, "Impuestos provinciales"],
  [3, "Impuestos municipales"],
  [4, "Impuestos Internos"],
  [5, "IIBB"],
  [6, "Percepción de IVA"],
  [7, "Percepción de IIBB"],
  [8, "Percepciones por Impuestos Municipales"],
  [9, "Otras Percepciones"],
  [13, "Percepción de IVA a no Categorizado"],
  [99, "Otro"],
]);

export const SIMBOLO_MONEDA: Readonly<Record<string, string>> = { PES: "$", DOL: "U$S" };
