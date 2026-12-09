# V1.1 — Registro de progreso

Registro persistente y continuo. Cada entrada indica qué se hizo, con qué evidencia y qué
queda pendiente. No se reinician fases terminadas.

## Punto de partida

* `main` = `f326bc6` (V1.0 publicada y verificada: surface 12/12, navegador 60/60, 98/98
  suítes de servidor, migraciones 001–006 aplicadas).
* Rama de trabajo: `arena/642e7e72-faxinacalendar`, con el mismo contenido que `main` y
  avanzada a `f326bc6`. El entorno de ejecución trabaja sobre una única rama de sesión,
  así que **esa rama es la rama de desarrollo de V1.1**; no se crea ni se cambia a otra.
* Presupuesto: 0 USD. Sin dependencias pagas. Sin reconstruir la aplicación: se reutilizan
  autenticación, API, esquema de Neon, migraciones y suítes de prueba existentes.

## Restricciones del entorno que condicionan la ejecución

1. **Sin navegador local**: la descarga de Chromium de Playwright está bloqueada en el
   sandbox (`Failed to download Chrome for Testing`). Las pruebas de navegador y las
   capturas reales se ejecutan en GitHub Actions, que sí puede instalar Chromium.
2. **Sin ruta de red directa a Neon ni a Vercel desde el sandbox**: las consultas a
   producción se hacen a través del proxy de páginas del entorno; las suítes de servidor
   que necesitan `DATABASE_URL` se ejecutan en proceso donde exista la cadena.
3. `.git` puede aparecer reiniciado entre sesiones: se resincroniza con
   `git fetch origin <rama> && git reset --hard origin/<rama>`.

## Bitácora

### 2026-12-09 — arranque de V1.1

* Resincronizado el repositorio local (estaba en `a780773`, *shallow*): `git fetch
  --unshallow`, `reset --hard origin/arena/642e7e72-faxinacalendar`, avance *fast-forward*
  a `origin/main` (`f326bc6`). Diff de contenido entre la rama y `main`: vacío.
* `npm install` (node_modules ausente tras el reinicio del sandbox).
* Creados `WORK/V11_TASKS.json`, `WORK/V11_PROGRESS.md`, `WORK/V11_BLOCKERS.md`,
  `WORK/V11_TEST_RESULTS.json`, `WORK/V11_RELEASE_REPORT.md`.
* Intento de Playwright local: `npm install --no-save playwright` OK, `playwright install
  chromium` **falló** (descarga bloqueada). Se documenta como restricción, no como bloqueo
  del proyecto: las pruebas de navegador corren en Actions.
* Lectura del estado actual para reutilizar en lugar de reescribir:
  * `site/index.html` (181 líneas), `site/assets/js/app.js` (402), `admin.js` (1703),
    `calendar.js` (349), `api.js` (153), `dates.js` (159), `dom.js` (178),
    `site/assets/css/app.css` (809).
  * `backend/index.js` (548) — todas las rutas existentes.
  * `lib/repo.js` — `overview()`, `listTasks()`, `updateTask()`.
* **Hallazgo importante (requisito 5)**: en `lib/repo.js`, `updateTask()` calcula
  `touchesSchedule` con `date`, `start_time`, `end_time`, `time_confirmed`, `recurrence`,
  `recurrence_confirmed`, `client_id`, `client_ids` y `status`. **`employee_ids` no está en
  esa lista**, así que asignar o retirar responsables de un servicio con fecha protegida
  ya no exige `confirm_unlock`. Se verificará con prueba real (T05) en lugar de darlo por
  supuesto.
* **Regla existente a respetar**: `updateTask()` devuelve 422 `Informe ao menos um
  funcionário responsável.` si se dejan cero responsables en un servicio con
  `time_confirmed = true`. Los 6 servicios reales tienen `time_confirmed = false`, así que
  se les puede asignar y retirar responsables libremente.
* API ya disponible y reutilizable para la V1.1: `POST/PATCH /api/admin/tasks` con
  `employee_ids` y `client_ids`, `POST /api/admin/requests/:id/convert`,
  `GET /api/admin/availability-grid`, `GET /api/admin/conflicts`, `GET /api/calendar`
  con `employee_id`, `GET /api/employees`.
