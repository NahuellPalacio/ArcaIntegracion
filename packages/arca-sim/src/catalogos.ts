/**
 * Catálogos y reglas del lado "ARCA" del simulador.
 *
 * LOS CATÁLOGOS SON REALES: vienen de `captura-homologacion.ts`, capturado de ARCA homologación (FEParamGet*). Eso incluye
 * los 36 tipos de comprobante, los tipos de documento, IVA, monedas, tributos, conceptos y las condiciones de IVA del
 * receptor por clase.
 *
 * LAS REGLAS SIGUEN SIENDO UN MODELO: qué tipos puede emitir cada condición de emisor (ARCA no lo expone en un catálogo),
 * las ventanas de fecha y el resto de las validaciones de `reglas.ts` están modelados de memoria del manual y se contrastan
 * emitiendo en homologación. Por eso los códigos de error propios llevan el prefijo "[SIM]" y están en el rango 9xxxx.
 */
import { CAPTURA } from "./captura-homologacion";

export type CondicionEmisor = "RI" | "MONOTRIBUTO" | "EXENTO";
export type Clase = "A" | "B" | "C";
export type Nota = "F" | "ND" | "NC" | "R" | "NV";

export interface TipoSim {
  id: number;
  /** Descripción tal como la devuelve ARCA. */
  desc: string;
  clase: Clase;
  nota: Nota;
  /** Factura de Crédito Electrónica MiPyME */
  fce: boolean;
  /** Comprobantes "A con Leyenda 'Operación Sujeta a Retención'" (códigos 51 a 54). */
  leyenda: boolean;
}

function descripcionReal(id: number): string {
  const fila = CAPTURA.tiposCbte.find((r) => r.Id === String(id));
  if (!fila) throw new Error(`El tipo ${id} no está en la captura real de ARCA: regenerar con importar-captura o corregir TIPOS`);
  return fila.Desc;
}

const t = (id: number, nota: Nota, clase: Clase, o: { fce?: boolean; leyenda?: boolean } = {}): TipoSim => ({
  id,
  nota,
  clase,
  fce: o.fce ?? false,
  leyenda: o.leyenda ?? false,
  desc: descripcionReal(id),
});

/**
 * Los tipos para los que el simulador sabe aplicar reglas (27 de los 36 que lista ARCA). Los otros 9 son de uso especial
 * (34, 35, 39, 40, 49, 60, 61, 63, 64) y se pueden consultar en el catálogo pero no se pueden emitir en el simulador.
 */
export const TIPOS: readonly TipoSim[] = [
  t(1, "F", "A"), t(2, "ND", "A"), t(3, "NC", "A"), t(4, "R", "A"), t(5, "NV", "A"),
  t(6, "F", "B"), t(7, "ND", "B"), t(8, "NC", "B"), t(9, "R", "B"), t(10, "NV", "B"),
  t(11, "F", "C"), t(12, "ND", "C"), t(13, "NC", "C"), t(15, "R", "C"),
  t(51, "F", "A", { leyenda: true }), t(52, "ND", "A", { leyenda: true }), t(53, "NC", "A", { leyenda: true }), t(54, "R", "A", { leyenda: true }),
  t(201, "F", "A", { fce: true }), t(202, "ND", "A", { fce: true }), t(203, "NC", "A", { fce: true }),
  t(206, "F", "B", { fce: true }), t(207, "ND", "B", { fce: true }), t(208, "NC", "B", { fce: true }),
  t(211, "F", "C", { fce: true }), t(212, "ND", "C", { fce: true }), t(213, "NC", "C", { fce: true }),
];
export const TIPO_POR_ID: ReadonlyMap<number, TipoSim> = new Map(TIPOS.map((x) => [x.id, x]));

/** Qué tipos puede emitir cada condición del emisor. MODELADO (ARCA no lo publica en un catálogo). */
export const TIPOS_POR_CONDICION: Record<CondicionEmisor, readonly number[]> = {
  RI: TIPOS.filter((x) => x.clase === "A" || x.clase === "B").map((x) => x.id),
  MONOTRIBUTO: TIPOS.filter((x) => x.clase === "C").map((x) => x.id),
  EXENTO: TIPOS.filter((x) => x.clase === "C").map((x) => x.id),
};

/** Condiciones de IVA del receptor y clases de comprobante en las que ARCA las admite (REAL, de FEParamGetCondicionIvaReceptor). */
export const CONDICIONES_IVA_RECEPTOR: ReadonlyArray<{ id: number; desc: string; clases: ReadonlyArray<Clase> }> = (() => {
  const porId = new Map<number, { id: number; desc: string; clases: Clase[] }>();
  for (const f of CAPTURA.condicionIvaReceptor) {
    const id = Number(f["Id"]);
    const e = porId.get(id) ?? { id, desc: f["Desc"]!, clases: [] };
    e.clases.push(f["Cmp_Clase"] as Clase);
    porId.set(id, e);
  }
  return [...porId.values()];
})();

const idDesc = (filas: ReadonlyArray<Readonly<Record<string, string>>>): Array<[number, string]> => filas.map((f) => [Number(f["Id"]), f["Desc"]!]);
export const TIPOS_DOC: ReadonlyArray<[number, string]> = idDesc(CAPTURA.tiposDoc);
export const TIPOS_IVA: ReadonlyArray<[number, string]> = idDesc(CAPTURA.tiposIva);
export const TRIBUTOS: ReadonlyArray<[number, string]> = idDesc(CAPTURA.tributos);
export const CONCEPTOS: ReadonlyArray<[number, string]> = idDesc(CAPTURA.conceptos);
/** Los ids de moneda son texto: "PES", "DOL", "012"... */
export const MONEDAS: ReadonlyArray<[string, string]> = CAPTURA.monedas.map((f) => [f["Id"]!, f["Desc"]!]);

/** Códigos que ARCA documenta (manual WSFEv1) y los propios del simulador. */
export const COD = {
  TOKEN_INVALIDO: 600,
  CUIT_NO_INCLUIDA: 601,
  SIN_DATOS: 602,
  NUMERACION: 10016,
  // --- Propios del simulador: NO existen en ARCA ---
  PTO_VTA_NO_HABILITADO: 90001,
  TIPO_NO_PERMITIDO: 90002,
  FECHA_FUERA_DE_RANGO: 90003,
  IVA_INCONSISTENTE: 90004,
  DOCUMENTO_INVALIDO: 90005,
  CONDICION_IVA_INCOMPATIBLE: 90006,
  FALTAN_ASOCIADOS: 90007,
  ASOCIADO_INEXISTENTE: 90008,
  FCE_SIN_CBU: 90009,
  IMPORTES: 90010,
  REQUEST_INVALIDO: 90011,
} as const;
