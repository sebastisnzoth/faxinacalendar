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

### 2026-12-09 — interfaz V1.1 terminada + arneses de prueba reales

**Interfaz (commit `9e27152`)**

* `site/index.html`, `app.css` (1224→1231 líneas), `calendar.js`, `admin.js` (2429 líneas),
  `app.js`, `dates.js`, `api.js` reescritos/patcheados para la agenda semanal V1.1 con
  5 módulos (Agenda, Funcionários, Clientes, Pendências, Configurações), 4 indicadores
  clicables, cartões de servicio con atribución directa, separación de clientes y
  pendências agendables.
* Verificación estática cruzada: todos los `id`/`class`/`data-*` que usan las pruebas y el
  propio código existen en el DOM real; todos los `api.<método>` usados están definidos en
  `api.js`; imports/exports de los 7 módulos sin huecos; `eslint` en 0 errores.

**Dos defectos reales encontrados al escribir las pruebas (corregidos, no simulados)**

1. `lib/repo.js indicators()` — el indicador «Horários livres confirmados» consultaba
   `employee_availability.date`, **columna que no existe** (la tabla guarda jornada semanal:
   `weekday` + `valid_from`/`valid_until`), y comparaba con `EXTRACT(ISODOW …)` cuando el
   sistema usa 0=domingo…6=sábado (`services.weekdayOf`, CHECK 0..6 de la migración 003).
   En producción habría devuelto **500** en `GET /api/admin/indicators`. Ahora: `DOW`,
   respeto de `valid_from`/`valid_until`, sólo funcionarios activos y folga de día inteiro
   anula la jornada. Verificado por la suíte `s7_v11`.
2. `lib/repo.js updateTask()` — `touchesSchedule` incluía `client_ids !== undefined`, así que
   la ventana «Editar serviço» de la V1.1 (que reenvía los vínculos existentes con la nueva
   selección múltiple) habría exigido `confirm_unlock` para **cualquier** edición de un
   compromiso protegido 🔒, incluido cambiar sólo el título. Ahora se compara el conjunto de
   vínculos: reenviar los mismos no es alteración de agenda (200), cambiar quién es atendido
   sí lo es (423). Verificado por `s7_v11`.

**Arnés de pruebas (nuevo)**

* `tests/e2e/prepare-local.mjs` — prepara una base **efímera**: roles `anonymous`/
  `authenticated`, 6 migraciones, datos reales idempotentes (`seedRealData`) y cuenta
  administrativa temporal activada. No usa secretos del repositorio.
* `tests/e2e/browser-local.mjs` — los **30 puntos obligatorios** en Chromium real contra
  `node server.js` + base efímera: login, apertura directa de la agenda semanal, 6 servicios
  reales 14–19/12/2026, atribución individual/múltiple/cambio/retiro, persistencia en la base,
  actualización inmediata de interfaz e indicadores, consulta de la equipo sin sesión, filtros
  por funcionario y «Sem responsável», vistas día/semana(lun–dom)/mes(42 celdas), edición de
  horario, 423 en fecha protegida, atribución en fecha protegida **sin** desbloqueo, conflictos
  de horario, pendência sin fecha → agendada, disponibilidad confirmada vs desconocida,
  privacidad de clientes y direcciones, escritura anónima rechazada, responsive 360×800 /
  390×844 / 768×1024 / 1440×900 y conservación de los datos reales (sin duplicados ni residuos).
  Capturas reales en `WORK/screenshots/` e informe en `tests/e2e/artifacts/local-report.json`.
* `lib/selftest.js` — suíte **`s7_v11`** (9 pruebas) y registro en `SUITES` +
  `tests/e2e/api-suites.mjs` (con guardia contra suítes nuevas no listadas).
* `tests/e2e/report-comment.mjs` — anotaciones, comentario de PR y resumen a partir de los
  informes reales.
* `.github/workflows/local-e2e.yml` — PostgreSQL 18 efímero (contenedor de servicio), secretos
  generados por ejecución, `prepare-local`, `server.js`, suítes de servidor, pruebas de
  navegador, artefactos, commit de capturas como evidencia (`[skip ci]`) y puerta final de
  resultado.
* `tests/e2e/browser.mjs` (producción, sólo lectura) actualizado a la V1.1: identidad
  «Agenda de Faxinas», «Selecione seu nome» con los 4 funcionarios reales y filtro por chip
  comparado con la API, y los 5 módulos administrativos presentes pero cerrados sin sesión.
* `site/assets/js/admin.js` — `data-request-id` en las filas de pendências (accesibilidad,
  automatización y depuración).
* `site/assets/css/app.css` — `.pill--idle` (estado «Verificando…») y `.chip` a 44 px de alvo
  táctil.
* `package.json` 1.0.0 → **1.1.0** (+ `package-lock.json`), scripts `e2e:prepare` y
  `e2e:browser-local`.

**Pendiente**: ejecutar los arneses en Actions (en el sandbox no hay PostgreSQL ni Chromium),
publicar (PR → merge → Pages → Vercel), verificar ambas URLs y etiquetar `v1.1.0`.

---

## Sesión 2026-12-09 (noche) — la V1.1 se ejecuta DE VERDAD en local: base efímera real, 104/104 y frontend real en DOM

### 1. PostgreSQL 18 efímero dentro del sandbox (B03 cerrado con ejecución real, no con promesas)

Hasta ahora las suites de servidor sólo podían correr en CI: el sandbox no tiene binarios de
PostgreSQL y Neon no es alcanzable desde aquí. Se resolvió instalando `embedded-postgres`
(PyPI, 18.6.3) en `/tmp/pgenv` y creando el cluster `/tmp/pgdata`:

- rol `faxina` (LOGIN CREATEROLE CREATEDB) + base `faxina_e2e`;
- `DATABASE_URL=postgres://faxina:…@127.0.0.1:5432/faxina_e2e` con `DATABASE_SSL=off`
  (sólo válido para hosts en bucle local: `lib/db.js` ignora ese flag con cualquier host remoto);
- aplicación real servida con `node server.js` en `http://localhost:3000`.

Ninguna prueba tocó Neon ni Vercel. Los datos sembrados son los reales del propietario
(4 funcionários, 7 clientes, 6 compromissos fixos 14–19/12/2026, 9 vínculos) más una cuenta
administrativa temporal activada (`e2e_owner_local`) con contraseña efímera.

### 2. `tests/e2e/baseline-core.sql` — por qué una base nueva no podía migrarse

`migrations/001_core_schema.sql` **endurece** `employees`, `tasks` y `assignments`, pero no las
crea: Neon ya las tenía cuando el repositorio se adaptó al negocio real. En una base vacía, 001
falla con `42P01 relation "public.employees" does not exist`.

`baseline-core.sql` reconstruye ese núcleo previo (id bigint sin secuencia, horario obligatorio,
`assignments` con ON DELETE CASCADE, PK compuesta) con `CREATE TABLE IF NOT EXISTS`, y
`prepare-local.mjs` lo aplica antes de `migrate.run()`. Es sólo para la base efímera: no entra en
la cadena versionada (los checksums de 001…007 siguen siendo verificables) y nunca se ejecuta
contra producción.

### 3. Tres defectos REALES encontrados al ejecutar (no al escribir) las pruebas

1. **`repo.splitTask()` no gravaba los vínculos del servicio nuevo.** Insertaba `tasks.client_id`
   pero olvidaba `task_clients`, así que el cliente separado desaparecía de la navegación por
   cliente y del cartão agrupado aunque la API respondiera `moved_client_ids` correctos.
   Detectado por `s7_v11` ("o serviço novo tem 1 vínculo: esperado=1 obtenido=0"). Corregido con
   `replaceTaskClients(client, newId, wanted)`.
2. **La cadena de migraciones no era reproducible en RLS.** 002 crea las políticas y 003/005
   protegen el resto, pero ninguna ejecuta `ALTER TABLE … ENABLE ROW LEVEL SECURITY` sobre
   `employees`, `tasks` y `assignments`: en Neon figura activo porque se habilitó fuera de la
   cadena. Una base construida sólo con las migraciones quedaba con las políticas inertes
   (`s4_security`: "tablas sin RLS: assignments, employees, tasks"). Se agregó
   **`migrations/007_core_rls_reproducibility.sql`** (idempotente, sin `FORCE ROW LEVEL
   SECURITY`, sin tocar datos) que activa el RLS de las tres tablas y retira las políticas
   heredadas de 002, igual que hace 005: el acceso público va por las vistas seguras `public_*`.
   Producción ya tenía ese estado; ahora también lo tiene cualquiera que reconstruya la base.
3. **`auth.bootstrap` podía sobrescribir una contraseña ya definida.** El rechazo de "un solo uso"
   exigía `password_hash && bootstrap_used_at`; una cuenta aprovisionada por otra vía (la cuenta
   temporal de pruebas, o cualquier aprovisionamiento futuro) aceptaba el token y cambiaba la
   contraseña en silencio con HTTP 200. Ahora basta `password_hash` para devolver 409
   (`already_activated` en los detalles). Efecto colateral corregido de paso: la suíte dejaba la
   cuenta temporal con otra contraseña y rompía el login del arnés siguiente.

### 4. Portabilidad de los arneses (una base efímera no se llama como Neon)

- `prepare-local.mjs`: los bloques `DO` no aceptan parámetros de enlace (`bind message supplies 1
  parameters…`) → SQL estático; y crear un rol con CREATEROLE **no** otorga membresía, así que se
  hace `GRANT anonymous, authenticated TO <operador>` (en Neon el rol de la aplicación ya es
  miembro de todos). Sin eso, `SET ROLE anonymous` de `s4_security` fallaba con 42501.
- `lib/selftest.js`: el rol de la aplicación se lee del entorno (`current_user` antes del
  `SET ROLE`) en vez de suponer `neondb_owner`; y las cuentas administrativas legítimas se derivan
  de `ADMIN_USER` + la sembrada por 002 (`adminfaxina`) en vez de exigir exactamente 1. Cualquier
  otra cuenta sigue siendo residuo y falla.
- `retired-surface.mjs`: el control TLS se registra **OMITIDO con su motivo** cuando BASE es
  `http://localhost` (nunca como PASS) y corre contra producción en el job `surface`; el usuario
  administrativo esperado sale de `ADMIN_USER`; y la identidad de la raíz ahora es la V1.1
  ("Agenda de Faxinas" + `#calendario`), no el nombre del panel V0.

### 5. Nuevo arnés: `tests/e2e/dom-local.mjs` — el frontend real, sin Chromium

Chromium sigue sin poder descargarse en el sandbox, pero eso ya no impide verificar la interfaz:
el arnés carga `site/index.html` en un DOM real (jsdom) e importa los módulos verdaderos del sitio
(`app.js` → `api.js`, `auth.js`, `calendar.js`, `admin.js`, `dom.js`, `dates.js`) contra la
aplicación en marcha y la base efímera. No hay mocks: cada assert sale de lo que el código pintó
después de hablar con la API real, y las pruebas que escriben (atribuir, registrar pendência,
agendar) borran lo suyo al final.

Límite declarado sin rodeos: jsdom no tiene motor de layout, así que **no** verifica CSS aplicado,
áreas táctiles ni viewports, y **no** produce capturas. Eso sigue viniendo de Playwright +
Chromium en GitHub Actions (`browser-local.mjs`, 30 puntos obligatorios + `WORK/screenshots/`).

### 6. Resultados reales de esta sesión (informes en `tests/e2e/artifacts/`)

| Arnés | Resultado |
| --- | --- |
| `api-suites.mjs` (14 suites de servidor, incluida `s7_v11`) | **104/104 PASS**, 0 fail, 0 blocked |
| `retired-surface.mjs` (superficie pública) | **11 PASS + 1 OMITIDO** (TLS: sólo contra https) |
| `dom-local.mjs` (frontend real en DOM) | **18/18 PASS** |
| `browser-local.mjs` (Playwright + Chromium, 30 puntos + capturas) | **PENDIENTE de Actions** (Chromium imposible en el sandbox) |

Puntos obligatorios del cliente con evidencia local ya: 1, 2, 3, 4, 6, 7, 9, 13, 14, 17, 18, 20,
21, 22, 23, 24, 25 y 30. Los que siguen pendientes del navegador real: 5, 8, 10, 11, 12, 15, 16,
19 y los cuatro responsivos (26–29).

### 7. Calidad del repositorio

`eslint.config.mjs` deja de vivir en `/tmp` y entra en el repo (con `sourceType: module` para
`.mjs`), junto a `eslint` y `jsdom` como devDependencies y el script `npm run lint`
(**exit 0** sobre `lib`, `backend`, `site`, `scripts` y `tests`). Los cuatro workflows validan
con `js-yaml` y todos los arneses con `node --check`.

### 8. Pendiente inmediato

Publicar: commit + push de la rama, PR con la evidencia, ejecución real de `local-e2e.yml`
(Chromium + capturas) y de las suites contra producción, despliegue de Pages y Vercel, y etiqueta
`v1.1.0` sólo si los controles críticos pasan.

---

## Sesión 2026-12-09 (madrugada): la primera ejecución real en CI y lo que enseñó

`724d41c` se publicó como **PR #2** y por fin corrió Chromium de verdad en GitHub Actions
(run `48416621283` de `local-e2e.yml`). Preparación, servidor, superficie y DOM (jsdom)
pasaron; el paso de navegador dio **27/30** y las suites de servidor **100/104**. Ninguno de
esos fallos era imaginario: se diagnosticó uno por uno con las anotaciones y el comentario
del PR (los artefactos de Actions viven en un host de blob que el sandbox no puede alcanzar).

### 1. Dos fallos de servidor que eran del workflow, no del código

- `s1_public`: el job exportaba `ALLOWED_ORIGINS` sólo con `localhost`, así que el CORS real
  no permitía `https://sebastisnzoth.github.io` y el preflight `OPTIONS` no devolvía los
  métodos. **Arreglo:** el job usa los mismos orígenes que producción (Pages + Vercel) más el
  origen local del runner. La prueba verifica el CORS de verdad, no una lista recortada.
- `s2_auth_b`: faltaba `ADMIN_BOOTSTRAP_EXPIRES_AT`, y la suite exige que el token de
  activación tenga plazo vigente. **Arreglo:** el paso de secretos efímeros lo genera a
  +7 días, sin tocar el acceso del propietario.

### 2. Tres fallos del arnés de navegador (y un defecto REAL que destaparon)

- **08** — `sessionStorage` sobrevive a la navegación, así que la "segunda sesión" entraba
  sola en la administración y `#login-senha` nunca aparecía. Ahora `login()` distingue los
  dos casos y el control limpia `sessionStorage` antes de volver a entrar: la recarga es una
  sesión nueva de verdad, que es lo que el control afirma.
- **19** — el arnés creaba el servicio A y comprobaba que el solapado B era rechazado (409)…
  y por tanto B nunca existía: al reprogramar A no había conflicto que mostrar. Ahora B se
  graba con `ignore_conflicts=true` (el solapamiento real existe) y se verifica las dos
  caras: el 409 con `details.conflicts` y que la excepción explícita *"Reprogramar mesmo
  assim"* guarda 15:30–17:30.
- **21** — la ventana de conversión no se cerraba y el arnés sólo decía "timeout". Se
  reprodujo el flujo completo en jsdom (DOM real + API real + base efímera) y allí **sí**
  funcionaba, lo que acotó el problema a la interacción: el clic caía mientras la caja de
  huecos libres se repintaba y `.modal .chip` era ambiguo entre los chips de huecos y los de
  responsables. Ahora se espera a que la consulta de jornadas termine, el chip se busca sólo
  dentro del grupo `role="group"` y se comprueba `aria-pressed="true"`; el cierre se espera
  a la vez que el aviso de la ventana y se registra la respuesta HTTP real del `convert`.
  Si vuelve a fallar, la anotación dirá el mensaje del servidor en vez de un timeout mudo.

**Defecto real de la interfaz encontrado al mirar ese modal:** `field()` envolvía *siempre* el
control en un `<label>`. Con un grupo de botones —el selector de funcionarios— el `<label>`
sin `for` adopta el primer elemento rotulable descendente, o sea **el primer funcionario**, y
cualquier toque en el texto del campo ("Funcionários responsáveis" o la dica "Obrigatórios
quando o horário está confirmado.") lo marca o desmarca solo. En el móvil ese texto está justo
donde va el pulgar. `field()` ahora sólo usa `<label>` cuando el control es un único elemento
rotulable; con grupos usa `<div class="field">` (el CSS ya se apoya en la clase). El mismo
defecto afectaba al selector de clientes y a la lista de atribución. `dom-local.mjs` D17 lo
comprueba estructuralmente y el control 21 de Chromium lo ejercita.

### 3. Las suites contra producción: puerta de versión, no rojo falso

`e2e-api.yml` (job `surface`) y `e2e.yml` (Playwright) fallaron porque **producción todavía
sirve V1.0** mientras los arneses ya exigen la superficie V1.1. Eso no es un defecto del
código: es el orden natural del despliegue. Ambos arneses comparan ahora `/api/health.version`
con `package.json`: si producción va por detrás, los controles de la superficie nueva se
registran **OMITIDOS/BLOCKED con su motivo** y los independientes de la versión (rutas
retiradas, cabeceras, índice de endpoints, agenda real, TLS) siguen corriendo de verdad.
Ni rojo falso (culpar al código de un deploy pendiente) ni verde falso (dar por verificada
una interfaz que no está servida). Tras el deploy las versiones coinciden y todo se evalúa.

### 4. Reejecución local después de los arreglos

| Arnés | Resultado |
| --- | --- |
| `prepare-local.mjs` | exit 0 (7 migraciones, datos reales, cuenta temporal) |
| `api-suites.mjs` | **104/104 PASS**, exit 0 |
| `retired-surface.mjs` | **12 PASS + 1 OMITIDO** (TLS local), 13 controles, exit 0 |
| `dom-local.mjs` | **18/18 PASS**, exit 0 |
| `report-comment.mjs` | "0 checks de navegador, 18 de DOM, 13 de superficie, 104 de servidor, **0 fallo(s)**" |

`npm run lint` exit 0; los tres workflows validan con `js-yaml`.

### 5. Pendiente inmediato

Push de estos arreglos → ver `local-e2e.yml` en verde (30/30 + 104/104 + 18/18 + 12+1) →
merge del PR #2 → redesplegar Pages y Vercel → reejecutar `browser.mjs` y
`retired-surface.mjs` **contra producción** (ahora con las versiones coincidiendo) → etiqueta
`v1.1.0` sólo si los controles críticos pasan.

### 6. Las capturas de CI (ya en el repo) confirmaron los tres diagnósticos… y añadieron un cuarto

El paso de capturas del run de *push* subió `WORK/screenshots/` al repositorio, incluidas las
tres del fallo (`fail-08/19/21-desktop.png`). Verlas cerró el círculo:

* **fail-08**: la administración abierta con la sesión anterior y sin formulario de login →
  `sessionStorage` sobrevivía a la navegación. El control 08 ahora limpia la sesión: la
  recarga es una sesión nueva de verdad.
* **fail-19**: la agenda **sin ninguna ventana** → el guardado había tenido éxito porque no
  existía el servicio solapado (el 409 lo impedía crear). Sin conflicto no hay aviso que
  mostrar: el arnés se contradecía solo. Corregido grabando el solapamiento con
  `ignore_conflicts` y verificando también la excepción explícita.
* **fail-21**: la ventana de conversión con los cuatro responsables **sin marcar** y el error
  422 «Com horário confirmado é preciso informar ao menos um funcionário responsável.» → la
  selección no llegó a registrarse; de ahí las esperas deterministas, el selector acotado al
  grupo `role="group"`, el `aria-pressed` verificado y el diagnóstico del servidor.

**Cuarto defecto, real y de CSS:** el atributo `hidden` viene de la hoja del navegador y
cualquier `display` de autor le gana. Con `.btn { display:inline-flex }`, `.panel`, `.grid` e
`.indicators` en `display`, en Chromium quedaban dibujados los módulos cerrados apilados bajo
el abierto, la caja de conflictos vacía, el marco de indicadores sin sesión y —lo peor— los
botones destructivos «Manter mesmo assim» / «Reprogramar mesmo assim» **siempre visibles**,
incluso junto al 422 de fail-21. Arreglo de una línea: `[hidden] { display: none !important; }`,
más aserciones de CSS aplicado (getClientRects / isVisible) en los controles 2, 10 y 19 del
arnés de navegador: lo que el CSS dibuja se verifica con el CSS aplicado, no con atributos.

### 7. Segunda ronda de CI (22b2146): el CSS ya se verifica, y dos errores de navegación del arnés

`e2e.yml` y `e2e-api.yml` pasaron en verde con la puerta de versión (producción en V1.0 →
controles de superficie nueva OMITIDOS con motivo, nada inventado). En `local-e2e` cayeron
sólo dos controles, y otra vez las capturas del run de push dijeron exactamente qué:

* **02** — mi aserción de "módulos dibujados a la vez" contaba el cuerpo interno de la agenda
  (`div.panel[data-agenda-body]`, sin id), que vive DENTRO del panel abierto y siempre se
  dibuja. La aserción ahora mira sólo `.panel[role="tabpanel"]` (los cinco módulos).
* **21** — la captura muestra la conversión **ya hecha** (servicio `[E2E]-… agendar pela
  interface` el martes 22/12, ventana cerrada): el timeout era de `gotoAdminDate`, que
  esperaba que el texto `[data-period]` contuviera la fecha pedida… imposible en vista
  Semana, donde ese texto es el rango lunes→domingo. Ahora la espera acepta también las
  celdas pintadas con `data-date`, válidas en Día, Semana y Mes.

### 8. Activación administrativa atómica (punto 9 del encargo)

El UPDATE de `repo.bootstrapAdmin` no era condicional: dos activaciones simultáneas pasaban
ambas la comprobación previa (las dos leen `password_hash NULL`) y las dos grababan —la
última gagnaba y el token servía dos veces. Ahora el UPDATE lleva `AND password_hash IS
NULL` dentro de la transacción: la segunda solicitud queda bloqueada por el candado de la
fila y, al reevaluarse el WHERE tras el COMMIT de la primera, obtiene cero filas → 409
`already_activated` (404 sólo si la cuenta no existe).

Prueba nueva en `s2_auth_b`, ejecutada de verdad sobre la base efímera: **8 activaciones
simultáneas → 1 ganadora + 7×409**, un solo hash scrypt, una sola contraseña válida, una sola
entrada de auditoría; y una ráfaga HTTP de 4 `POST /api/auth/bootstrap` sobre la cuenta ya
activada → 4×409. La cuenta del propietario no se toca en ninguna prueba (aislamiento ya
verificado por el ciclo de un solo uso). Con esto las suítes de servidor quedan en
**105/105 PASS**.

### 9. Merge, publicación y verificación de producción (puntos 12–14)

Con los 30 checks de navegador en verde en Chromium real (run 48432884711: 30/30, más
105/105 servidor, 18/18 DOM y superficie 12 PASS + 1 omitido por TLS) y la activación
atómica verificada, el PR #2 se fusionó en `main` como `c486c78`.

* **GitHub Pages**: run 48433146640 `success`; `site/` publicado. Verificado en vivo:
  `app.css` servido contiene la regla `[hidden] { display: none !important; }` y la
  cabecera V1.1.
* **Vercel**: despliegue automático `dpl_ESGMbsjvZULah2VDioQKdBmaCsiv` sobre `c486c78`,
  estado **READY/PROMOTED** en producción. Verificado en vivo: `GET /api/health` →
  `version 1.1.0`, `missing_env []`; `GET /api/calendar?from=2026-12-14&to=2026-12-19` →
  los **6 servicios fijos protegidos** (ids 86,87,88,89,91,93) sin horarios inventados y
  los **4 funcionarios reales** (Melisa, Mirna, Naty, Tony); `GET /api/admin/status` →
  cuenta `activated: true` a las 2026-12-09T20:33:04Z (el propietario consumió el token;
  ninguna prueba lo toca) y `bootstrap_available: false`. Recomendación operativa:
  revocar `ADMIN_BOOTSTRAP_TOKEN` en Vercel ahora que está consumido.
* **Integridad de la migración 007 en Neon (punto 10)**: sigue **BLOCKED** con causa
  honesta —el sandbox no alcanza el TLS de Neon y el job `e2e-api` no tiene el secreto
  `FAXINA_DATABASE_URL`—; la evidencia equivalente se obtuvo sobre la base efímera
  sembrada en estado roto (RLS desactivado, políticas heredadas, 007 deshecho): tras
  `npm run migrate` dos veces, RLS verdadero, 0 políticas heredadas y los datos reales
  intactos (instantáneas /tmp/snapA.json y /tmp/snapB.json). El paso manual pendiente del
  operador es `npm run migrate` con `DATABASE_URL` en su entorno (DEPLOYMENT.md §7).

### 10. Ronda post-merge en main: dos carreras y cinco premisas caducas

El push a `main` ejecuta lo que la puerta de versión omitía en el PR, y encontró tres
defectos reales, corregidos aquí sin relajar ninguna aserción:

1. **`D-check18-race` (arnés)**: el check 18 de `browser-local.mjs` leía los responsables
   con la agenda aún en esqueleto de carga. La captura `fail-18-desktop.png` del run
   48433146655 lo prueba: toast «Responsáveis salvos: Tony.» y grelha en skeleton. Ahora
   el check usa `saveAssign()`, que espera a que la agenda repinte celdas.
2. **`D-reload-drop` (producto)**: `loadPublic()`/`load()` descartaban en silencio cualquier
   petición lanzada durante una recarga en curso (elegir funcionario y cambiar de fecha
   encadenados). Ambos cargadores registran ahora `reloadWanted` y recargan en el `finally`.
3. **`D-legacy-suite-stale` (arnés)**: cinco premisas de la suite V1.0 de 64 checks contra
   producción quedaron desfasadas con la interfaz V1.1 (wording «serviço(s)»/«Nenhum serviço
   nesta data.», marca `[data-unassigned]` del aviso sin responsables, chip «Todos» sin
   `.chip__dot`, y el texto 🔒 del modal público). Actualizadas a la wording V1.1 manteniendo
   la exigencia: contador exacto, aviso presente y modal anunciando la fecha protegida.

Pipeline local con las correcciones: servidor **105/105**, DOM **18/18**, superficie
**12 PASS + 1 omitido (TLS)**. La verificación en Chromium real y contra producción la
aportan los runs de CI del PR de corrección.

El primer PR de corrección (run 48434524178) dejó la suite de producción en **31/32**:
sólo quedaba una premisa caduca más, la (6): al limpiar el filtro de funcionarios el chip
activo pasa a ser «Todos» —V1.0 no tenía ese chip y la aserción esperaba cero chips
activos—. Ahora se exige exactamente la semántica V1.1: ningún chip de funcionario activo
y el chip «Todos» activo. `local-e2e` del mismo PR: **success** (check 18 estable).

### 11. Cierre: producción verificada y etiqueta v1.1.0

Con el PR #3 fusionado (`cf5d486`, y `4f2c948` con las capturas del run), los cuatro
workflows del push a `main` quedaron en verde: `local-e2e` (30/30 Chromium + 105/105
servidor + 18/18 DOM + superficie 12+1), `e2e-api` (BLOCKED honesto, sin secreto),
`Publish calendar` (Pages) y —lo que la puerta de versión llevaba dos rondas
posponiendo— `e2e.yml` con **total=64 pass=64 fail=0 blocked=0** contra los **dos**
orígenes de producción ya en V1.1.

Vercel promocionó `dpl_7FhiRDyHissS9zodKaTWCvoqmi75` (cf5d486) y
`dpl_FjV2Zn6t2GUZJS7YszbNx4DFWhtX` (4f2c948), ambas **READY/PROMOTED**; `GET
/api/health` sigue en `1.1.0` y la agenda pública conserva los 6 servicios protegidos y
los 4 funcionarios. La cuenta del propietario quedó activada por el propio propietario
(2026-12-09T20:33:04Z, token consumido, `bootstrap_available: false`): ninguna prueba la
tocó jamás. Pendiente operativo único, documentado en DEPLOYMENT.md §7–§8: aplicar
`npm run migrate` en Neon desde el entorno del operador (el sandbox no alcanza su TLS y
el job `e2e-api` carece del secreto) y revocar `ADMIN_BOOTSTRAP_TOKEN` en Vercel.

Etiqueta `v1.1.0` sobre el commit desplegado; este documento y
`WORK/V11_TEST_RESULTS.json` quedan como informe final.
