-- 0001: rol de la aplicación, aislamiento por institución (RLS) y reglas que la base garantiza sola.
-- Cada sentencia va separada por "statement-breakpoint" porque el migrador de Drizzle ejecuta de a una.

-- ---------------------------------------------------------------------------------------------
-- Rol de la aplicación: sin BYPASSRLS. Quien opera el despliegue le da LOGIN o lo agrega a su rol de conexión.
-- La app ejecuta `set local role app_facturacion` en cada transacción. Eso importa sobre todo en un Postgres
-- administrado (p. ej. Neon), donde el rol de conexión suele tener BYPASSRLS: con SET ROLE deja de saltear RLS.
-- Si el rol de conexión no puede crear roles, se avisa y se sigue: RLS con FORCE rige igual para el dueño de
-- las tablas (solo un superusuario o un rol con BYPASSRLS lo saltea), y la app puede desactivar el SET ROLE.
-- ---------------------------------------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_facturacion') THEN
    BEGIN
      -- Desde PG16, quien crea un rol no puede hacer SET ROLE a él salvo que se lo otorgue: createrole_self_grant
      -- lo hace en el mismo CREATE ROLE. Antes de PG16 el parámetro no existe (se ignora el error).
      BEGIN
        EXECUTE 'SET LOCAL createrole_self_grant = ''set''';
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
      CREATE ROLE app_facturacion NOLOGIN;
      -- Antes de PG16 el creador no queda como miembro: se le da membresía simple (alcanza para SET ROLE).
      BEGIN
        IF NOT pg_has_role(current_user, 'app_facturacion', 'MEMBER') THEN
          EXECUTE format('GRANT app_facturacion TO %I', current_user);
        END IF;
      EXCEPTION WHEN OTHERS THEN
        NULL; -- el aviso de más abajo lo cuenta
      END;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'Sin permiso para crear el rol app_facturacion: se omite. RLS con FORCE rige igual.';
    END;
  END IF;
  -- Aviso si el rol existe pero el rol de conexión no puede usarlo (p. ej. lo creó otro rol): la app tendrá
  -- que correr sin SET ROLE, o hay que darle la membresía con GRANT app_facturacion TO <rol> WITH SET TRUE.
  BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_facturacion')
       AND NOT pg_has_role(current_user, 'app_facturacion', 'SET') THEN
      RAISE NOTICE 'El rol % no puede hacer SET ROLE app_facturacion: darle la membresía con SET o correr la app sin SET ROLE.', current_user;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL; -- antes de PG16 no existe el privilegio SET
  END;
END $$;--> statement-breakpoint

-- Permisos del rol (solo si existe).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_facturacion') THEN
    RETURN;
  END IF;
  GRANT USAGE ON SCHEMA facturacion TO app_facturacion;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA facturacion TO app_facturacion;
  GRANT USAGE ON ALL SEQUENCES IN SCHEMA facturacion TO app_facturacion;
  ALTER DEFAULT PRIVILEGES IN SCHEMA facturacion GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_facturacion;
  -- Defensa en profundidad: lo que es de solo agregado no se actualiza ni se borra ni con permisos de aplicación.
  REVOKE UPDATE, DELETE ON facturacion.autorizaciones, facturacion.eventos_comprobante FROM app_facturacion;
  REVOKE DELETE ON facturacion.intentos_fiscales, facturacion.solicitudes_emision FROM app_facturacion;
END $$;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Aislamiento por institución. La app ejecuta, dentro de cada transacción:
--   select set_config('app.organizacion_id', '<uuid>', true)
-- Sin ese valor, ninguna fila es visible ni escribible (falla cerrado).
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION facturacion.org_actual() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.organizacion_id', true), '')::uuid
$$;--> statement-breakpoint

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'emisores', 'credenciales_arca', 'tickets_acceso', 'puntos_venta', 'secuencias_fiscales',
    'comprobantes', 'comprobante_lineas', 'comprobante_iva', 'comprobante_tributos', 'comprobante_asociados',
    'solicitudes_emision', 'intentos_fiscales', 'autorizaciones', 'documentos_comprobante', 'eventos_comprobante'
  ] LOOP
    EXECUTE format('ALTER TABLE facturacion.%I ENABLE ROW LEVEL SECURITY', t);
    -- FORCE: también rige para el dueño de la tabla (solo un superusuario la saltea).
    EXECUTE format('ALTER TABLE facturacion.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY aislamiento ON facturacion.%I USING (organizacion_id = facturacion.org_actual()) WITH CHECK (organizacion_id = facturacion.org_actual())',
      t
    );
  END LOOP;
END $$;--> statement-breakpoint

-- Un comprobante corregido apunta al original (clave compuesta, para no cruzar instituciones).
ALTER TABLE facturacion.comprobantes
  ADD CONSTRAINT comprobantes_origen_fk
  FOREIGN KEY (organizacion_id, origen_id) REFERENCES facturacion.comprobantes (organizacion_id, id);--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Comprobante: transiciones válidas e inmutabilidad
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION facturacion.guardas_comprobante() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cambio_total boolean;
  cambio_contenido boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.estado <> 'BORRADOR' THEN
      RAISE EXCEPTION 'Solo se pueden borrar comprobantes en BORRADOR (estado actual: %)', OLD.estado
        USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  cambio_total := (to_jsonb(NEW) - 'actualizado_en') IS DISTINCT FROM (to_jsonb(OLD) - 'actualizado_en');
  cambio_contenido := (to_jsonb(NEW) - 'actualizado_en' - 'estado') IS DISTINCT FROM (to_jsonb(OLD) - 'actualizado_en' - 'estado');

  IF OLD.estado = 'AUTORIZADO' THEN
    IF cambio_total THEN
      RAISE EXCEPTION 'Un comprobante AUTORIZADO no se modifica: corresponde emitir un comprobante de ajuste'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.estado <> 'BORRADOR' AND cambio_contenido THEN
    RAISE EXCEPTION 'El contenido de un comprobante % no se puede modificar: se corrige con una nueva versión', OLD.estado
      USING ERRCODE = '23514';
  END IF;

  IF NEW.estado <> OLD.estado AND NOT (
    OLD.estado::text || '>' || NEW.estado::text = ANY (ARRAY[
      'BORRADOR>PENDIENTE',
      'PENDIENTE>ENVIANDO',
      'PENDIENTE>REVISION_REQUERIDA',
      'ENVIANDO>AUTORIZADO',
      'ENVIANDO>RECHAZADO',
      'ENVIANDO>RESULTADO_INCIERTO',
      'ENVIANDO>PENDIENTE',
      'ENVIANDO>REVISION_REQUERIDA',
      'RESULTADO_INCIERTO>AUTORIZADO',
      'RESULTADO_INCIERTO>PENDIENTE',
      'RESULTADO_INCIERTO>REVISION_REQUERIDA',
      'REVISION_REQUERIDA>PENDIENTE',
      'REVISION_REQUERIDA>AUTORIZADO',
      'REVISION_REQUERIDA>RECHAZADO'
    ])
  ) THEN
    RAISE EXCEPTION 'Transición de estado no permitida: % -> %', OLD.estado, NEW.estado
      USING ERRCODE = '23514';
  END IF;

  NEW.actualizado_en := now();
  RETURN NEW;
END $$;--> statement-breakpoint

CREATE TRIGGER comprobantes_guardas
  BEFORE INSERT OR UPDATE OR DELETE ON facturacion.comprobantes
  FOR EACH ROW EXECUTE FUNCTION facturacion.guardas_comprobante();--> statement-breakpoint

-- Nunca AUTORIZADO sin su autorización: se verifica al cerrar la transacción.
CREATE FUNCTION facturacion.exige_autorizacion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.estado = 'AUTORIZADO'
     AND NOT EXISTS (SELECT 1 FROM facturacion.autorizaciones a WHERE a.comprobante_id = NEW.id) THEN
    RAISE EXCEPTION 'El comprobante % figura AUTORIZADO pero no tiene registro de autorización', NEW.id
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint

CREATE CONSTRAINT TRIGGER comprobantes_exige_autorizacion
  AFTER INSERT OR UPDATE ON facturacion.comprobantes
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION facturacion.exige_autorizacion();--> statement-breakpoint

-- Detalle del comprobante: solo se toca mientras es BORRADOR.
CREATE FUNCTION facturacion.hijos_solo_borrador() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_id uuid;
  v_estado text;
BEGIN
  IF TG_OP = 'DELETE' THEN v_id := OLD.comprobante_id; ELSE v_id := NEW.comprobante_id; END IF;
  SELECT estado::text INTO v_estado FROM facturacion.comprobantes WHERE id = v_id;
  IF v_estado IS NOT NULL AND v_estado <> 'BORRADOR' THEN
    RAISE EXCEPTION 'El detalle de un comprobante % no se puede modificar', v_estado USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint

CREATE TRIGGER lineas_solo_borrador BEFORE INSERT OR UPDATE OR DELETE ON facturacion.comprobante_lineas
  FOR EACH ROW EXECUTE FUNCTION facturacion.hijos_solo_borrador();--> statement-breakpoint
CREATE TRIGGER iva_solo_borrador BEFORE INSERT OR UPDATE OR DELETE ON facturacion.comprobante_iva
  FOR EACH ROW EXECUTE FUNCTION facturacion.hijos_solo_borrador();--> statement-breakpoint
CREATE TRIGGER tributos_solo_borrador BEFORE INSERT OR UPDATE OR DELETE ON facturacion.comprobante_tributos
  FOR EACH ROW EXECUTE FUNCTION facturacion.hijos_solo_borrador();--> statement-breakpoint
CREATE TRIGGER asociados_solo_borrador BEFORE INSERT OR UPDATE OR DELETE ON facturacion.comprobante_asociados
  FOR EACH ROW EXECUTE FUNCTION facturacion.hijos_solo_borrador();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Intentos fiscales: lo enviado no cambia; el estado solo avanza
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION facturacion.guardas_intento() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutables text[] := ARRAY['estado', 'respuesta', 'errores', 'observaciones', 'finalizado_en', 'correlacion'];
BEGIN
  IF (to_jsonb(NEW) - mutables) IS DISTINCT FROM (to_jsonb(OLD) - mutables) THEN
    RAISE EXCEPTION 'Lo enviado a ARCA en un intento no se modifica' USING ERRCODE = '23514';
  END IF;
  IF NEW.estado <> OLD.estado AND NOT (
    OLD.estado::text || '>' || NEW.estado::text = ANY (ARRAY[
      'ENVIANDO>AUTORIZADO', 'ENVIANDO>RECHAZADO', 'ENVIANDO>INCIERTO',
      'INCIERTO>AUTORIZADO', 'INCIERTO>RECHAZADO', 'INCIERTO>DESCARTADO'
    ])
  ) THEN
    RAISE EXCEPTION 'Transición de intento no permitida: % -> %', OLD.estado, NEW.estado USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint

CREATE TRIGGER intentos_guardas BEFORE UPDATE ON facturacion.intentos_fiscales
  FOR EACH ROW EXECUTE FUNCTION facturacion.guardas_intento();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Autorizaciones y bitácora: solo se agregan. La autorización debe coincidir con su comprobante e intento.
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION facturacion.solo_agregar() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% es de solo agregado: no admite % ', TG_TABLE_NAME, TG_OP USING ERRCODE = '23514';
END $$;--> statement-breakpoint

CREATE TRIGGER autorizaciones_solo_agregar BEFORE UPDATE OR DELETE ON facturacion.autorizaciones
  FOR EACH ROW EXECUTE FUNCTION facturacion.solo_agregar();--> statement-breakpoint
CREATE TRIGGER eventos_solo_agregar BEFORE UPDATE OR DELETE ON facturacion.eventos_comprobante
  FOR EACH ROW EXECUTE FUNCTION facturacion.solo_agregar();--> statement-breakpoint

CREATE FUNCTION facturacion.valida_autorizacion() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c record;
  i record;
BEGIN
  SELECT emisor_id, punto_venta, tipo_comprobante INTO c FROM facturacion.comprobantes WHERE id = NEW.comprobante_id;
  IF c IS NULL OR c.emisor_id <> NEW.emisor_id OR c.punto_venta <> NEW.punto_venta OR c.tipo_comprobante <> NEW.tipo_comprobante THEN
    RAISE EXCEPTION 'La autorización no coincide con el emisor, punto de venta o tipo del comprobante' USING ERRCODE = '23514';
  END IF;
  SELECT comprobante_id, numero_candidato INTO i FROM facturacion.intentos_fiscales WHERE id = NEW.intento_id;
  IF i IS NULL OR i.comprobante_id <> NEW.comprobante_id OR i.numero_candidato <> NEW.numero THEN
    RAISE EXCEPTION 'La autorización no coincide con el comprobante o el número del intento' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint

CREATE TRIGGER autorizaciones_validar BEFORE INSERT ON facturacion.autorizaciones
  FOR EACH ROW EXECUTE FUNCTION facturacion.valida_autorizacion();--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Secuencias: el último número confirmado nunca retrocede
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION facturacion.secuencia_monotona() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ultimo_numero_autorizado < OLD.ultimo_numero_autorizado THEN
    RAISE EXCEPTION 'El último número autorizado de una secuencia no puede retroceder (% -> %)',
      OLD.ultimo_numero_autorizado, NEW.ultimo_numero_autorizado USING ERRCODE = '23514';
  END IF;
  NEW.actualizado_en := now();
  RETURN NEW;
END $$;--> statement-breakpoint

CREATE TRIGGER secuencias_monotona BEFORE UPDATE ON facturacion.secuencias_fiscales
  FOR EACH ROW EXECUTE FUNCTION facturacion.secuencia_monotona();
