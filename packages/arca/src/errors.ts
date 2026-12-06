export type CodeMsg = { code: number; msg: string };

/** Fallo de red, timeout o respuesta ilegible: no se sabe si ARCA llegó a procesar el pedido. */
export class ArcaTransportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "ArcaTransportError";
  }
}

/** SOAP Fault devuelto por WSAA o WSFEv1. */
export class ArcaSoapFault extends Error {
  constructor(
    readonly faultCode: string,
    readonly faultString: string,
  ) {
    super(`${faultCode}: ${faultString}`);
    this.name = "ArcaSoapFault";
  }

  /** WSAA: ya existe un ticket válido para este certificado y servicio. */
  get alreadyAuthenticated(): boolean {
    return /alreadyAuthenticated/i.test(this.faultCode);
  }
}

/** Errores de negocio (<Errors>) en servicios de consulta. */
export class ArcaBusinessError extends Error {
  constructor(readonly errors: CodeMsg[]) {
    super(errors.map((e) => `${e.code}: ${e.msg}`).join(" | "));
    this.name = "ArcaBusinessError";
  }
}

/**
 * Se envió un FECAESolicitar y no se puede afirmar si ARCA autorizó o no.
 * El llamador debe conciliar con FECompConsultar antes de reintentar.
 */
export class ArcaUncertainResultError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ArcaUncertainResultError";
  }
}

export class ArcaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArcaValidationError";
  }
}

/** Códigos de infraestructura de WSFEv1 que no permiten concluir si el comprobante se registró (manual 4.8). */
export const INFRA_UNCERTAIN_CODES = new Set([500, 501, 502]);
