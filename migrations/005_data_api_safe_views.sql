-- 005_data_api_safe_views.sql
-- FAXINA CALENDAR — corrige los accesos directos del Data API de Neon a columnas privadas.
--
-- Problema auditado: 002 y 003 concedían `GRANT SELECT` sobre TABLAS COMPLETAS a los
-- roles del Data API (anonymous, authenticated). La API HTTP proyecta sólo campos
-- públicos, pero una consulta SQL directa con esos roles —Neon Data API, psql, cualquier
-- herramienta conectada con un rol no propietario— leía:
--   * tasks.description, tasks.notes, tasks.protected_reason, tasks.recurrence_note;
--   * tasks.title y tasks.location de serviços marcados title_public/location_public =
--     false (el título puede contener el nombre del cliente);
--   * tasks.client_id y tasks.series_id (vínculos internos);
--   * tarefas con status 'pendente' o 'cancelado', que nunca se publican;
--   * employees.notes y employee_availability.notes.
--
-- Corrección: se retira el acceso directo a las tablas del dominio y se sustituye por
-- vistas explícitas que aplican las MISMAS reglas de publicación que el backend.
-- Es aditivo y reversible: no se modifica ninguna tabla, columna, índice ni dato.

BEGIN;

-- ------------------------------------------------------- calendario público
-- Equivalente SQL de GET /api/calendar: sólo serviços confirmados, con título y local
-- condicionados a sus banderas de publicidad.
CREATE OR REPLACE VIEW public.public_calendar AS
SELECT
  t.id,
  CASE WHEN t.title_public THEN t.title ELSE NULL::text END AS title,
  t.title_public,
  t.date,
  t.start_time,
  t.end_time,
  t.time_confirmed,
  t.service_kind,
  CASE WHEN t.location_public THEN t.location ELSE NULL::text END AS location,
  t.location_public,
  t.recurrence,
  t.recurrence_confirmed,
  t.protected_date
FROM public.tasks t
WHERE t.status = 'confirmado';

COMMENT ON VIEW public.public_calendar IS
  'Agenda pública (mismas reglas que GET /api/calendar): sin description, notes, protected_reason, recurrence_note, client_id ni series_id; title y location sólo cuando son públicos; únicamente status=confirmado.';

-- ------------------------------------------------------- funcionários públicos
CREATE OR REPLACE VIEW public.public_employees AS
SELECT e.id, e.name, e.color, e.active
FROM public.employees e;

COMMENT ON VIEW public.public_employees IS
  'Equivalente SQL de GET /api/employees: sólo id, name, color y active. employees.notes es privado.';

-- ------------------------------------------------------- jornada semanal pública
CREATE OR REPLACE VIEW public.public_employee_availability AS
SELECT ea.id, ea.employee_id, ea.weekday, ea.start_time, ea.end_time,
       ea.valid_from, ea.valid_until, ea.active
FROM public.employee_availability ea;

COMMENT ON VIEW public.public_employee_availability IS
  'Jornada semanal conocida, sin employee_availability.notes (privado). Sin filas = disponibilidad desconocida: un espacio vacío NO es libre.';

-- ------------------------------------------------------- responsáveis publicados
CREATE OR REPLACE VIEW public.public_task_assignments AS
SELECT a.task_id, a.employee_id
FROM public.assignments a
JOIN public.tasks t ON t.id = a.task_id
WHERE t.status = 'confirmado';

COMMENT ON VIEW public.public_task_assignments IS
  'Responsables únicamente de los serviços publicados (status=confirmado).';

-- ------------------------------------- retirada del acceso directo a las tablas
-- La aplicación sigue operando con el rol propietario (neondb_owner), que no depende de
-- estos GRANT; sólo se cierra el camino de los roles del Data API.
REVOKE ALL ON public.tasks, public.employees, public.assignments, public.employee_availability
  FROM PUBLIC, anonymous, authenticated;

-- Las políticas de lectura sobre las tablas base ya no son alcanzables sin GRANT y se
-- retiran: si alguien volviera a conceder permisos por error, la RLS seguiría sin
-- exponer filas (defensa en profundidad).
DROP POLICY IF EXISTS public_read ON public.tasks;
DROP POLICY IF EXISTS public_read ON public.employees;
DROP POLICY IF EXISTS public_read ON public.assignments;
DROP POLICY IF EXISTS public_read ON public.employee_availability;

-- El único acceso de los roles del Data API son las vistas anteriores.
GRANT SELECT
  ON public.public_calendar, public.public_employees,
     public.public_employee_availability, public.public_task_assignments
  TO anonymous, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.public_calendar, public.public_employees,
     public.public_employee_availability, public.public_task_assignments
  FROM PUBLIC, anonymous, authenticated;

COMMIT;
