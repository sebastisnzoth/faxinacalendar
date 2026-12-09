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
| `003_clients_services_availability` | `migrations/003_clients_services_availability.sql` | Adaptación al negocio real: crea `clients`, `task_clients`, `employee_availability`, `employee_time_off`, `service_requests`; extiende `tasks` con tipo de serviço, situación, recurrencia, protección de fecha y horario opcional; RLS + `REVOKE` en las tablas con datos de clientes | aplicada (290 ms, 2026-12-09) |
| `004_seed_real_data_guards` | `migrations/004_seed_real_data_guards.sql` | Correctiva: audita y retira los duplicados exactos que dejó la doble ejecución de la importación de datos reales (17, 18 y 19/12/2026) y crea índice único parcial para que la importación sea idempotente bajo ejecuciones simultáneas | aplicada (127 ms, 2026-12-09) |
| `005_data_api_safe_views` | `migrations/005_data_api_safe_views.sql` | Correctiva de seguridad: retira el `GRANT SELECT` directo sobre `tasks`, `employees`, `assignments` y `employee_availability` a los roles del Data API (`anonymous`, `authenticated`) y lo sustituye por cuatro vistas seguras (`public_calendar`, `public_employees`, `public_employee_availability`, `public_task_assignments`) que aplican las mismas reglas de publicación que la API | aplicada (170 ms, 2026-12-09) |
| `006_service_request_coherence` | `migrations/006_service_request_coherence.sql` | Correctiva de integridad: trigger `service_requests_keep_coherent()` que devuelve una pendência a `em_analise` cuando su serviço convertido se excluye (la FK `ON DELETE SET NULL` anulaba `converted_task_id` y `sr_converted_check` fallaba con `23514`, lo que revertía la transacción y se traducía en un 500 al excluir el serviço) | pendiente de aplicar |

Registro en `schema_migrations` (`version`, `applied_at`, `checksum`).

Reglas operativas:

* Las migraciones son **idempotentes**: pueden reejecutarse sin romper el esquema
  (`IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS`, bloques `DO $do$`).
* `001_core_schema` verifica `information_schema.columns.is_identity` antes de convertir
  una columna en `IDENTITY`. Neon ya tenía `employees.id` y `tasks.id` como identidad;
  intentar `ADD GENERATED` de nuevo falla con SQLSTATE `55000`.
* Tras editar cualquier `.sql` es **obligatorio** ejecutar `npm run bundle:migrations`,
  que regenera `lib/migrations.generated.js` (archivo versionado). El checksum se valida
  en runtime; una discrepancia aparece en `npm run migrate:status`.
* Las migraciones se aplican en local con `npm run migrate` (`scripts/maintenance-cli.js`,
  que exige `DATABASE_URL` en el entorno). Devuelven `{ ok, applied[], errors[], fatal,
  tables, counts }`. El endpoint HTTP temporal `/srv/maintenance/migrate` se retiró antes
  del release.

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

clients 1 ──────< task_clients >────── 1 tasks        (un serviço pode atender vários clientes)
   │                                                        │
   │ name, kind ('fixo'|'extra'), contact/address/notes     │ client_id (FK SET NULL)
   │      PRIVADOS, confirmation_pending, active            │ service_kind, status, title_public,
   │                                                        │ time_confirmed, recurrence (+_confirmed),
   └── UNIQUE lower(name) WHERE active                      │ protected_date, protected_reason, series_id

employees 1 ──< employee_availability   (jornada semanal: weekday 0=dom…6=sáb, start<end)
     │            └── sin filas ⇒ jornada DESCONHECIDA ⇒ o espaço vazio NÃO é disponível
     └──< employee_time_off             (folga: all_day OU start/end; reason privado)

service_requests (pendências)  ──convert──►  tasks        status: novo|em_analise|agendado|recusado|arquivado
     ├── CHECK (status <> 'agendado' OR converted_task_id IS NOT NULL)
     └── TRIGGER service_requests_keep_coherent (006): si converted_task_id queda NULL,
         status 'agendado' → 'em_analise' (la pendência sobrevive al serviço)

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
| `start_time` / `end_time` | `time` **nullable desde 003** | `CHECK (end_time > start_time)` y `CHECK ((start_time IS NULL) = (end_time IS NULL))`: o van los dos o ninguno |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privadas** |
| `created_at` / `updated_at` | `timestamptz NOT NULL DEFAULT now()` | `updated_at` por trigger |

Columnas añadidas por `003_clients_services_availability` (todas con `DEFAULT` compatible
con el comportamiento anterior, por lo que ningún dato existente cambia de significado):

| Columna | Tipo | Regla |
| --- | --- | --- |
| `client_id` | `bigint` nullable | FK → `clients(id)` **ON DELETE SET NULL** (borrar un cliente no borra el histórico del serviço) |
| `service_kind` | `text NOT NULL DEFAULT 'extra'` | `CHECK (service_kind IN ('fixo','extra'))` — azul = fixo, laranja = extra |
| `status` | `text NOT NULL DEFAULT 'confirmado'` | `CHECK (status IN ('confirmado','pendente','cancelado'))`; la agenda pública **solo muestra `confirmado`**. Ojo: al crear por API, si no se envía `status` y el horário no está confirmado, el backend aplica `pendente` (`payload.status ?? (timeConfirmed ? 'confirmado' : 'pendente')`), de modo que un serviço todavía incompleto no se publica. Los compromissos reales de 14–19/12/2026 se siembran con `status='confirmado'` explícito porque el propietario sí confirmó esas **fechas**, aunque falte el horario |
| `title_public` | `boolean NOT NULL DEFAULT true` | si es `false`, la API pública sustituye el título por la etiqueta genérica `Serviço fixo` / `Serviço extra` |
| `time_confirmed` | `boolean NOT NULL DEFAULT true` | `CHECK (time_confirmed = false OR (start_time IS NOT NULL AND end_time IS NOT NULL))`; `false` ⇒ “Horário a confirmar” |
| `recurrence` | `text` nullable | `CHECK (recurrence IS NULL OR recurrence IN ('daily','weekly','biweekly','monthly','annual'))` |
| `recurrence_confirmed` | `boolean NOT NULL DEFAULT false` | **sin confirmación del propietario no se genera ninguna repetición** |
| `recurrence_note` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 500)` |
| `recurrence_end_date` | `date` nullable | límite de la serie |
| `protected_date` | `boolean NOT NULL DEFAULT false` | `true` ⇒ modificar/reprogramar/excluir exige `confirm_unlock` + `unlock_reason`; sin ellos la API responde **423** |
| `protected_reason` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 300)` |
| `series_id` | `text` nullable | identifica la serie cuando una tarea se genera por recurrencia |

Índices: PK, `tasks_date_idx (date)`, `tasks_created_at_idx (created_at)`,
`tasks_client_idx (client_id)`, `tasks_kind_date_idx (service_kind, date)`,
`tasks_status_idx (status) WHERE status <> 'cancelado'`,
`tasks_series_idx (series_id) WHERE series_id IS NOT NULL`,
`tasks_seed_real_unique (date, lower(title)) WHERE notes LIKE 'Importado dos dados informados pelo proprietário%'` (004).

### `assignments`

| Columna | Tipo | Regla |
| --- | --- | --- |
| `task_id` | `bigint NOT NULL` | FK → `tasks(id)` **ON DELETE CASCADE** |
| `employee_id` | `bigint NOT NULL` | FK → `employees(id)` **ON DELETE RESTRICT** |
| PK | `(task_id, employee_id)` | una tarea puede tener 1 o más responsables |

Índice adicional: `assignments_employee_idx (employee_id)`.

`ON DELETE RESTRICT` sobre `employee_id` es la garantía de que **no se puede borrar un
funcionario con historial**: la API devuelve `409` y ofrece desactivarlo en su lugar.

### `clients` (003)

| Columna | Tipo | Regla |
| --- | --- | --- |
| `id` | `bigint` IDENTITY | PK |
| `name` | `text NOT NULL` | `CHECK (length(trim(name)) BETWEEN 1 AND 200)` |
| `kind` | `text NOT NULL DEFAULT 'fixo'` | `CHECK (kind IN ('fixo','extra'))` |
| `contact` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 200)` — **privado** |
| `address` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 200)` — **privado** salvo `address_public` |
| `address_public` | `boolean NOT NULL DEFAULT false` | privacidad por omisión |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privadas** |
| `confirmation_pending` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 500)`; aquí se registra lo que el propietario aún debe confirmar |
| `active` | `boolean NOT NULL DEFAULT true` | desactivar preserva el histórico |

Índices: `clients_active_name_unique (lower(name)) WHERE active` (un cliente activo por
nombre), `clients_kind_idx (kind, active)`.

Un cliente con serviços o solicitudes vinculadas **no se puede eliminar**: la API responde
`409` con el recuento y sugiere `PATCH { "active": false }`.

### `task_clients` (003)

| Columna | Tipo | Regla |
| --- | --- | --- |
| `task_id` | `bigint NOT NULL` | FK → `tasks(id)` **ON DELETE CASCADE** |
| `client_id` | `bigint NOT NULL` | FK → `clients(id)` **ON DELETE CASCADE** |
| PK | `(task_id, client_id)` | un serviço puede atender a varios clientes a la vez (requisito 11) |

Índice adicional: `task_clients_client_idx (client_id)`.

### `employee_availability` (003) — jornada semanal

| Columna | Tipo | Regla |
| --- | --- | --- |
| `employee_id` | `bigint NOT NULL` | FK → `employees(id)` **ON DELETE CASCADE** |
| `weekday` | `smallint NOT NULL` | `CHECK (weekday BETWEEN 0 AND 6)` — 0 = domingo … 6 = sábado |
| `start_time` / `end_time` | `time NOT NULL` | `CHECK (end_time > start_time)` |
| `valid_from` / `valid_until` | `date` nullable | `CHECK (valid_until >= valid_from)` |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 300)` |
| `active` | `boolean NOT NULL DEFAULT true` | — |

Índices: `ea_unique_window (employee_id, weekday, start_time, end_time) WHERE active`
(UNIQUE), `ea_employee_idx (employee_id, weekday)`.

**Regla de negocio dura:** si un funcionario no tiene ventanas activas aplicables al día,
su jornada es `desconhecida` y la cuadrícula de disponibilidad devuelve `free: []` y
`free_minutes: 0`. Un hueco sin tareas **no** se ofrece como disponible.

### `employee_time_off` (003) — folgas e indisponibilidades

| Columna | Tipo | Regla |
| --- | --- | --- |
| `employee_id` | `bigint NOT NULL` | FK → `employees(id)` **ON DELETE CASCADE** |
| `date` | `date NOT NULL` | — |
| `all_day` | `boolean NOT NULL DEFAULT true` | — |
| `start_time` / `end_time` | `time` nullable | `CHECK (all_day OR (start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time))` |
| `reason` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 200)` — **privado**, nunca se expone públicamente |

Índice: `eto_employee_date_idx (employee_id, date)`. Un día con folga completa queda en
estado `indisponivel`.

### `service_requests` (003) — pendências

| Columna | Tipo | Regla |
| --- | --- | --- |
| `client_id` | `bigint` nullable | FK → `clients(id)` **ON DELETE SET NULL** |
| `contact_name` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 200)` — **privado** |
| `description` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privado** |
| `preferred_date` | `date` nullable | puede faltar: no se inventa |
| `preferred_start` / `preferred_end` | `time` nullable | `CHECK ((preferred_start IS NULL) = (preferred_end IS NULL))` |
| `duration_minutes` | `integer` nullable | `CHECK (duration_minutes > 0 AND duration_minutes <= 1440)` |
| `priority` | `text NOT NULL DEFAULT 'normal'` | `CHECK (priority IN ('baixa','normal','alta','urgente'))` |
| `status` | `text NOT NULL DEFAULT 'novo'` | `CHECK (status IN ('novo','em_analise','agendado','recusado','arquivado'))` |
| `converted_task_id` | `bigint` nullable | FK → `tasks(id)` **ON DELETE SET NULL** |
| `converted_at` | `timestamptz` nullable | momento de la conversión |
| `notes` | `text NOT NULL DEFAULT ''` | `CHECK (length <= 2000)` — **privadas** |

Restricciones clave: `CHECK (status <> 'agendado' OR converted_task_id IS NOT NULL)`,
sostenida desde `006` por el trigger `service_requests_keep_coherent()` (`BEFORE UPDATE`,
se dispara también con la acción referencial `ON DELETE SET NULL`): si el vínculo se anula
porque el serviço se excluyó, la pendência pasa a `em_analise` y conserva `converted_at`
como histórico. Sin ese trigger, excluir un serviço convertido fallaba con `23514` y
revertía la transacción —un 500 en `DELETE /api/admin/tasks/:id`. Índices:
`sr_status_idx (status, created_at DESC)` y
`sr_preferred_date_idx (preferred_date) WHERE preferred_date IS NOT NULL`.

La conversión (`POST /api/admin/requests/:id/convert`) es **transaccional**: crea el
serviço, marca la pendiente como `agendado` y escribe `request.convert` en `audit_log` en
la misma transacción. Convertir dos veces devuelve `409`.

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

`003_clients_services_availability` extiende el mismo patrón a las tablas nuevas:

```sql
ALTER TABLE public.clients               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_clients          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_requests      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_time_off     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_availability ENABLE ROW LEVEL SECURITY;

-- Datos de clientes: REVOKE total, SIN GRANT y SIN política ⇒ cero filas visibles.
REVOKE ALL ON public.clients, public.task_clients, public.service_requests,
  public.employee_time_off FROM PUBLIC, anonymous, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anonymous, authenticated;

-- La jornada sí es pública (es lo que permite calcular la disponibilidad);
-- el motivo de la folga no lo es.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.employee_availability FROM PUBLIC, anonymous, authenticated;
GRANT SELECT ON public.employee_availability TO anonymous, authenticated;
CREATE POLICY public_read ON public.employee_availability
  FOR SELECT TO anonymous, authenticated USING (true);
```

Resultado: `clients`, `task_clients`, `service_requests` y `employee_time_off` quedan con
RLS habilitada **sin políticas** y sin `GRANT`; para `anonymous`/`authenticated` son cero
filas y cero privilegios.

### `005_data_api_safe_views` — acceso directo por Data API

El esquema anterior dejaba un agujero real: `GRANT SELECT` sobre **tablas completas**
hacía que una consulta SQL directa con los roles del Data API (Neon Data API, `psql`,
cualquier herramienta con un rol no propietario) leyera columnas que la API HTTP nunca
devuelve:

* `tasks.description`, `tasks.notes`, `tasks.protected_reason`, `tasks.recurrence_note`;
* `tasks.title` y `tasks.location` de serviços con `title_public = false` /
  `location_public = false` — el título puede contener el nombre del cliente;
* `tasks.client_id` y `tasks.series_id` (vínculos internos);
* tarefas con `status` `pendente` o `cancelado`, que no se publican;
* `employees.notes` y `employee_availability.notes`.

`005` retira esos `GRANT`, elimina las políticas `public_read` de las tablas del dominio
(sin `GRANT` ya no son alcanzables, y si alguien volviera a concederlo por error la RLS
seguiría sin exponer filas) y crea cuatro vistas con el mismo contrato que la API:

```sql
CREATE OR REPLACE VIEW public.public_calendar AS
SELECT t.id,
       CASE WHEN t.title_public    THEN t.title    ELSE NULL::text END AS title,
       t.title_public, t.date, t.start_time, t.end_time, t.time_confirmed, t.service_kind,
       CASE WHEN t.location_public THEN t.location ELSE NULL::text END AS location,
       t.location_public, t.recurrence, t.recurrence_confirmed, t.protected_date
FROM public.tasks t WHERE t.status = 'confirmado';

CREATE OR REPLACE VIEW public.public_employees AS
SELECT id, name, color, active FROM public.employees;

CREATE OR REPLACE VIEW public.public_employee_availability AS
SELECT id, employee_id, weekday, start_time, end_time, valid_from, valid_until, active
FROM public.employee_availability;

CREATE OR REPLACE VIEW public.public_task_assignments AS
SELECT a.task_id, a.employee_id FROM public.assignments a
JOIN public.tasks t ON t.id = a.task_id WHERE t.status = 'confirmado';

REVOKE ALL ON public.tasks, public.employees, public.assignments, public.employee_availability
  FROM PUBLIC, anonymous, authenticated;
GRANT SELECT ON public.public_calendar, public.public_employees,
  public.public_employee_availability, public.public_task_assignments
  TO anonymous, authenticated;
```

Las vistas son propiedad de `neondb_owner`, de modo que una consulta con `anonymous` se
resuelve con los privilegios del dueño sobre las tablas base y devuelve **solo** las
columnas listadas. El backend no las usa (sigue con `repo.publicCalendar`); existen para
que cualquier acceso directo por Data API tenga un camino seguro y único.

Decisiones de diseño:

* Se usa `ENABLE ROW LEVEL SECURITY`, **nunca** `FORCE`. La aplicación se conecta como
  `neondb_owner`, que es propietario de las tablas y por tanto omite RLS; `FORCE`
  rompería toda la escritura legítima del backend.
* Las tablas sensibles tienen RLS **sin políticas**: para `anonymous`/`authenticated`
  el resultado es cero filas visibles y cero privilegios (doble barrera con `REVOKE`).
* El dominio público no expone `SELECT` directo sobre tablas: desde `005` sólo las cuatro
  vistas. La API filtra además columnas en `repo.publicCalendar`.

Matriz verificada por la suíte `s4_security` con `has_table_privilege` (estado posterior
a `005`):

| Rol | `tasks`/`employees`/`assignments`/`employee_availability` SELECT directo | Escritura | Vistas `public_*` SELECT | `clients` / `task_clients` / `service_requests` / `employee_time_off` | `admin_users`/`sessions`/`login_attempts`/`audit_log` |
| --- | --- | --- | --- | --- | --- |
| `anonymous` | ❌ (42501) | ❌ | ✅ | ❌ | ❌ |
| `authenticated` | ❌ (42501) | ❌ | ✅ | ❌ | ❌ |
| `neondb_owner` (backend) | ✅ | ✅ | ✅ | ✅ | ✅ |

Roles presentes en la instancia: `anonymous`, `authenticated`, `authenticator`,
`cloud_admin`, `neon_auth`, `neon_service`, `neon_superuser`, `neondb_owner`,
`token_roles`. Esquemas ajenos al proyecto (`auth`, `neon_auth`, `pgrst`) no se tocan.

---

## 6. Integridad aplicada en tres capas

1. **Base de datos:** `NOT NULL`, `CHECK` de longitudes y formatos, `end_time > start_time`,
   `expires_at > created_at`, FK con `RESTRICT`/`CASCADE`/`SET NULL`, índices, triggers
   `updated_at` y, desde `006`, el trigger de coherencia
   `service_requests_keep_coherent()`, que evita que una acción referencial deje una
   pendência `agendado` sin serviço (verifican ambas reglas los casos 6 y 7 de
   `s6_protected`).
2. **Backend:** validadores de `lib/validate.js` → `422` con mensaje pt-BR accionable;
   detección de conflictos de horario; transacciones para operaciones multi-tabla. Desde
   003 también: guarda de fecha protegida (`423` con `{ protected_date, task_id,
   protected_reason, requires: ['confirm_unlock','unlock_reason'] }`), expansión de series
   **solo** con `recurrence_confirmed = true`, y `lib/services.js` como capa de dominio
   (intervalos, cuadrícula de disponibilidad, conversión de pendências).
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
-- (desde 003 se omiten los cancelados y los que aún no tienen horario)
SELECT t.id, t.title, t.start_time, t.end_time
FROM public.tasks t
JOIN public.assignments a ON a.task_id = t.id
WHERE a.employee_id = $1 AND t.date = $2
  AND t.status <> 'cancelado'
  AND t.start_time IS NOT NULL
  AND t.start_time < $4::time AND t.end_time > $3::time;

-- Adaptación 003/004 -------------------------------------------------------

SELECT (SELECT COUNT(*) FROM public.clients)               AS clients,
       (SELECT COUNT(*) FROM public.task_clients)          AS client_links,
       (SELECT COUNT(*) FROM public.service_requests)      AS requests,
       (SELECT COUNT(*) FROM public.employee_availability) AS availability,
       (SELECT COUNT(*) FROM public.employee_time_off)     AS time_off;

-- Datos reales importados del propietario: deben ser 6 serviços protegidos,
-- uno por fecha del 14 al 19/12/2026, sin duplicados y sin horario inventado.
SELECT id, to_char(date,'YYYY-MM-DD') AS date, title, service_kind, status,
       time_confirmed, protected_date, recurrence, recurrence_confirmed
FROM public.tasks
WHERE notes LIKE 'Importado dos dados informados pelo proprietário%'
ORDER BY date, id;

-- Duplicados exactos de la importación (debe devolver 0 filas tras 004)
SELECT date, lower(title) AS title, COUNT(*) AS n
FROM public.tasks
WHERE notes LIKE 'Importado dos dados informados pelo proprietário%'
GROUP BY date, lower(title) HAVING COUNT(*) > 1;

-- Qué falta que el propietario confirme (nunca se inventa)
SELECT t.id, to_char(t.date,'YYYY-MM-DD') AS date, t.title,
       (t.start_time IS NULL)                     AS horario_pendente,
       (t.recurrence IS NULL OR NOT t.recurrence_confirmed) AS frequencia_pendente,
       NOT EXISTS (SELECT 1 FROM public.assignments a WHERE a.task_id = t.id) AS responsaveis_pendentes,
       (t.location = '')                          AS endereco_pendente
FROM public.tasks t
WHERE t.notes LIKE 'Importado dos dados informados pelo proprietário%'
ORDER BY t.date;

-- Funcionarios sin jornada conocida ⇒ su espacio vacío NO es disponibilidad
SELECT e.id, e.name, COUNT(av.id) AS janelas
FROM public.employees e
LEFT JOIN public.employee_availability av ON av.employee_id = e.id AND av.active
WHERE e.active GROUP BY e.id, e.name ORDER BY e.name;
```

Equivalente operativo sin SQL: `npm run migrate:status` y `npm run db:audit`
(`scripts/maintenance-cli.js`, con `DATABASE_URL` en el entorno del operador).

---

## 8. Semántica del dominio adaptado (003)

Reglas que la base de datos **permite** pero que la aplicación decide, y que por eso
están probadas por las suítes `s6_clients`, `s6_availability` y `s6_protected`:

| Regla del cliente | Implementación | Prueba |
| --- | --- | --- |
| No asumir la frecuencia hasta que el propietario la confirme | `recurrence_confirmed = false` ⇒ `expandSeries()` no genera ocurrencias | `s6_protected` casos 4 y 5 |
| No inventar horario, duración, endereço ni responsables | columnas nullable + `time_confirmed`; `pendingConfirmations()` lista lo que falta | `s6_protected` caso 1 |
| Proteger las fechas de los compromissos fijos | `protected_date = true` ⇒ `423` en PATCH/DELETE/reschedule sin `confirm_unlock` + `unlock_reason` | `s6_protected` casos 2 y 3 |
| Un hueco sin tareas no es disponible si la jornada es desconocida | sin ventanas en `employee_availability` ⇒ `status='desconhecida'`, `free=[]` | `s6_availability` caso 1 |
| Mostrar espacios libres según jornada y serviços | `mergeIntervals` − (`subtractIntervals` de tareas) − folgas ⇒ `free[]`, `free_minutes` | `s6_availability` casos 2 y 3 |
| Detectar sobreposiciones | `overlappingPairs` ⇒ `status='conflito'` y `GET /api/admin/conflicts` | `s6_availability` caso 4 |
| Convertir una pendência en serviço agendado | `convertRequest()` transaccional; `status='agendado'` exige `converted_task_id` | `s6_protected` caso 6 |
| Nunca exponer información privada en la agenda pública | `title_public=false` ⇒ etiqueta genérica; `clients`/`task_clients`/`service_requests`/`employee_time_off` sin `GRANT` | `s6_clients` caso 4, `s6_availability` caso 6 |
| Nunca borrar información del cliente | `clients` con histórico ⇒ `409` + desactivación; `task_clients` y `audit_log` conservan el rastro | `s6_clients` caso 5, `s5_cleanup` |

Estados de la cuadrícula de disponibilidad (`services.availabilityGrid`):

| `status` | Color | Significado |
| --- | --- | --- |
| `livre` | verde | jornada conocida y sin serviços en todo el día |
| `parcial` | verde degradado | jornada conocida con huecos libres entre serviços |
| `ocupado` | azul | la jornada está cubierta por serviços |
| `indisponivel` | cinza | folga de día completo |
| `conflito` | vermelho | dois o más serviços sobrepostos del mismo funcionario |
| `desconhecida` | cinza rayado | **sin jornada informada: no se ofrece nada como libre** |

Lenguaje visual acordado (también en `GET /api/legend`): verde = disponibilidad
confirmada, azul = serviço fixo, laranja = serviço extra, amarillo = pendência /
horario a confirmar, vermelho = conflicto de horario, cinza = jornada no informada,
🔒 = fecha protegida.

---

## 9. Acciones registradas en `audit_log`

| Prefijo | Acciones |
| --- | --- |
| `auth.*` | `bootstrap`, `login`, `login_failed`, `logout`, `password_changed`, `session_revoked` |
| `employee.*` | `create`, `update`, `delete`, `deactivate` |
| `task.*` | `create`, `update`, `delete`, `reschedule` |
| `task.*_protected` (003) | `task.update_protected`, `task.delete_protected` — incluyen `unlock_confirmed` y `unlock_reason` en `detail` |
| `client.*` (003) | `create`, `update`, `delete`, `deactivate` |
| `request.*` (003) | `create`, `update`, `delete`, `convert` (con `task_id` resultante) |
| `availability.*` (003) | `create`, `update`, `delete` |
| `time_off.*` (003) | `create`, `delete` |
| `migration-*` (004) | `task.dedupe` — uno por duplicado retirado, con `kept_id` y `reason` |
