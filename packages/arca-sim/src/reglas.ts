import { toCents, type CodeMsg } from "@nahuellpalacio/arca";
import { COD, CONDICIONES_IVA_RECEPTOR, MONEDAS, TIPOS_DOC, TIPOS_IVA, type TipoSim } from "./catalogos";

/** Un FECAEDetRequest ya interpretado. Los importes siguen siendo string: se operan en centavos con BigInt. */
export interface DetReq {
  concepto: number;
  docTipo: number;
  docNro: string;
  cbteNro: number;
  cbteFch?: string;
  impTotal: string;
  impTotConc: string;
  impNeto: string;
  impOpEx: string;
  impTrib: string;
  impIva: string;
  fchServDesde?: string;
  fchServHasta?: string;
  fchVtoPago?: string;
  monId: string;
  monCotiz?: string;
  condicionIva?: number;
  asoc: Array<{ tipo: number; ptoVta: number; nro: number; cuit?: string }>;
  tributos: Array<{ id: number; desc?: string; baseImp: string; alic: string; importe: string }>;
  iva: Array<{ id: number; baseImp: string; importe: string }>;
  opcionales: Array<{ id: string; valor: string }>;
}

export interface ContextoRegla {
  tipo: TipoSim;
  /** Último número autorizado de la secuencia (emisor + punto de venta + tipo). */
  ultimo: number;
  /** yyyymmdd en hora argentina. */
  hoy: string;
  existe: (tipo: number, ptoVta: number, nro: number) => boolean;
}

const obs = (code: number, msg: string): CodeMsg => ({ code, msg: `[SIM] ${msg}` });

/** yyyymmdd -> días desde 1970 (UTC), para comparar fechas sin zonas horarias. */
const dias = (f: string): number => Date.UTC(Number(f.slice(0, 4)), Number(f.slice(4, 6)) - 1, Number(f.slice(6, 8))) / 86_400_000;
const esFecha = (f: string | undefined): f is string => !!f && /^\d{8}$/.test(f) && dias(f) === Math.floor(dias(f));

/** alícuota en centésimas de punto: 21 % -> 2100 */
const BP: Record<number, bigint> = { 3: 0n, 4: 1050n, 5: 2100n, 6: 2700n, 8: 500n, 9: 250n };

/**
 * Devuelve las observaciones que motivan un rechazo (R). Lista vacía = aprobado.
 * Junta todas en vez de cortar en la primera, como hace ARCA.
 */
export function evaluarCae(d: DetReq, c: ContextoRegla): CodeMsg[] {
  const out: CodeMsg[] = [];
  const t = c.tipo;

  // --- Numeración (código documentado por ARCA) ---
  if (d.cbteNro !== c.ultimo + 1) {
    out.push({
      code: COD.NUMERACION,
      msg: "El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.",
    });
  }

  // --- Importes ---
  let cents: Record<"total" | "conc" | "neto" | "ex" | "trib" | "iva", bigint> | undefined;
  try {
    cents = {
      total: toCents(d.impTotal, "ImpTotal"),
      conc: toCents(d.impTotConc, "ImpTotConc"),
      neto: toCents(d.impNeto, "ImpNeto"),
      ex: toCents(d.impOpEx, "ImpOpEx"),
      trib: toCents(d.impTrib, "ImpTrib"),
      iva: toCents(d.impIva, "ImpIVA"),
    };
  } catch (e) {
    out.push(obs(COD.IMPORTES, `Importe inválido: ${(e as Error).message}`));
  }
  if (cents) {
    if (cents.total !== cents.conc + cents.neto + cents.ex + cents.iva + cents.trib) {
      out.push(obs(COD.IMPORTES, "ImpTotal debe ser ImpTotConc + ImpNeto + ImpOpEx + ImpIVA + ImpTrib"));
    }
    const sumIva = d.iva.reduce((a, x) => a + toCents(x.importe, "Iva.Importe"), 0n);
    const sumBase = d.iva.reduce((a, x) => a + toCents(x.baseImp, "Iva.BaseImp"), 0n);
    const sumTrib = d.tributos.reduce((a, x) => a + toCents(x.importe, "Tributo.Importe"), 0n);
    if (sumTrib !== cents.trib) out.push(obs(COD.IMPORTES, "ImpTrib no coincide con la suma de Tributos"));

    if (t.clase === "C") {
      if (d.iva.length > 0 || cents.iva !== 0n) out.push(obs(COD.IVA_INCONSISTENTE, "Los comprobantes clase C no discriminan IVA"));
    } else {
      if (cents.neto > 0n && d.iva.length === 0) out.push(obs(COD.IVA_INCONSISTENTE, "Falta el detalle de alícuotas de IVA"));
      if (d.iva.length > 0) {
        if (sumIva !== cents.iva) out.push(obs(COD.IVA_INCONSISTENTE, "ImpIVA no coincide con la suma de las alícuotas"));
        if (sumBase !== cents.neto) out.push(obs(COD.IVA_INCONSISTENTE, "ImpNeto no coincide con la suma de las bases imponibles"));
        for (const a of d.iva) {
          const bp = BP[a.id];
          if (bp === undefined || !TIPOS_IVA.some(([id]) => id === a.id)) {
            out.push(obs(COD.IVA_INCONSISTENTE, `Alícuota de IVA desconocida: ${a.id}`));
            continue;
          }
          const esperado = (toCents(a.baseImp, "Iva.BaseImp") * bp + 5000n) / 10000n;
          const dif = esperado - toCents(a.importe, "Iva.Importe");
          if (dif > 1n || dif < -1n) out.push(obs(COD.IVA_INCONSISTENTE, `El importe de IVA no corresponde a la alícuota ${a.id}`));
        }
      }
    }
  }

  // --- Receptor ---
  if (!TIPOS_DOC.some(([id]) => id === d.docTipo) || !/^\d{1,11}$/.test(d.docNro)) {
    out.push(obs(COD.DOCUMENTO_INVALIDO, "DocTipo/DocNro inválidos"));
  } else if (t.clase === "A" && d.docTipo !== 80) {
    out.push(obs(COD.DOCUMENTO_INVALIDO, "Los comprobantes clase A requieren receptor identificado con CUIT (DocTipo 80)"));
  }
  if (d.condicionIva === undefined) {
    out.push({ code: 10246, msg: "Campo Condición Frente al IVA del receptor es obligatorio" });
  } else {
    const cond = CONDICIONES_IVA_RECEPTOR.find((x) => x.id === d.condicionIva);
    if (!cond || !cond.clases.includes(t.clase)) {
      out.push(obs(COD.CONDICION_IVA_INCOMPATIBLE, `La condición IVA del receptor ${d.condicionIva} no corresponde a un comprobante clase ${t.clase}`));
    }
  }

  // --- Fechas ---
  const fch = d.cbteFch ?? c.hoy;
  if (!esFecha(fch)) {
    out.push(obs(COD.FECHA_FUERA_DE_RANGO, "CbteFch inválida"));
  } else {
    const limite = d.concepto === 1 ? 5 : 10;
    if (Math.abs(dias(fch) - dias(c.hoy)) > limite) {
      out.push(obs(COD.FECHA_FUERA_DE_RANGO, `La fecha del comprobante debe estar a ${limite} días o menos de hoy`));
    }
  }
  if (![1, 2, 3].includes(d.concepto)) out.push(obs(COD.REQUEST_INVALIDO, "Concepto inválido"));
  if (d.concepto !== 1 && !(esFecha(d.fchServDesde) && esFecha(d.fchServHasta) && esFecha(d.fchVtoPago))) {
    out.push(obs(COD.FECHA_FUERA_DE_RANGO, "Concepto 2 o 3 requiere FchServDesde, FchServHasta y FchVtoPago"));
  }
  if (!MONEDAS.some(([id]) => id === d.monId)) out.push(obs(COD.REQUEST_INVALIDO, `Moneda desconocida: ${d.monId}`));

  // --- Notas de crédito/débito ---
  if (t.nota === "NC" || t.nota === "ND") {
    if (d.asoc.length === 0) {
      out.push(obs(COD.FALTAN_ASOCIADOS, "Las notas de crédito y débito requieren comprobante asociado"));
    }
    for (const a of d.asoc) {
      if (!c.existe(a.tipo, a.ptoVta, a.nro)) {
        out.push(obs(COD.ASOCIADO_INEXISTENTE, `El comprobante asociado ${a.tipo}-${a.ptoVta}-${a.nro} no existe`));
      }
    }
  }

  // --- Factura de crédito electrónica MiPyME ---
  if (t.fce && t.nota === "F") {
    const cbu = d.opcionales.find((o) => o.id === "2101")?.valor;
    if (!cbu || !/^\d{22}$/.test(cbu)) out.push(obs(COD.FCE_SIN_CBU, "Las FCE requieren el CBU del emisor (opcional 2101, 22 dígitos)"));
  }

  return out;
}
