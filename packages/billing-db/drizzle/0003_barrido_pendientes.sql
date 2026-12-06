-- 0003: lo que necesita un worker para encontrar trabajo atrasado de TODAS las instituciones sin romper el aislamiento.
--
-- El aislamiento es RLS con FORCE: sin `app.organizacion_id` la aplicación no ve ninguna fila, ni siquiera siendo dueña de las
-- tablas. Un worker que reprocesa pendientes tiene que saber QUÉ instituciones tienen trabajo, y no puede preguntarlo
-- institución por institución. En vez de darle BYPASSRLS a la aplicación (que dejaría sin efecto el aislamiento ante un error de
-- código), se abre UN solo agujero, mínimo y auditable:
--   · un rol sin login y sin BYPASSRLS (`facturacion_barrido`) que solo puede LEER cinco columnas de `comprobantes`, con una
--     política de lectura propia;
--   · una función SECURITY DEFINER a su nombre que devuelve únicamente ids y el estado;
--   · la aplicación puede EJECUTAR la función y nada más: no es miembro del rol, así que no puede usarlo para otra cosa.
-- Cada sentencia va separada por "statement-breakpoint" porque el migrador de Drizzle ejecuta de a una.
--
-- Requisitos del rol que corre la migración: poder crear roles y ser miembro de `facturacion_barrido` (un superusuario cumple;
-- con CREATEROLE alcanza si es quien creó el rol).

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'facturacion_barrido') THEN
    CREATE ROLE facturacion_barrido NOLOGIN NOBYPASSRLS;
  END IF;
END $$;--> statement-breakpoint

GRANT facturacion_barrido TO CURRENT_USER;--> statement-breakpoint
GRANT USAGE ON SCHEMA facturacion TO facturacion_barrido;--> statement-breakpoint
-- Solo lo imprescindible para listar: sin importes, sin documentos del receptor, sin el contenido congelado.
GRANT SELECT (organizacion_id, id, estado, creado_en, actualizado_en) ON facturacion.comprobantes TO facturacion_barrido;--> statement-breakpoint
CREATE POLICY barrido_lee ON facturacion.comprobantes FOR SELECT TO facturacion_barrido USING (true);--> statement-breakpoint

-- Los estados que `procesarPendientes` retoma. REVISION_REQUERIDA no está: es decisión de una persona.
-- `p_antiguedad_segundos`: no toca lo que cambió hace muy poco (puede estar en vuelo en otro proceso).
-- search_path fijo: una función SECURITY DEFINER no puede resolver nombres por un search_path que controle quien la llama.
CREATE FUNCTION facturacion.comprobantes_para_reprocesar(p_limite integer DEFAULT 100, p_antiguedad_segundos integer DEFAULT 30)
RETURNS TABLE (organizacion_id uuid, comprobante_id uuid, estado text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.organizacion_id, c.id, c.estado::text
  FROM facturacion.comprobantes c
  WHERE c.estado IN ('PENDIENTE', 'ENVIANDO', 'RESULTADO_INCIERTO')
    AND c.actualizado_en < now() - make_interval(secs => greatest(p_antiguedad_segundos, 0))
  ORDER BY c.creado_en
  LIMIT least(greatest(p_limite, 1), 1000)
$$;--> statement-breakpoint

-- Para pasarle la función al rol hace falta que pueda crear en el esquema; se le da y se le quita enseguida.
GRANT CREATE ON SCHEMA facturacion TO facturacion_barrido;--> statement-breakpoint
ALTER FUNCTION facturacion.comprobantes_para_reprocesar(integer, integer) OWNER TO facturacion_barrido;--> statement-breakpoint
REVOKE CREATE ON SCHEMA facturacion FROM facturacion_barrido;--> statement-breakpoint

REVOKE ALL ON FUNCTION facturacion.comprobantes_para_reprocesar(integer, integer) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION facturacion.comprobantes_para_reprocesar(integer, integer) TO app_facturacion;
