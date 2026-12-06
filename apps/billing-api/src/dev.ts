/**
 * Levanta TODO en local, sin ARCA: Postgres (PGlite) + ARCA simulado por HTTP + esta API.
 *
 *   pnpm --filter @app/billing-api dev
 *
 * Todo vive en memoria: al reiniciar se pierde. Es un banco de pruebas, no un entorno persistente.
 */
import { randomUUID } from "node:crypto";
import { crearApp } from "./app";
import { autenticacionDev } from "./auth";
import { crearEntornoDev } from "./entorno-dev";

const puerto = Number(process.env["PORT"] ?? 3000);
const puertoSim = Number(process.env["SIM_PORT"] ?? 4010);

const e = await crearEntornoDev({ http: { puerto: puertoSim } });
const app = crearApp({ ctx: e.ctx, auth: autenticacionDev(), sim: e.sim, logger: { level: "info" } as never });
await app.listen({ port: puerto, host: "127.0.0.1" });

const usuario = randomUUID();
console.log(`
┌─────────────────────────────────────────────────────────────────────────────┐
│ Banco de pruebas de facturación ARCA (sin ARCA real)                        │
└─────────────────────────────────────────────────────────────────────────────┘
  API               http://127.0.0.1:${puerto}
  ARCA simulado     ${e.urlSim}   (SOAP: /wsaa y /wsfev1)

  Cabeceras de identidad (solo desarrollo):
    x-organizacion-id: ${e.org}
    x-usuario-id:      ${usuario}

  Emisor de prueba:  ${e.emisorId}   (CUIT ${e.cuit}, Responsable Inscripto, puntos de venta 1 y 2)

  Rutas:
    POST /comprobantes                      crea un borrador
    POST /comprobantes/:id/emitir           pide el CAE (cabecera Idempotency-Key obligatoria)
    GET  /comprobantes/:id                  estado actual
    GET  /comprobantes/:id/pdf              el PDF
    POST /procesar-pendientes               lo que correría el worker
    POST /dev/sim/fallas                    programa una falla de ARCA (timeout, 502, rechazo...)
    GET  /dev/sim/llamadas                  qué recibió ARCA

  Para un recorrido completo ya armado:  pnpm --filter @app/billing-api recorrido
`);

const salir = async () => {
  await app.close();
  await e.cerrar();
  process.exit(0);
};
process.on("SIGINT", salir);
process.on("SIGTERM", salir);
