// Datos de un receptor a partir de su CUIT, como hace "Comprobantes en línea": nombre o razón social y domicilios del padrón
// (A13), y una condición frente al IVA sugerida por la constancia de inscripción. No toca comprobantes.
import { ArcaPadronError, ArcaSoapFault, ArcaTransportError, condicionIvaSugerida, esCuitValido, textoDomicilio, type DomicilioPadron } from "@nahuellpalacio/arca";
import { emisores } from "@nahuellpalacio/billing-db";
import { and, eq } from "drizzle-orm";
import type { Contexto } from "./tipos";

export interface DomicilioConsultado {
  /** "FISCAL" o "LEGAL/REAL". */
  tipo: string;
  /** Una línea, lista para imprimir: "AV CORRIENTES 1234, CP 1043, CIUDAD AUTONOMA BUENOS AIRES". */
  texto: string;
}

export interface PersonaConsultada {
  cuit: string;
  /** Razón social, o "APELLIDO NOMBRE". */
  nombre: string;
  tipoPersona?: string;
  estadoClave?: string;
  /** Sin repetidos; el fiscal primero. */
  domicilios: DomicilioConsultado[];
  /** CondicionIVAReceptorId que sugiere la constancia; undefined si no se pudo saber. Quien factura la confirma. */
  condicionIva?: number;
  /** Lo que no se pudo consultar o vino incompleto, para mostrar. */
  avisos: string[];
}

function domicilios(lista: DomicilioPadron[]): DomicilioConsultado[] {
  const vistos = new Set<string>();
  const orden = (d: DomicilioPadron) => (d.tipo === "FISCAL" ? 0 : 1);
  return [...lista]
    .sort((a, b) => orden(a) - orden(b))
    .map((d) => ({ tipo: d.tipo, texto: textoDomicilio(d) }))
    .filter((d) => d.texto && !vistos.has(d.texto) && vistos.add(d.texto));
}

function avisoConstancia(err: unknown): string {
  if (err instanceof ArcaPadronError && err.motivo === "no-autorizado")
    return "No se pudo sugerir la condición frente al IVA: el certificado no tiene autorizado el servicio ws_sr_constancia_inscripcion.";
  if (err instanceof ArcaTransportError) return "ARCA no respondió la constancia de inscripción: elegí la condición frente al IVA a mano.";
  const msg = err instanceof ArcaPadronError || err instanceof ArcaSoapFault ? err.message : "error inesperado";
  return `No se pudo leer la constancia de inscripción (${msg}): elegí la condición frente al IVA a mano.`;
}

/**
 * Consulta el padrón con el certificado del emisor. Lanza ArcaPadronError (inexistente, inactiva, no-autorizado, invalida),
 * ArcaTransportError o ArcaSoapFault si no hay nombre que mostrar. Si solo falla la constancia, sigue con un aviso; si solo
 * falla el A13 por falta de autorización, usa el nombre y el domicilio fiscal de la constancia.
 */
export async function consultarPadron(ctx: Contexto, org: string, emisorId: string, cuit: string): Promise<PersonaConsultada> {
  if (!ctx.padron) throw new Error("El contexto no tiene configurada la consulta al padrón (Contexto.padron)");
  if (!esCuitValido(cuit)) throw new ArcaPadronError("invalida", "La CUIT no es válida");
  const [emisor] = await ctx.transaccion(org, (tx) => tx.select().from(emisores).where(and(eq(emisores.id, emisorId), eq(emisores.organizacionId, org))).limit(1));
  if (!emisor) throw new Error(`No existe el emisor ${emisorId}`);
  const gw = await ctx.padron(emisor);
  const [a13, constancia] = await Promise.allSettled([gw.persona(cuit), gw.constancia(cuit)]);

  const avisos: string[] = [];
  let condicionIva: number | undefined;
  if (constancia.status === "fulfilled") {
    condicionIva = condicionIvaSugerida(constancia.value);
    avisos.push(...constancia.value.errores);
    if (condicionIva === undefined && !constancia.value.errores.length) avisos.push("La constancia no alcanza para sugerir la condición frente al IVA: elegila a mano.");
  } else {
    avisos.push(avisoConstancia(constancia.reason));
  }

  if (a13.status === "fulfilled") {
    const p = a13.value;
    return { cuit, nombre: p.nombre, tipoPersona: p.tipoPersona, estadoClave: p.estadoClave, domicilios: domicilios(p.domicilios), condicionIva, avisos };
  }
  const c = constancia.status === "fulfilled" ? constancia.value : undefined;
  if (a13.reason instanceof ArcaPadronError && a13.reason.motivo === "no-autorizado" && c?.nombre) {
    return {
      cuit,
      nombre: c.nombre,
      tipoPersona: c.tipoPersona,
      estadoClave: c.estadoClave,
      domicilios: domicilios(c.domicilioFiscal ? [c.domicilioFiscal] : []),
      condicionIva,
      avisos: [...avisos, "Solo el domicilio fiscal: el certificado no tiene autorizado el servicio ws_sr_padron_a13."],
    };
  }
  throw a13.reason;
}
