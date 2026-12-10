# Despliegue y operación — Faxina Calendar

Estado tras el release de la rama `arena/642e7e72-faxinacalendar`. Todo lo que se afirma
aquí se verificó contra producción; el apartado 8 indica con qué prueba.

Presupuesto: **0 USD**. Plan Hobby de Vercel, Neon free, GitHub Pages. No hay ningún
servicio de pago ni cuota de uso en esta topología.

---

## 1. Topología

| Componente | URL | Cómo se publica |
| --- | --- | --- |
| Sitio público (GitHub Pages) | `https://sebastisnzoth.github.io/faxinacalendar/` | workflow `pages.yml`, rama `main` |
| API + sitio en el origen (Vercel) | `https://faxinacalendar-backend.vercel.app/` | proyecto `faxinacalendar-backend` (`prj_QcE5nUviy1FKz0BAvWb6In6ywpb4`), Node 26.x, región `iad1`, función de 300 s |
| Base de datos | Neon PostgreSQL 18.7, proyecto `spring-grass-97912889`, rama `br-gentle-waterfall-bfrxt96p`, db `neondb`, rol `neondb_owner`, región `us-west-2` | 13 tablas + 4 vistas públicas, RLS en las 13 |

El entrypoint de Vercel es `server.js` (`npm start`): sirve `/api/*` delegando en
`backend/index.js` y el resto desde `site/`. No existe `vercel.json` ni debe añadirse.

El frontend deduce la API del origen (`site/assets/js/api.js`): en `*.github.io` llama a
`https://faxinacalendar-backend.vercel.app/api`; en cualquier otro origen, a `/api`.

---

## 2. Variables de entorno (estado tras el release)

| Variable | Tipo | Entornos | Estado |
| --- | --- | --- | --- |
| `DATABASE_URL` | encrypted | production, preview, development | Obligatoria. Cadena de Neon con SSL. |
| `SESSION_PEPPER` | encrypted | production, preview, development | Obligatoria. Derivación de los tokens de sesión. |
| `ADMIN_USER` | plain | production, preview, development | `adminfaxina`. Cuenta del propietario. |
| `ADMIN_BOOTSTRAP_TOKEN` | encrypted | production, preview, development | Token de **un solo uso** para que el propietario defina su contraseña. Caduca el `2026-12-15T23:59:59Z`. Sin consumir. |
| `ADMIN_BOOTSTRAP_EXPIRES_AT` | plain | production, preview, development | `2026-12-15T23:59:59Z`. La publican `/api/config` y `/api/admin/status`. |
| `ALLOWED_ORIGINS` | plain | production, preview | Sólo `https://sebastisnzoth.github.io` y `https://faxinacalendar-backend.vercel.app`. |
| `ALLOWED_ORIGINS` | plain | development | Los dos anteriores + `http://localhost:3000` y `http://127.0.0.1:3000`. |
| ~~`MAINTENANCE_SECRET`~~ | — | — | **REVOCADA** (eliminada de Vercel). Ver apartado 3. |

Reglas: ningún secreto se escribe en el repositorio ni en el frontend estático; el token
de activación se entrega al propietario por un canal privado, nunca en un commit, un log
o una URL. `ALLOWED_ORIGINS` se endureció en el release: en producción ya no se acepta
`localhost`, que sólo tiene sentido en `development`.

`ADMIN_BOOTSTRAP_TOKEN` debe revocarse **en cuanto el propietario active la cuenta** (o
dejar que caduque solo el 15/12/2026). Es el único secreto temporal que sigue vivo, y lo
está porque es el acceso administrativo del dueño: revocarlo antes le dejaría fuera.

---

## 3. Superficie temporal retirada

Antes del release se eliminaron todas las rutas que sólo servían para operar y auditar la
recuperación del proyecto. La superficie expuesta es únicamente `/api/*`.

Retirado de `backend/index.js` (bloque `/srv/maintenance/*`, 94 líneas):

* `status`, `migrate`, `audit-db` — estado de migraciones y volcado del esquema.
* `diagnose` — devolvía nombre, mensaje, código PostgreSQL y **stack real** de un error.
* `selftest`, `selftest-suites` — ejecutor de las 13 suítes E2E por HTTP.
* `seed-demo`, `seed-real-data`, `cleanup-test-data` — siembra y limpieza de datos.
* `e2e-token` — **emitía una sesión administrativa válida**.
* `reset-bootstrap` — **borraba la contraseña del propietario**.
* `purge-sessions`.

Retirado también:

* `/debug/boot` de `server.js`, que listaba los nombres de las variables de entorno.
* El override `localStorage['faxina.api']` del frontend, que permitía apuntar la
  aplicación a cualquier host.
* Los stacks en las respuestas de error de `server.js`: la rama de API no cargada
  devolvía el stack con HTTP 200 y el `catch` final devolvía `ERRO: <stack>`; ahora son
  un 503 y un 500 genéricos y el stack se registra sólo en el servidor.
* `MAINTENANCE_SECRET` de `lib/config.js` (ya no figura en `config.missing` ni en
  `/api/health.missing_env`) y de Vercel.

Cómo se verifica: `npm run e2e:surface`
(`tests/e2e/retired-surface.mjs`, 12 comprobaciones, sin secretos ni base de datos) y el
job `surface` de `.github/workflows/e2e-api.yml` en cada push. Comprueba que las 13 rutas
devuelven **404 con y sin clave**, que ninguna respuesta filtra nombres de variables ni
stacks, y que `/api/` anuncia sólo rutas `/api/*`.

---

## 4. Cabeceras de seguridad

Centralizadas en `lib/http.js`; `applyCors()` las fija en cada respuesta de la API y
`siteSecurityHeaders()` se aplica al sitio estático en `server.js`.

| Cabecera | API | Sitio |
| --- | --- | --- |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | igual |
| `Content-Security-Policy` | `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://faxinacalendar-backend.vercel.app; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'` |
| `X-Frame-Options` | `DENY` | `DENY` |
| `X-Content-Type-Options` | `nosniff` | `nosniff` |
| `Referrer-Policy` | `no-referrer` | `no-referrer` |
| `Permissions-Policy` | `geolocation=(), camera=(), microphone=(), payment=(), usb=()` | igual |
| `Cache-Control` | `no-store` | `no-cache` |

Decisiones y sus motivos:

* **Sin `'unsafe-eval'` ni scripts inline.** La aplicación no usa `eval` en ningún sitio.
  Consecuencia práctica para las pruebas: Playwright evalúa funciones serializadas dentro
  de la página, así que `tests/e2e/browser.mjs` abre sus contextos con `bypassCSP: true`.
  Se relaja el contexto de prueba, nunca el sitio publicado.
* **`style-src 'unsafe-inline'`** es necesario porque los colores de los funcionarios se
  pintan como atributos `style="background:<cor>"` desde los datos guardados.
* **`connect-src` incluye el origen de Vercel** para cuando el sitio se sirve desde
  GitHub Pages (otro origen). En Pages no se pueden fijar cabeceras: GitHub no lo
  permite, así que allí la defensa es la propia CSP del origen de la API.
* **`frame-ancestors 'none'` + `X-Frame-Options: DENY`** impiden incrustar la aplicación
  en un iframe (clickjacking). Si algún día el propietario quiere incrustar la agenda
  pública en otra web, se cambia a `frame-ancestors 'self' <origen>` y se retira el DENY.
* TLS: Vercel sirve HTTPS con certificado válido y redirige el puerto 80 con **308**. La
  aplicación no desactiva la validación del certificado en ninguna llamada saliente; la
  única excepción es la cadena de Neon (`ssl: { rejectUnauthorized: false }`), que es el
  modo recomendado por Neon para su pool de conexiones serverless.

Sesión: cookie `HttpOnly; Secure; SameSite=Lax; Path=/` con caducidad explícita, TTL de
480 minutos, token aleatorio de 32 bytes, hash de contraseña scrypt (N=16384, r=8, p=1),
bloqueo tras 5 fallos y límite de 3 intentos por ventana de 15 minutos e IP (último salto
de `X-Forwarded-For`). Rotar la contraseña revoca las sesiones anteriores.

---

## 5. Migraciones

SQL versionado en `migrations/`, bundle en `lib/migrations.generated.js` (se regenera con
`npm run bundle:migrations`) y registro con checksum en `public.schema_migrations`.

| Versión | Contenido | Estado |
| --- | --- | --- |
| `001_core_schema` | Esquema base, RLS, índices | aplicada |
| `002_data_api_grants` | Roles y grants del Data API | aplicada |
| `003_domain_adaptation` | Adaptación al dominio real (clientes, serviços, pendências, disponibilidad, protección de fechas) | aplicada |
| `004_seed_real_data_guards` | Guardas anti-duplicado de la siembra real + auditoría `task.dedupe` | aplicada (127 ms) |
| `005_data_api_safe_views` | 4 vistas públicas + `REVOKE` del SELECT directo + `DROP POLICY public_read` | aplicada (170 ms) |
| `006_service_request_coherence` | Trigger `service_requests_keep_coherent()` | aplicada (137 ms) |

Todas con `checksum_ok: true`. Las migraciones son idempotentes (`CREATE OR REPLACE`,
`DROP … IF EXISTS`, bloques `DO $do$ … IF NOT EXISTS …`): se pueden re-ejecutar sin daño.

---

## 6. Datos reales del propietario

La regla es no borrar ni inventar nada. Estado verificado tras la limpieza completa:

* **4 funcionarios**: Mirna, Melisa, Naty, Tony (activos, con su color).
* **7 clientes**: Vanderlei, Fer, Eliza, Nathalia, Valquíria, Luana, Beth Lehr.
* **6 compromissos** protegidos, uno por día del 14 al 19/12/2026, sin horario confirmado,
  sin responsables atribuidos, sin recurrencia y con título y local privados: la agenda
  pública muestra la etiqueta genérica `Serviço fixo`.
* **9 vínculos** servicio-cliente en `task_clients`.
* **0 filas** en `employee_availability` y `employee_time_off`: la jornada no se conoce,
  y por eso la disponibilidad pública dice `desconhecida` y **no muestra ni una ventana
  libre**. Un hueco sin jornada informada nunca se publica como espacio libre.
* **0 residuos**: ninguna fila `[E2E]-`, `[DEMO]-`, `e2e_admin_*` ni sesión con UA `e2e:%`.
* **1 cuenta administrativa**: `adminfaxina`, sin activar, sin bloqueos.

---

## 7. Mantenimiento: CLI local, nunca HTTP

Las operaciones de administración viven en `scripts/maintenance-cli.js` y se ejecutan con
`DATABASE_URL` en el entorno del operador. No existe ninguna ruta HTTP equivalente.

```bash
export DATABASE_URL=postgres://…        # sólo en el entorno del operador
npm run migrate:status                  # versiones, checksums y pendientes
npm run migrate                         # aplica las pendientes (idempotente)
npm run db:audit                        # tablas, columnas, RLS, políticas y grants
npm run selftest                        # las 13 suítes E2E de servidor
npm run cleanup:test-data               # retira registros [E2E]-/[DEMO]-
node scripts/maintenance-cli.js cleanup          # sin datos de demostración
node scripts/maintenance-cli.js seed-real-data   # siembra real idempotente
node scripts/maintenance-cli.js seed-demo --remove
```

`npm run e2e:api` ejecuta las mismas suítes desde `tests/e2e/api-suites.mjs` (en proceso,
importando `lib/selftest.js`). Sin `DATABASE_URL` reporta **BLOCKED** y no simula nada: en
GitHub Actions necesita el secreto `FAXINA_DATABASE_URL`, que hoy no está configurado, así
que ese job informa BLOCKED en lugar de inventar resultados. Lo que sí corre en cada push
sin secretos es el job `surface` y el E2E de navegador.

`lib/selftest.js` no toca nunca la cuenta real: crea un administrador temporal
`e2e_admin_<tag>_owner`, compara los datos reales antes y después, y no reactiva el
bootstrap del propietario bajo ninguna circunstancia.

---

## 8. Acceso administrativo del propietario

1. Abrir `https://sebastisnzoth.github.io/faxinacalendar/` (o el origen de Vercel).
2. Pulsar **Admin** → **Ativar conta com token**.
3. Pegar el token de activación (entregado por canal privado; empieza por `FXN-`) y
   definir una contraseña fuerte.
4. El token es de **un solo uso** y caduca el `2026-12-15T23:59:59Z`. Al consumirlo,
   `ADMIN_BOOTSTRAP_TOKEN` debe revocarse en Vercel.

Estado actual verificado por `GET /api/admin/status` en producción:
`username: adminfaxina`, `activated: true`, `activated_at: 2026-12-09T20:33:04Z`,
`bootstrap_available: false`, `bootstrap_expires_at: 2026-12-15T23:59:59Z`,
`locked_until: null`. El propietario ya activó la cuenta y consumió el token, así que
`ADMIN_BOOTSTRAP_TOKEN` puede revocarse en Vercel. Ninguna prueba automatizada toca esta
cuenta: los arneses crean administradores temporales en la base efímera y los borran.

Si el token caduca sin usarse: generar uno nuevo, fijar `ADMIN_BOOTSTRAP_TOKEN` y
`ADMIN_BOOTSTRAP_EXPIRES_AT` en Vercel y redesplegar. No hay otra vía de acceso
administrativo, y es deliberado: no existe recuperación por correo ni usuario alternativo.

---

## 9. Controles previos al release

| Control | Prueba | Resultado |
| --- | --- | --- |
| Suítes de servidor (13) | `lib/selftest.js` vía HTTP en los builds `b92c04d`, `76d805c`, `1b1f292` | 98/98 PASS |
| E2E de navegador (30 checks) | run `48363089383` | 30/30 PASS |
| Superficie pública retirada | job `surface`, run `48363663087` | 7/7 PASS (12 checks desde `85fa6c3`) |
| Migraciones | `migrate?v=apply-006-1` | 6 aplicadas, `checksum_ok: true`, 0 errores |
| Datos reales | `s5_cleanup` en `1b1f292` | 7/7 PASS, instantánea real idéntica antes y después |
| Acceso del propietario | `s5_cleanup` + `GET /api/admin/status` | `adminfaxina` intacta, token vigente |
| Disponibilidad desconocida | `s6_availability` + `retired-surface` | 0 ventanas libres, `status=desconhecida` |

Ninguna fase se reinició: los resultados anteriores se conservan y cada corrección se
verificó de nuevo sobre el build afectado.

---

## 10. Acceso privado de Bertha (aplicación de reservas)

La aplicación `https://sebastisnzoth.github.io/faxinacalendar/reservas/` **no usa la cuenta
administrativa**. Su única credencial es `BERTHA_RESERVATION_KEY`:

| Aspecto | Valor |
| --- | --- |
| Dónde vive | Variable de entorno de Vercel, tipo **sensitive**, sólo `production`. No está en el repositorio, ni en `site/`, ni en URLs, ni en el almacenamiento del navegador. |
| Qué abre | `POST /api/reservas/session` → token de 32 bytes; la base guarda únicamente `sha256(token)` en `bertha_sessions`. |
| Cookie | `bertha_session`, `HttpOnly`, `Secure`, `SameSite=None`, `Path=/api/reservas`, 12 h. La página nunca puede leerla. |
| Una vez por sesión | Bertha escribe el código al entrar; las reservas siguientes usan la cookie. Recargar no lo vuelve a pedir. |
| Escritura | Exige cabecera `X-Requested-With: XMLHttpRequest` (si no, 403) y validación estricta del cuerpo. |
| Bloqueo | 3 códigos erróneos en 15 minutos → 429 (`login_attempts`, `username = 'bertha'`). |
| Límite de reservas | 10 por minuto por sesión → 429. |
| Idempotencia | `request_id` (UUID v4) + bloqueo asesor + huella de contenido: reintentos y clics dobles no duplican; huella distinta con el mismo id → 409. |
| Revocación | `GET /api/admin/bertha-sessions` y `DELETE /api/admin/bertha-sessions/:id` (sólo token administrativo). Revocar mata la cookie en el siguiente uso. |
| Aislamiento | La cookie de Bertha recibe 401 en `/api/admin/*`; el token administrativo recibe 401 en `/api/reservas*`. |
| Entrega del código | Canal privado con el propietario (fuera del repositorio y de los informes). Rotación: cambiar la variable en Vercel y redesplegar; las sesiones emitidas siguen vivas hasta su expiración o hasta revocarlas. |

Rutas añadidas por esta aplicación (todas en `backend/index.js`):
`POST|GET /api/reservas/session`, `POST|GET /api/reservas/logout`, `POST /api/reservas`,
`GET /api/admin/bertha-sessions`, `DELETE /api/admin/bertha-sessions/:id`.

Migración `008_bertha_sessions.sql`: crea `bertha_sessions` (RLS activada sin políticas) y
añade a `service_requests` las columnas `origin` (`'admin' | 'bertha'`, con `CHECK`) y
`suggested_employee_ids integer[]`. Es aditiva: no modifica ni borra datos existentes.

**La agenda original no cambia**: ni estética, ni rutas, ni comportamiento. El Service Worker
de reservas tiene alcance `/reservas/`, por lo que la raíz publicada queda fuera.
