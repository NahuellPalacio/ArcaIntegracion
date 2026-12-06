import { facturaDelGrupo } from "@nahuellpalacio/billing-pdf";
import { muestra } from "@nahuellpalacio/billing-pdf/muestras";

export { facturaDelGrupo };

/** El cuerpo de `POST /comprobantes` para un tipo, a partir de los datos de muestra del paquete de PDF. */
export function cuerpoDeMuestra(emisorId: string, codigo: number, over: Record<string, unknown> = {}) {
  const m = muestra(codigo);
  const c = m.comprobante;
  return {
    emisorId,
    puntoVenta: 1,
    tipoComprobante: codigo,
    concepto: c.concepto,
    receptor: { docTipo: m.receptor.docTipo, docNro: m.receptor.docNro, nombre: m.receptor.nombre, domicilio: m.receptor.domicilio, condicionIvaId: m.receptor.condicionIva.id },
    fechaComprobante: c.fechaComprobante,
    fechaServicioDesde: c.fechaServicioDesde,
    fechaServicioHasta: c.fechaServicioHasta,
    fechaVtoPago: c.fechaVtoPago,
    moneda: c.moneda,
    cotizacion: c.cotizacion,
    impTotal: c.impTotal,
    impTotConc: c.impTotConc,
    impNeto: c.impNeto,
    impOpEx: c.impOpEx,
    impTrib: c.impTrib,
    impIva: c.impIva,
    lineas: c.lineas,
    iva: c.iva,
    tributos: c.tributos,
    condicionVenta: c.condicionVenta,
    fce: c.fce,
    ...over,
  };
}
