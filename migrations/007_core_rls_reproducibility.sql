-- 007_core_rls_reproducibility.sql
-- Faxina Calendar V1.1 — reproducibilidad del núcleo: RLS activo en employees, tasks y assignments.
--
-- PROBLEMA AUDITADO (base efímera de pruebas, 2026-12-09)
-- -------------------------------------------------------
-- La migración 002 crea las POLÍTICAS de lectura pública sobre `employees`, `tasks` y
-- `assignments` y retira las escrituras a los roles del Data API, pero nunca ejecuta
-- `ALTER TABLE … ENABLE ROW LEVEL SECURITY` sobre esas tres tablas (sí lo hace sobre
-- admin_users, sessions, login_attempts, audit_log y schema_migrations; 003 lo hace sobre
-- clients, task_clients, service_requests, employee_availability y employee_time_off).
--
-- En Neon el RLS de esas tres tablas figura como activo porque se habilitó fuera de la
-- cadena de migraciones. El efecto real: una base construida SÓLO con las migraciones
-- versionadas queda con las políticas inertes (RLS desactivado), y la suíte s4_security
-- lo detecta: "tablas sin RLS: assignments, employees, tasks".
--
-- Esta migración cierra esa diferencia. Es segura en producción:
--   * la aplicación conecta como propietario de las tablas (`neondb_owner`), y el
--     propietario OMITE el RLS salvo FORCE ROW LEVEL SECURITY, que aquí NO se usa (ni se
--     usará: rompería el acceso de la API);
--   * los roles `anonymous`/`authenticated` ya tienen `REVOKE ALL` sobre estas tablas
--     desde 005 y leen únicamente las vistas seguras `public_*`;
--   * es idempotente (`ENABLE ROW LEVEL SECURITY` sobre una tabla ya protegida no cambia
--     nada) y no toca datos, políticas ni permisos existentes.

BEGIN;

ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assignments ENABLE ROW LEVEL SECURITY;

-- 005 retiró el acceso directo de los roles del Data API a estas tablas y lo sustituyó por
-- las vistas seguras `public_*`, por eso en producción estas tablas tienen RLS activo y
-- NINGUNA política. Se elimina aquí cualquier política heredada de 002 para que una base
-- construida desde cero quede idéntica a Neon (la suíte s4_security lo verifica: las tablas
-- del dominio no pueden tener políticas que expongan filas a anonymous/authenticated).
DROP POLICY IF EXISTS public_read ON public.employees;
DROP POLICY IF EXISTS public_read ON public.tasks;
DROP POLICY IF EXISTS public_read ON public.assignments;

COMMIT;
