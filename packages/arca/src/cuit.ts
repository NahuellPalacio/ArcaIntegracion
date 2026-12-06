const PESOS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2] as const;

/**
 * CUIT, CUIL o CDI: 11 dígitos, el último es el verificador (módulo 11 con pesos 5,4,3,2,7,6,5,4,3,2).
 * Si el resto es 1 el dígito sería 10 y no existe: ningún CUIT válido lo tiene (por eso AFIP cambia el prefijo a 23 o 24).
 * Valida el FORMATO; no dice si la persona existe en el padrón.
 */
export function esCuitValido(cuit: string): boolean {
  if (!/^\d{11}$/.test(cuit)) return false;
  if (/^0+$/.test(cuit)) return false; // todo ceros "cierra" el módulo 11 pero no es un CUIT
  const suma = PESOS.reduce((acc, peso, i) => acc + peso * Number(cuit[i]), 0);
  const resto = suma % 11;
  if (resto === 1) return false;
  return Number(cuit[10]) === (resto === 0 ? 0 : 11 - resto);
}

/** DocTipo de ARCA que se identifican con CUIT/CUIL/CDI y llevan dígito verificador: 80 CUIT, 86 CUIL, 87 CDI. */
export const DOC_TIPOS_CON_DIGITO_VERIFICADOR: ReadonlySet<number> = new Set([80, 86, 87]);
