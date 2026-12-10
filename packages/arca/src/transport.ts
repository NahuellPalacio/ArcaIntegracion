import { ArcaTransportError } from "./errors";

export type Environment = "homologacion" | "produccion";

export interface TransportRequest {
  url: string;
  body: string;
  soapAction: string;
  timeoutMs: number;
}
export interface TransportResponse {
  status: number;
  text: string;
}
export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

export const URLS = {
  wsaa: {
    homologacion: "https://wsaahomo.afip.gov.ar/ws/services/LoginCms",
    produccion: "https://wsaa.afip.gov.ar/ws/services/LoginCms",
  },
  wsfev1: {
    homologacion: "https://wswhomo.afip.gov.ar/wsfev1/service.asmx",
    produccion: "https://servicios1.afip.gov.ar/wsfev1/service.asmx",
  },
  /** Consulta a Padrón Alcance 13 (manual v1.4, 2026-08). */
  padronA13: {
    homologacion: "https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA13",
    produccion: "https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA13",
  },
  /**
   * Constancia de inscripción (ex Alcance 5). El manual V.4.1 (2026-03) publica el WSDL en aws[homo].arca.gob.ar; acá se usa
   * el mismo host sr-padron que el A13 (afip.gov.ar), que el manual del A13 v1.4 sigue documentando.
   */
  constanciaInscripcion: {
    homologacion: "https://awshomo.afip.gov.ar/sr-padron/webservices/personaServiceA5",
    produccion: "https://aws.afip.gov.ar/sr-padron/webservices/personaServiceA5",
  },
} as const;

/** Transporte por defecto: fetch nativo con timeout. Los fallos de red se convierten en ArcaTransportError. */
export const fetchTransport: Transport = async ({ url, body, soapAction, timeoutMs }) => {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: soapAction,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    throw new ArcaTransportError(`Fallo de red o timeout llamando a ${url}`, err);
  }
};
