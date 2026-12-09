-- 004_seed_real_data_guards.sql
-- La importación de los datos reales informados por el propietario se ejecutó dos
-- veces (el proxy de verificación reintenta la petición y la segunda ejecución
-- corrió en paralelo con la primera). Las fechas 17, 18 y 19/12/2026 quedaron
-- duplicadas.
--
-- Esta migración:
--   1. registra en la trilha de auditoría cada duplicado que se va a retirar;
--   2. retira SOLO el duplicado exacto (misma data + mismo título, sin horario y
--      sin funcionarios asignados), conservando siempre el registro de menor id;
--   3. crea un índice único parcial para que la importación sea idempotente a
--      nivel de banco (a prueba de ejecuciones simultáneas).
--
-- No se pierde información del cliente: el registro conservado mantiene data,
-- título, clientes vinculados, protección de fecha y observaciones.

BEGIN;

-- 1) auditoría previa de lo que se retira
INSERT INTO public.audit_log (actor, action, entity, entity_id, detail)
SELECT
  'migration-004',
  'task.dedupe',
  'task',
  a.id::text,
  jsonb_build_object(
    'date', to_char(a.date, 'YYYY-MM-DD'),
    'title', a.title,
    'kept_id', b.id,
    'reason', 'duplicado exato da importação dos dados reais (execução dupla)'
  )
FROM public.tasks a
JOIN public.tasks b
  ON b.date = a.date
 AND lower(b.title) = lower(a.title)
 AND b.id < a.id
 AND b.notes LIKE 'Importado dos dados informados pelo proprietário%'
WHERE a.notes LIKE 'Importado dos dados informados pelo proprietário%'
  AND a.start_time IS NULL
  AND a.end_time IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.assignments asn WHERE asn.task_id = a.id);

-- 2) retira únicamente el duplicado vacío, conservando el de menor id
DELETE FROM public.tasks a
USING public.tasks b
WHERE a.notes LIKE 'Importado dos dados informados pelo proprietário%'
  AND b.notes LIKE 'Importado dos dados informados pelo proprietário%'
  AND a.date = b.date
  AND lower(a.title) = lower(b.title)
  AND a.id > b.id
  AND a.start_time IS NULL
  AND a.end_time IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.assignments asn WHERE asn.task_id = a.id);

-- 3) idempotencia garantizada por el banco para la importación de datos reales
CREATE UNIQUE INDEX IF NOT EXISTS tasks_seed_real_unique
  ON public.tasks (date, lower(title))
  WHERE notes LIKE 'Importado dos dados informados pelo proprietário%';

COMMIT;
