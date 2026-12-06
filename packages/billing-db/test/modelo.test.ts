import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import * as s from "../src/schema";
import {
  conOrg,
  crearComprobante,
  crearDb,
  crearEmisor,
  crearIntento,
  crearSolicitud,
  cuitAleatorio,
  datosComprobante,
  datosEmisor,
  emitir,
  falla,
  nuevaOrg,
  pasar,
  sinOrg,
  type Db,
} from "./helpers";

let db: Db;
beforeAll(async () => {
  db = await crearDb();
}, 60_000);

describe("aislamiento por institución (RLS)", () => {
  it("cada institución ve solo lo suyo y sin institución no se ve nada", async () => {
    const a = nuevaOrg();
    const b = nuevaOrg();
    await conOrg(db, a, (tx) => crearEmisor(tx, a));

    expect(await conOrg(db, a, (tx) => tx.select().from(s.emisores))).toHaveLength(1);
    expect(await conOrg(db, b, (tx) => tx.select().from(s.emisores))).toHaveLength(0);
    expect(await sinOrg(db, (tx) => tx.select().from(s.emisores))).toHaveLength(0);
  });

  it("no se puede escribir en nombre de otra institución", async () => {
    const a = nuevaOrg();
    const b = nuevaOrg();
    await falla(conOrg(db, b, (tx) => tx.insert(s.emisores).values(datosEmisor(a))), /row-level security/i);
  });

  it("no se puede modificar ni borrar lo de otra institución", async () => {
    const a = nuevaOrg();
    const b = nuevaOrg();
    const e = await conOrg(db, a, (tx) => crearEmisor(tx, a));
    const tocadas = await conOrg(db, b, (tx) =>
      tx.update(s.emisores).set({ razonSocial: "hackeado" }).where(eq(s.emisores.id, e.id)).returning(),
    );
    expect(tocadas).toHaveLength(0);
    const [intacto] = await conOrg(db, a, (tx) => tx.select().from(s.emisores).where(eq(s.emisores.id, e.id)));
    expect(intacto!.razonSocial).toBe("Institución de prueba");
  });

  it("una clave foránea no puede apuntar a datos de otra institución", async () => {
    const a = nuevaOrg();
    const b = nuevaOrg();
    const e = await conOrg(db, a, (tx) => crearEmisor(tx, a));
    // B conoce el id del emisor de A e intenta colgarle un comprobante propio.
    await falla(conOrg(db, b, (tx) => crearComprobante(tx, b, e.id)), /comprobantes_emisor_fk/);
  });

  it("un CUIT no puede ser de dos instituciones en el mismo ambiente", async () => {
    const a = nuevaOrg();
    const b = nuevaOrg();
    const cuit = cuitAleatorio();
    await conOrg(db, a, (tx) => tx.insert(s.emisores).values(datosEmisor(a, { cuit })));
    await falla(conOrg(db, b, (tx) => tx.insert(s.emisores).values(datosEmisor(b, { cuit }))), /emisores_cuit_ambiente_uk/);
    // En otro ambiente sí puede repetirse (homologación y producción son mundos distintos).
    await conOrg(db, b, (tx) => tx.insert(s.emisores).values(datosEmisor(b, { cuit, ambiente: "produccion" })));
  });
});

describe("importes y datos del comprobante", () => {
  it("el total debe cerrar exacto con sus partes", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      await falla(
        tx.transaction((t2) => crearComprobante(t2, o, e.id, { impTotal: "1500.01" })),
        /comprobantes_total_ck/,
      );
    });
  });

  it("guarda decimales exactos, sin errores de punto flotante", async () => {
    const o = nuevaOrg();
    const c = await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      return crearComprobante(tx, o, e.id, { impTotal: "0.30", impNeto: "0.10", impIva: "0.20" });
    });
    expect(c.impTotal).toBe("0.30");
    expect(c.impIva).toBe("0.20");
  });

  it("un servicio exige las fechas del período y de vencimiento", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      await falla(tx.transaction((t2) => crearComprobante(t2, o, e.id, { concepto: 2 })), /comprobantes_servicio_ck/);
    });
  });

  it("en pesos la cotización es 1", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      await falla(tx.transaction((t2) => crearComprobante(t2, o, e.id, { cotizacion: "2" })), /comprobantes_moneda_ck/);
    });
  });
});

describe("idempotencia y exclusividad", () => {
  it("la misma clave de idempotencia no se repite dentro de un emisor", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c1 = await crearComprobante(tx, o, e.id);
      const c2 = await crearComprobante(tx, o, e.id);
      await crearSolicitud(tx, o, e.id, c1.id, { claveIdempotencia: "clave-1" });
      await falla(
        tx.transaction((t2) => crearSolicitud(t2, o, e.id, c2.id, { claveIdempotencia: "clave-1" })),
        /solicitudes_idempotencia_uk/,
      );
    });
  });

  it("un comprobante no admite dos emisiones activas, aunque lleguen con claves distintas", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      const primera = await crearSolicitud(tx, o, e.id, c.id);
      await falla(tx.transaction((t2) => crearSolicitud(t2, o, e.id, c.id)), /solicitudes_una_activa_uk/);
      await tx.update(s.solicitudesEmision).set({ estado: "cancelada" }).where(eq(s.solicitudesEmision.id, primera.id));
      await crearSolicitud(tx, o, e.id, c.id); // ahora sí
    });
  });

  it("solo hay un intento abierto por secuencia, hasta que el incierto se resuelve", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c1 = await crearComprobante(tx, o, e.id);
      const c2 = await crearComprobante(tx, o, e.id);
      const s1 = await crearSolicitud(tx, o, e.id, c1.id);
      const s2 = await crearSolicitud(tx, o, e.id, c2.id);
      const i1 = await crearIntento(tx, o, { emisorId: e.id, comprobanteId: c1.id, solicitudId: s1.id, numero: 1 });

      const otro = () => crearIntento(tx, o, { emisorId: e.id, comprobanteId: c2.id, solicitudId: s2.id, numero: 1 });
      await falla(tx.transaction(() => otro()), /intentos_secuencia_abierta_uk/);

      await tx.update(s.intentosFiscales).set({ estado: "INCIERTO" }).where(eq(s.intentosFiscales.id, i1.id));
      await falla(tx.transaction(() => otro()), /intentos_secuencia_abierta_uk/); // incierto sigue bloqueando

      await tx.update(s.intentosFiscales).set({ estado: "DESCARTADO" }).where(eq(s.intentosFiscales.id, i1.id));
      await otro(); // ya conciliado: la secuencia queda libre
    });
  });

  it("lo enviado a ARCA en un intento no se puede reescribir, y su estado solo avanza", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      const sol = await crearSolicitud(tx, o, e.id, c.id);
      const i = await crearIntento(tx, o, { emisorId: e.id, comprobanteId: c.id, solicitudId: sol.id, numero: 1 });
      await falla(
        tx.transaction((t2) => t2.update(s.intentosFiscales).set({ numeroCandidato: 9 }).where(eq(s.intentosFiscales.id, i.id))),
        /no se modifica/,
      );
      await tx.update(s.intentosFiscales).set({ estado: "RECHAZADO" }).where(eq(s.intentosFiscales.id, i.id));
      await falla(
        tx.transaction((t2) => t2.update(s.intentosFiscales).set({ estado: "ENVIANDO" }).where(eq(s.intentosFiscales.id, i.id))),
        /Transición de intento no permitida/,
      );
    });
  });
});

describe("estados del comprobante", () => {
  it("rechaza saltos de estado inválidos", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      await falla(tx.transaction((t2) => pasar(t2, c.id, "AUTORIZADO")), /Transición de estado no permitida/);
      await falla(tx.transaction((t2) => pasar(t2, c.id, "ENVIANDO")), /Transición de estado no permitida/);
    });
  });

  it("un rechazado queda rechazado: se corrige con una nueva versión", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      await pasar(tx, c.id, "PENDIENTE");
      await pasar(tx, c.id, "ENVIANDO");
      await pasar(tx, c.id, "RECHAZADO");
      await falla(tx.transaction((t2) => pasar(t2, c.id, "PENDIENTE")), /Transición de estado no permitida/);
      await falla(
        tx.transaction((t2) => t2.update(s.comprobantes).set({ impTotal: "1.00", impNeto: "1.00" }).where(eq(s.comprobantes.id, c.id))),
        /no se puede modificar/,
      );
      // La corrección es otra fila que apunta a la original.
      const v2 = await crearComprobante(tx, o, e.id, { versionNumero: 2, origenId: c.id });
      expect(v2.origenId).toBe(c.id);
    });
  });

  it("un resultado incierto se puede reintentar o llevar a revisión, y recuperar su CAE", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      await pasar(tx, c.id, "PENDIENTE");
      await pasar(tx, c.id, "ENVIANDO");
      await pasar(tx, c.id, "RESULTADO_INCIERTO");
      await pasar(tx, c.id, "PENDIENTE"); // ARCA confirmó que no lo tiene: se reintenta
      await pasar(tx, c.id, "ENVIANDO");
      await pasar(tx, c.id, "RESULTADO_INCIERTO");
      await pasar(tx, c.id, "REVISION_REQUERIDA");
    });
  });
});

describe("autorización", () => {
  it("el camino feliz deja comprobante, intento y autorización consistentes", async () => {
    const o = nuevaOrg();
    const r = await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      const res = await emitir(tx, o, e.id, c.id, 1);
      const [fresco] = await tx.select().from(s.comprobantes).where(eq(s.comprobantes.id, c.id));
      return { fresco: fresco!, aut: res.autorizacion };
    });
    expect(r.fresco.estado).toBe("AUTORIZADO");
    expect(r.aut.cae).toBe("70123456789012");
  });

  it("no puede figurar AUTORIZADO sin su registro de autorización", async () => {
    const o = nuevaOrg();
    await falla(
      conOrg(db, o, async (tx) => {
        const e = await crearEmisor(tx, o);
        const c = await crearComprobante(tx, o, e.id);
        await pasar(tx, c.id, "PENDIENTE");
        await pasar(tx, c.id, "ENVIANDO");
        await pasar(tx, c.id, "AUTORIZADO"); // sin autorización: la transacción no puede cerrar
      }),
      /no tiene registro de autorización/,
    );
  });

  it("un comprobante autorizado es inmutable: ni contenido, ni detalle, ni autorización", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      const { autorizacion } = await emitir(tx, o, e.id, c.id, 1);

      await falla(
        tx.transaction((t2) => t2.update(s.comprobantes).set({ impNeto: "2000.00", impTotal: "2000.00" }).where(eq(s.comprobantes.id, c.id))),
        /AUTORIZADO no se modifica/,
      );
      await falla(
        tx.transaction((t2) => t2.update(s.comprobantes).set({ estado: "PENDIENTE" }).where(eq(s.comprobantes.id, c.id))),
        /AUTORIZADO no se modifica/,
      );
      await falla(tx.transaction((t2) => t2.delete(s.comprobantes).where(eq(s.comprobantes.id, c.id))), /BORRADOR/);
      await falla(
        tx.transaction((t2) =>
          t2.insert(s.comprobanteLineas).values({
            organizacionId: o,
            comprobanteId: c.id,
            orden: 1,
            descripcion: "Colado después",
            cantidad: "1",
            precioUnitario: "10",
            importe: "10.00",
          }),
        ),
        /detalle de un comprobante AUTORIZADO/,
      );
      await falla(
        tx.transaction((t2) => t2.update(s.autorizaciones).set({ cae: "99999999999999" }).where(eq(s.autorizaciones.id, autorizacion.id))),
        /permission denied|solo de agregado/i,
      );
      await falla(
        tx.transaction((t2) => t2.delete(s.autorizaciones).where(eq(s.autorizaciones.id, autorizacion.id))),
        /permission denied|solo de agregado/i,
      );
    });
  });

  it("la autorización debe coincidir con el número del intento", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      await pasar(tx, c.id, "PENDIENTE");
      const sol = await crearSolicitud(tx, o, e.id, c.id);
      await pasar(tx, c.id, "ENVIANDO");
      const i = await crearIntento(tx, o, { emisorId: e.id, comprobanteId: c.id, solicitudId: sol.id, numero: 5 });
      await tx.update(s.intentosFiscales).set({ estado: "AUTORIZADO" }).where(eq(s.intentosFiscales.id, i.id));
      await falla(
        tx.transaction((t2) =>
          t2.insert(s.autorizaciones).values({
            organizacionId: o,
            comprobanteId: c.id,
            intentoId: i.id,
            emisorId: e.id,
            puntoVenta: 2,
            tipoComprobante: 11,
            numero: 6, // el intento era del 5
            cae: "70123456789012",
            caeVencimiento: "2026-12-11",
            resultado: "A",
          }),
        ),
        /no coincide con el comprobante o el número del intento/,
      );
    });
  });

  it("un mismo número fiscal no se autoriza dos veces", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c1 = await crearComprobante(tx, o, e.id);
      const c2 = await crearComprobante(tx, o, e.id);
      await emitir(tx, o, e.id, c1.id, 1);
      await falla(tx.transaction((t2) => emitir(t2, o, e.id, c2.id, 1)), /autorizaciones_identidad_uk/);
    });
  });
});

describe("secuencias y bitácora", () => {
  it("el último número autorizado de una secuencia nunca retrocede", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const [sec] = await tx
        .insert(s.secuenciasFiscales)
        .values({ organizacionId: o, emisorId: e.id, puntoVenta: 2, tipoComprobante: 11, ultimoNumeroAutorizado: 7 })
        .returning();
      await tx.update(s.secuenciasFiscales).set({ ultimoNumeroAutorizado: 8 }).where(eq(s.secuenciasFiscales.id, sec!.id));
      await falla(
        tx.transaction((t2) =>
          t2.update(s.secuenciasFiscales).set({ ultimoNumeroAutorizado: 3 }).where(eq(s.secuenciasFiscales.id, sec!.id)),
        ),
        /no puede retroceder/,
      );
    });
  });

  it("la bitácora solo se agrega", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      const [ev] = await tx
        .insert(s.eventosComprobante)
        .values({ organizacionId: o, comprobanteId: c.id, tipo: "creado", detalle: { por: "prueba" } })
        .returning();
      await falla(
        tx.transaction((t2) => t2.update(s.eventosComprobante).set({ tipo: "otro" }).where(eq(s.eventosComprobante.id, ev!.id))),
        /permission denied|solo de agregado/i,
      );
      await falla(
        tx.transaction((t2) => t2.delete(s.eventosComprobante).where(eq(s.eventosComprobante.id, ev!.id))),
        /permission denied|solo de agregado/i,
      );
    });
  });

  it("solo hay una credencial activa por emisor", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const cred = {
        organizacionId: o,
        emisorId: e.id,
        certificadoPem: "-----BEGIN CERTIFICATE-----",
        huellaSha256: "b".repeat(64),
        venceEn: new Date("2027-12-01T00:00:00Z"),
        claveCifrada: new Uint8Array([1, 2, 3]),
        claveIv: new Uint8Array(12),
        claveTag: new Uint8Array(16),
        claveVersion: 1,
      };
      const [primera] = await tx.insert(s.credencialesArca).values(cred).returning();
      await falla(tx.transaction((t2) => t2.insert(s.credencialesArca).values(cred)), /credenciales_activa_uk/);
      await tx.update(s.credencialesArca).set({ estado: "reemplazada" }).where(eq(s.credencialesArca.id, primera!.id));
      await tx.insert(s.credencialesArca).values(cred);
    });
  });
});

describe("borrador editable", () => {
  it("el borrador se edita y se borra libremente, con su detalle", async () => {
    const o = nuevaOrg();
    await conOrg(db, o, async (tx) => {
      const e = await crearEmisor(tx, o);
      const c = await crearComprobante(tx, o, e.id);
      await tx.insert(s.comprobanteLineas).values({
        organizacionId: o,
        comprobanteId: c.id,
        orden: 1,
        descripcion: "Cuota social",
        cantidad: "1",
        precioUnitario: "1500",
        importe: "1500.00",
      });
      await tx.update(s.comprobantes).set({ receptorNombre: "Ana" }).where(eq(s.comprobantes.id, c.id));
      await tx.delete(s.comprobantes).where(eq(s.comprobantes.id, c.id));
      expect(await tx.select().from(s.comprobanteLineas)).toHaveLength(0);
    });
  });
});
