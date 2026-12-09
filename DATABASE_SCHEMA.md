# DATABASE_SCHEMA.md — Faxina Calendar V1.0

**Motor:** PostgreSQL 18.7 (Neon)
**Proyecto:** `spring-grass-97912889` · **Branch:** `br-gentle-waterfall-bfrxt96p` · **Base:** `neondb`
**Endpoint:** `ep-round-moon-bflqi52k.c-5.us-west-2.aws.neon.tech`
**Zona horaria de sesión:** `America/Sao_Paulo` (fijada por `lib/db.js` en cada conexión)
**Rol de la aplicación:** `neondb_owner` (propietario; la URL de conexión vive solo en Vercel)

PostgreSQL es la **única fuente de verdad**. No existe SQLite, ni archivos locales, ni
caché persistente del dominio.

---

## 1. Migraciones versionadas

| Versión | Archivo | Contenido | Estado en Neon |
| --- | --- | --- | --- |
| `001_core_schema` | `migrations/001_core_schema.sql` | Endurece `employees`, `tasks`, `assignments`; agrega `color`, `active`, `notes`, `description`, `location`, `location_public`, timestamps, índices, FK y trigger `set_updated_at()` | aplicada (171 ms) |
| `002_auth_and_security` | `migrations/002_auth_and_security.sql` | Crea `admin_users`, `sessions`, `login_attempts`, `audit_log`, `schema_migrations`; habilita RLS; revoca escrituras públicas; siembra `adminfaxina` | aplicada (147 ms) |

Registro en `schema_migrations` (`version`, `applied_at`, `checksum`).

Reglas operativas:

* Las migraciones son **idempotentes**: pueden reejecutarse sin romper el esquema
  (`IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`, bloques `DO $do$`).
* `001_core_schema` verifica `information_schema.columns.is_identity` antes de convertir
  una columna en `IDENTITY`. Neon ya tenía `employees.id` y `tasks.id` como identidad;
  intentar `ADD GENERATED` de nuevo falla con SQLSTATE `55000`.
* Tras editar cualquier `.sql` es **obligatorio** ejecutar `npm run bundle:migrations`,
  que regenera `lib/migrations.generated.js` (archivo versionado). El checksum se valida
  en runtime; una discrepancia aparece en `GET /srv/maintenance/status`.
* Las migraciones se aplican con `POST /srv/maintenance/migrate?key=…` (o en local con el
  mismo handler). Devuelven `{ ok, applied[], errors[], fatal, tables, counts }`.

---

## 2. Diagrama lógico

```
employees 1 ──────< assignments >────── 1 tasks
   │                     │                   │
   │                     │                   └── date, start_time, end_time,
   │                     │                       location (+ location_public),
   │                     │                       description, notes
   │                     └── FK task_id      ON DELETE CASCADE
   │                         FK employee_id  ON DELETE RESTRICT  (protege el historial)
   │
   └── name, color (#rrggbb), active, notes

admin_users 1 ──< sessions          (ON DELETE CASCADE)
     │
     └── username UNIQUE, password_hash (scrypt), failed_attempts, locked_until

login_attempts   (auditoría de intentos, sin FK)
audit_log        (traza de acciones administrativas y de autenticación)
schema_migrations (control de versiones del esquema)
```

---

## 3. Tablas del dominio

### `employees`

| Columna | Tipo | Regla |
| --- | --- | --- |
| `id` | `bigint` IDENTITY | PK |
| `name` | `text NOT NULL` | `CHECK (length(trim(name)) BETWEEN 1 AND 100)` |
| `color` | `text NOT NULL DEFAULT '#10b981'` | `CHECK (color ~ '^#[0-9a-fA-F]{6}$')` — color identificativo en el calendario |
| `active` | `boolean NOT NULL DEFAULT true` | desactivar conserva el historial |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length(notes) <= 500)` — **no se expone públicamente** |
| `created_at` / `updated_at` | `timestamptz NOT NULL DEFAULT now()` | `updated_at` por trigger |

Índices: PK, `employees_active_idx (active, name)`.
Orden de listado: `ORDER BY lower(name)` (PG 18; se evita `COLLATE "und-x-icu"`).

### `tasks`

| Columna | Tipo | Regla |
| --- | --- | --- |
| `id` | `bigint` IDENTITY | PK |
| `title` | `text NOT NULL` | `CHECK (length(trim(title)) BETWEEN 1 AND 200)` |
| `description` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privada** |
| `location` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 200)` — puede ser una dirección privada |
| `location_public` | `boolean NOT NULL DEFAULT false` | solo si es `true` la API pública devuelve `location` |
| `date` | `date NOT NULL` | — |
| `start_time` / `end_time` | `time NOT NULL` | `CHECK (end_time > start_time)` |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privadas** |
| `created_at` / `updated_at` | `timestamptz NOT NULL DEFAULT now()` | `updated_at` por trigger |

Índices: PK, `tasks_date_idx (date)`, `tasks_created_at_idx (created_at)`.

### `assignments`

| Columna | Tipo | Regla |
| --- | --- | --- |
| `task_id` | `bigint NOT NULL` | FK → `tasks(id)` **ON DELETE CASCADE** |
| `employee_id` | `bigint NOT NULL` | FK → `employees(id)` **ON DELETE RESTRICT** |
| PK | `(task_id, employee_id)` | una tarea puede tener 1 o más responsables |

Índice adicional: `assignments_employee_idx (employee_id)`.

`ON DELETE RESTRICT` sobre `employee_id` es la garantía de que **no se puede borrar un
funcionario con historial**: la API devuelve `409` y ofrece desactivarlo en su lugar.

---

## 4. Tablas de autenticación y auditoría

### `admin_users`

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | `bigint` IDENTITY | PK |
| `username` | `text NOT NULL UNIQUE` | `CHECK (length(trim(username)) BETWEEN 3 AND 64)`; sembrado con `adminfaxina` |
| `password_hash` | `text` | **NULL hasta la activación.** Formato `scrypt$16384$8$1$salt$hash` |
| `activated_at` | `timestamptz` | momento de la activación |
| `bootstrap_used_at` | `timestamptz` | marca el consumo del token de un solo uso |
| `failed_attempts` | `integer NOT NULL DEFAULT 0` | `CHECK (>= 0)` |
| `locked_until` | `timestamptz` | bloqueo temporal por fuerza bruta |
| `last_login_at` | `timestamptz` | — |
| `created_at` / `updated_at` | `timestamptz` | `updated_at` por trigger |

Existe **una sola** cuenta administrativa. No hay registro público de usuarios.

### `sessions`

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | `text` (`gen_random_uuid()`) | PK |
| `admin_user_id` | `bigint NOT NULL` | FK → `admin_users(id)` ON DELETE CASCADE |
| `token_hash` | `text NOT NULL` | `SHA-256(token + SESSION_PEPPER)`; el token en claro nunca se almacena |
| `created_at` | `timestamptz NOT NULL DEFAULT now()` | — |
| `expires_at` | `timestamptz NOT NULL` | `CHECK (expires_at > created_at)` |
| `revoked_at` | `timestamptz` | logout / cambio de contraseña / reset de bootstrap |
| `user_agent` | `text NOT NULL DEFAULT ''` | — |
| `ip_hash` | `text NOT NULL DEFAULT ''` | HMAC de la IP, nunca la IP en claro |

TTL por defecto 480 min con renovación automática cuando quedan < 120 min
(`SESSION_TTL_MINUTES`, `SESSION_REFRESH_BELOW_MINUTES`).

### `login_attempts`

`id`, `username`, `ip_hash`, `success`, `created_at`. Índices por `created_at DESC` y por
`(ip_hash, created_at DESC)`. Alimenta tanto el bloqueo por cuenta como el límite por IP.

### `audit_log`

`id`, `actor`, `action`, `entity`, `entity_id`, `detail jsonb`, `created_at`.
Acciones registradas: `auth.bootstrap`, `auth.login`, `auth.login_failed`, `auth.locked`,
`auth.logout`, `auth.password_change`, `auth.session_expired`, `auth.bootstrap_reset`,
`auth.ephemeral_token`, `employee.create|update|deactivate|activate|delete`,
`task.create|update|reschedule|delete`.

### `schema_migrations`

`version` (PK), `applied_at`, `checksum`.

---

## 5. Row Level Security y permisos

```sql
ALTER TABLE public.admin_users      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_attempts   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
-- (employees, tasks y assignments ya venían con RLS habilitada)

REVOKE ALL ON public.admin_users, public.sessions, public.login_attempts,
  public.audit_log, public.schema_migrations FROM PUBLIC, anonymous, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anonymous, authenticated;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.employees, public.tasks, public.assignments
  FROM PUBLIC, anonymous, authenticated;
GRANT SELECT ON public.employees, public.tasks, public.assignments TO anonymous, authenticated;

CREATE POLICY public_read ON public.employees   FOR SELECT TO anonymous, authenticated USING (true);
CREATE POLICY public_read ON public.tasks       FOR SELECT TO anonymous, authenticated USING (true);
CREATE POLICY public_read ON public.assignments FOR SELECT TO anonymous, authenticated USING (true);
```

Decisiones de diseño:

* Se usa `ENABLE ROW LEVEL SECURITY`, **nunca** `FORCE`. La aplicación se conecta como
  `neondb_owner`, que es propietario de las tablas y por tanto omite RLS; `FORCE`
  rompería toda la escritura legítima del backend.
* Las tablas sensibles tienen RLS **sin políticas**: para `anonymous`/`authenticated`
  el resultado es cero filas visibles y cero privilegios (doble barrera con `REVOKE`).
* El dominio público expone únicamente `SELECT`, y la API además filtra columnas
  (`repo.publicCalendar`) para no devolver `description`, `notes` ni `location` privada.

Matriz verificada por la suíte `s4_security` con `has_table_privilege`:

| Rol | `employees` SELECT | `employees` INSERT | `tasks` UPDATE | `assignments` DELETE | `admin_users`/`sessions`/`audit_log` SELECT |
| --- | --- | --- | --- | --- | --- |
| `anonymous` | ✅ | ❌ | ❌ | ❌ | ❌ |
| `authenticated` | ✅ | ❌ | ❌ | ❌ | ❌ |
| `neondb_owner` (backend autenticado) | ✅ | ✅ | ✅ | ✅ | ✅ |

Roles presentes en la instancia: `anonymous`, `authenticated`, `authenticator`,
`cloud_admin`, `neon_auth`, `neon_service`, `neon_superuser`, `neondb_owner`,
`token_roles`. Esquemas ajenos al proyecto (`auth`, `neon_auth`, `pgrst`) no se tocan.

---

## 6. Integridad aplicada en tres capas

1. **Base de datos:** `NOT NULL`, `CHECK` de longitudes y formatos, `end_time > start_time`,
   `expires_at > created_at`, FK con `RESTRICT`/`CASCADE`, índices, triggers `updated_at`.
2. **Backend:** validadores de `lib/validate.js` → `422` con mensaje pt-BR accionable;
   detección de conflictos de horario; transacciones para operaciones multi-tabla.
3. **Frontend:** formularios con validación previa y mensajes de error del servidor;
   renderizado exclusivo con `textContent`.

---

## 7. Consultas de verificación rápida

```sql
SELECT (SELECT COUNT(*) FROM public.employees)   AS employees,
       (SELECT COUNT(*) FROM public.tasks)       AS tasks,
       (SELECT COUNT(*) FROM public.assignments) AS assignments,
       (SELECT COUNT(*) FROM public.sessions)    AS sessions,
       (SELECT COUNT(*) FROM public.admin_users) AS admins;

SELECT version, applied_at, left(checksum, 12) AS checksum FROM public.schema_migrations ORDER BY version;

SELECT username, (password_hash IS NOT NULL) AS activated, activated_at, bootstrap_used_at,
       failed_attempts, locked_until
FROM public.admin_users ORDER BY id;

-- Conflicto de horario para un funcionario en una fecha
SELECT t.id, t.title, t.start_time, t.end_time
FROM public.tasks t
JOIN public.assignments a ON a.task_id = t.id
WHERE a.employee_id = $1 AND t.date = $2
  AND t.start_time < $4::time AND t.end_time > $3::time;
```

Equivalente operativo sin SQL: `GET /srv/maintenance/status?key=…` y
`GET /srv/maintenance/audit-db?key=…`.
