// Padrón simulado: responde Consulta a Padrón Alcance 13 (getPersona) y Constancia de inscripción (getPersona_v2) con la
// forma de los ejemplos de los manuales (A13 v1.4, constancia V.4.1). El formato de los SOAP Fault NO está en los manuales:
// los textos sí (A13 §5.3, constancia §5.3).
import { esc } from "@nahuellpalacio/arca";

export interface DomicilioSim {
  tipo: "FISCAL" | "LEGAL/REAL";
  direccion: string;
  localidad?: string;
  codigoPostal: string;
  provincia: string;
  idProvincia: number;
  estado?: string;
}

export interface PersonaSim {
  cuit: string;
  tipoPersona: "FISICA" | "JURIDICA";
  estadoClave?: "ACTIVO" | "INACTIVO";
  razonSocial?: string;
  apellido?: string;
  nombre?: string;
  domicilios: DomicilioSim[];
  /** Impuestos del régimen general (30 IVA, 32 IVA EXENTO...). */
  impuestos?: Array<{ id: number; descripcion: string }>;
  /** Categoría si es monotributista (agrega el impuesto 20 en datosMonotributo). */
  monotributo?: string;
}

const CABA = { provincia: "CIUDAD AUTONOMA BUENOS AIRES", idProvincia: 0 } as const;

/** Personas inventadas (CUIT con dígito verificador válido, nombres marcados como simulados) para probar en local. */
export const PADRON_PRUEBA: readonly PersonaSim[] = [
  {
    cuit: "30111111118",
    tipoPersona: "JURIDICA",
    razonSocial: "OBRA SOCIAL DE PRUEBA (SIMULADA)",
    impuestos: [{ id: 32, descripcion: "IVA EXENTO" }],
    domicilios: [
      { tipo: "FISCAL", direccion: "AV CORRIENTES 1234 Piso:5", codigoPostal: "1043", ...CABA, estado: "CONFIRMADO" },
      { tipo: "LEGAL/REAL", direccion: "AV RIVADAVIA 5000", codigoPostal: "1424", ...CABA, estado: "DECLARADO" },
    ],
  },
  {
    cuit: "30222222229",
    tipoPersona: "JURIDICA",
    razonSocial: "PREPAGA DE PRUEBA SA (SIMULADA)",
    impuestos: [
      { id: 10, descripcion: "GANANCIAS SOCIEDADES" },
      { id: 30, descripcion: "IVA" },
    ],
    domicilios: [
      { tipo: "FISCAL", direccion: "AV DEL LIBERTADOR 7000", codigoPostal: "1429", ...CABA, estado: "CONFIRMADO" },
      { tipo: "LEGAL/REAL", direccion: "CALLE 50 800", localidad: "LA PLATA", codigoPostal: "1900", provincia: "BUENOS AIRES", idProvincia: 1, estado: "DECLARADO" },
    ],
  },
  {
    cuit: "20333333334",
    tipoPersona: "FISICA",
    apellido: "GOMEZ",
    nombre: "JUAN (SIMULADO)",
    monotributo: "B LOCACIONES DE SERVICIO",
    domicilios: [{ tipo: "FISCAL", direccion: "SAN MARTIN 100", localidad: "ROSARIO", codigoPostal: "2000", provincia: "SANTA FE", idProvincia: 12, estado: "CONFIRMADO" }],
  },
  {
    cuit: "30444444440",
    tipoPersona: "JURIDICA",
    estadoClave: "INACTIVO",
    razonSocial: "EMPRESA INACTIVA SRL (SIMULADA)",
    domicilios: [{ tipo: "FISCAL", direccion: "BELGRANO 1", codigoPostal: "1092", ...CABA }],
  },
];

const t = (tag: string, v: string | number | undefined) => (v === undefined ? "" : `<${tag}>${esc(v)}</${tag}>`);

const domicilioXml = (d: DomicilioSim, tag: string, cp: "codigoPostal" | "codPostal") =>
  `<${tag}>${t(cp, d.codigoPostal)}${t("descripcionProvincia", d.provincia)}${t("direccion", d.direccion)}` +
  `${tag === "domicilio" ? t("estadoDomicilio", d.estado) : ""}${t("idProvincia", d.idProvincia)}${t("localidad", d.localidad ?? d.provincia)}${t("tipoDomicilio", d.tipo)}</${tag}>`;

const nombres = (p: PersonaSim) => `${t("apellido", p.apellido)}${t("nombre", p.nombre)}${t("razonSocial", p.razonSocial)}`;

/** El <persona> de getPersona (A13). */
export function personaA13Xml(p: PersonaSim): string {
  return (
    `<persona>${p.domicilios.map((d) => domicilioXml(d, "domicilio", "codigoPostal")).join("")}${t("estadoClave", p.estadoClave ?? "ACTIVO")}` +
    `${t("idPersona", p.cuit)}${nombres(p)}${t("tipoClave", "CUIT")}${t("tipoPersona", p.tipoPersona)}</persona>`
  );
}

const impuestoXml = (id: number, descripcion: string) =>
  `<impuesto>${t("descripcionImpuesto", descripcion)}${t("estadoImpuesto", "AC")}${t("idImpuesto", id)}${t("periodo", "202001")}</impuesto>`;

/** El contenido de <personaReturn> de getPersona_v2 (constancia). */
export function constanciaXml(p: PersonaSim): string {
  const fiscal = p.domicilios.find((d) => d.tipo === "FISCAL");
  const generales =
    `<datosGenerales>${t("apellido", p.apellido)}${fiscal ? domicilioXml(fiscal, "domicilioFiscal", "codPostal") : ""}${t("esSucesion", "NO")}` +
    `${t("estadoClave", p.estadoClave ?? "ACTIVO")}${t("idPersona", p.cuit)}${t("nombre", p.nombre)}${t("razonSocial", p.razonSocial)}` +
    `${t("tipoClave", "CUIT")}${t("tipoPersona", p.tipoPersona)}</datosGenerales>`;
  const mono = p.monotributo
    ? `<datosMonotributo><categoriaMonotributo>${t("descripcionCategoria", p.monotributo)}${t("idImpuesto", 20)}</categoriaMonotributo>${impuestoXml(20, "MONOTRIBUTO")}</datosMonotributo>`
    : "";
  const general = p.impuestos?.length ? `<datosRegimenGeneral>${p.impuestos.map((i) => impuestoXml(i.id, i.descripcion)).join("")}</datosRegimenGeneral>` : "";
  const inactiva = p.estadoClave === "INACTIVO" ? `<errorConstancia><error>La CUIT que ingresaste se encuentra inactiva, ingresá tu CUIT activa</error>${t("idPersona", p.cuit)}</errorConstancia>` : "";
  return `${generales}${mono}${general}${inactiva}`;
}
