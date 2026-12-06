/**
 * Datos de muestra, 100 % ficticios, coherentes con la letra de cada tipo (A/M discriminan IVA, B lo incluye, C no tiene).
 * Los usan los tests, el `demo`, y los tests de integración de los otros paquetes.
 */
import { TIPOS_COMPROBANTE, facturaDelGrupo, type TipoComprobanteInfo } from "./catalogos";
import type { EmisorPdf, PdfInput } from "./types";

export const EMISOR_RI: EmisorPdf = {
  cuit: "30000000007",
  razonSocial: "Empresa Demo S.A.",
  domicilio: "Av. Corrientes 1234, Ciudad Autónoma de Buenos Aires",
  condicionIva: "IVA Responsable Inscripto",
  ingresosBrutos: "901-123456-7",
  inicioActividades: "2015-03-01",
};

export const EMISOR_MONOTRIBUTO: EmisorPdf = {
  cuit: "20222222223",
  razonSocial: "Juan Pérez",
  domicilio: "Calle Falsa 123, Rosario, Santa Fe",
  condicionIva: "Responsable Monotributo",
  inicioActividades: "2020-01-15",
};

const centavos = (c: number): string => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, "0")}`;

/** n líneas gravadas al 21 % de $10,00 neto: neto 10n, IVA 2,10n. */
export function lineasGravadas(n: number) {
  const lineas = Array.from({ length: n }, (_, k) => ({
    codigo: `ART-${String(k + 1).padStart(3, "0")}`,
    descripcion: `Artículo de prueba número ${k + 1}`,
    cantidad: "1",
    unidadMedida: "unidades",
    precioUnitario: "10.00",
    alicuotaIvaId: 5,
    importe: "10.00",
  }));
  return { lineas, neto: centavos(1000 * n), iva: centavos(210 * n), total: centavos(1210 * n) };
}

export const TODOS_LOS_TIPOS: readonly TipoComprobanteInfo[] = [...TIPOS_COMPROBANTE.values()];

/** Comprobante de muestra coherente con el grupo del tipo. */
export function muestra(codigo: number, extra: { lineas?: number } = {}): PdfInput {
  const tipo = TIPOS_COMPROBANTE.get(codigo);
  if (!tipo) throw new RangeError(`Tipo de comprobante sin muestra: ${codigo}`);
  const base = {
    tipoComprobante: codigo,
    puntoVenta: 3,
    numero: 42,
    concepto: (tipo.fce ? 3 : 1) as 1 | 3,
    fechaComprobante: "2026-12-04",
    ...(tipo.fce ? { fechaServicioDesde: "2026-11-01", fechaServicioHasta: "2026-11-30", fechaVtoPago: "2026-12-30" } : {}),
    moneda: "PES",
    cotizacion: "1",
    impTotConc: "0.00",
    impOpEx: "0.00",
    condicionVenta: "Cuenta corriente",
    asociados:
      tipo.clase === "nota-credito" || tipo.clase === "nota-debito"
        ? [{ tipo: facturaDelGrupo(codigo), puntoVenta: 3, numero: 41, fecha: "2026-11-20" }]
        : [],
    ...(tipo.fce ? { fce: { cbu: "0170099220000067797370", alias: "demo.mipyme.cobros" } } : {}),
  };
  const autorizacion = { cae: "70417054367476", caeVencimiento: "2026-12-14" };

  if (tipo.iva === "discrimina") {
    const g = lineasGravadas(extra.lineas ?? 2);
    const conTributo = (extra.lineas ?? 2) === 2;
    // Dos líneas: 1000,00 al 21 % + 500,00 al 10,5 % (con una percepción), para ver varias alícuotas.
    const dos = {
      lineas: [
        { codigo: "SRV-01", descripcion: "Servicio de consultoría", cantidad: "10", unidadMedida: "horas", precioUnitario: "100.00", alicuotaIvaId: 5, importe: "1000.00" },
        { codigo: "PRD-02", descripcion: "Licencia anual de software", cantidad: "1", unidadMedida: "unidades", precioUnitario: "500.00", alicuotaIvaId: 4, importe: "500.00" },
      ],
      iva: [
        { alicuotaId: 5, baseImp: "1000.00", importe: "210.00" },
        { alicuotaId: 4, baseImp: "500.00", importe: "52.50" },
      ],
      impNeto: "1500.00",
      impIva: "262.50",
      impTrib: "30.00",
      tributos: [{ tributoId: 5, descripcion: "Percepción Ingresos Brutos", baseImp: "1500.00", alicuota: "2.00", importe: "30.00" }],
      impTotal: "1792.50",
    };
    const n = {
      lineas: g.lineas,
      iva: [{ alicuotaId: 5, baseImp: g.neto, importe: g.iva }],
      impNeto: g.neto,
      impIva: g.iva,
      impTrib: "0.00",
      tributos: [],
      impTotal: g.total,
    };
    return {
      emisor: EMISOR_RI,
      receptor: { docTipo: 80, docNro: "20000000001", nombre: "Cliente Ejemplo S.R.L.", domicilio: "San Martín 500, Córdoba", condicionIva: { id: 1 } },
      comprobante: { ...base, ...(conTributo ? dos : n) },
      autorizacion,
    };
  }

  if (tipo.iva === "contenido") {
    return {
      emisor: EMISOR_RI,
      receptor: { docTipo: 99, docNro: "0", condicionIva: { id: 5 } },
      comprobante: {
        ...base,
        lineas: [{ codigo: "PRD-10", descripcion: "Producto de prueba (IVA incluido)", cantidad: "1", unidadMedida: "unidades", precioUnitario: "1210.00", importe: "1210.00" }],
        iva: [{ alicuotaId: 5, baseImp: "1000.00", importe: "210.00" }],
        tributos: [],
        impNeto: "1000.00",
        impIva: "210.00",
        impTrib: "0.00",
        impTotal: "1210.00",
      },
      autorizacion,
    };
  }

  return {
    emisor: EMISOR_MONOTRIBUTO,
    receptor: { docTipo: 96, docNro: "30111222", nombre: "María González", domicilio: "Belgrano 10, Mendoza", condicionIva: { id: 5 } },
    comprobante: {
      ...base,
      lineas: [{ descripcion: "Servicio mensual de mantenimiento", cantidad: "1", unidadMedida: "servicios", precioUnitario: "1000.00", importe: "1000.00" }],
      iva: [],
      tributos: [],
      impNeto: "1000.00",
      impIva: "0.00",
      impTrib: "0.00",
      impTotal: "1000.00",
    },
    autorizacion,
  };
}
