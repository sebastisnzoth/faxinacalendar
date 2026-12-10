-- 008_bertha_sessions.sql
-- Sesiones de la aplicación de reservas de Bertha.
--
-- Bertha escribe reservas con una credencial propia (`BERTHA_RESERVATION_KEY`)
-- que sólo introduce UNA vez al iniciar una sesión válida. La sesión es un
-- token aleatorio del que la base guarda únicamente el hash (scrypt, el mismo
-- esquema que las sesiones administrativas); el navegador lo recibe en una
-- cookie HttpOnly/Secure/SameSite=None y nunca ve el secreto original.
--
-- La tabla es deliberadamente mínima y revocable: `revoked_at` anula la
-- sesión sin borrarla (auditoría), `expires_at` la caduca. RLS activada sin
-- políticas: sólo el rol propietario (el que usa el backend) puede leerla o
-- escribirla; los roles anónimos ya tienen REVOKE ALL por 002/007.
--
-- `service_requests` gana dos columnas aditivas para conservar el origen y
-- los responsables SUGERIDOS por Bertha (sugerencias, nunca asignaciones).

CREATE TABLE IF NOT EXISTS public.bertha_sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT bertha_sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT bertha_sessions_expires_check CHECK (expires_at > created_at)
);

ALTER TABLE public.bertha_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.service_requests
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'admin';

ALTER TABLE public.service_requests
  ADD COLUMN IF NOT EXISTS suggested_employee_ids integer[];

ALTER TABLE public.service_requests
  DROP CONSTRAINT IF EXISTS sr_origin_check;

ALTER TABLE public.service_requests
  ADD CONSTRAINT sr_origin_check CHECK (origin IN ('admin', 'bertha'));

-- Índice para la revocación/consulta por hash y para el listado administrativo.
CREATE INDEX IF NOT EXISTS bertha_sessions_token_hash_idx
  ON public.bertha_sessions (token_hash);

-- (un índice parcial no puede usar now(): no es inmutable)
CREATE INDEX IF NOT EXISTS bertha_sessions_active_idx
  ON public.bertha_sessions (created_at DESC)
  WHERE revoked_at IS NULL;
