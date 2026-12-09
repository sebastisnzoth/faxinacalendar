# AGENTS.md — Guía para agentes y desarrolladores

Este documento define cómo trabajar sobre **Faxina Calendar** sin romper el sistema.
Está pensado para agentes de IA y para humanos que retomen el proyecto.

## 1. Identidad del proyecto

| Ítem | Valor |
| --- | --- |
| Nombre | Faxina Calendar V1.0 |
| Idioma de interfaz | `pt-BR` (todos los mensajes de cara al usuario) |
| Zona horaria | `America/Sao_Paulo` |
| Frontend público | https://sebastisnzoth.github.io/faxinacalendar/ |
| Backend (API serverless) | https://faxinacalendar-backend.vercel.app |
| Base de datos | Neon PostgreSQL 18 — proyecto `spring-grass-97912889`, branch `br-gentle-waterfall-bfrxt96p`, db `neondb` |
| Presupuesto | USD 0 (Hobby/free en todos los servicios) |

## 2. Departamentos

| Departamento | Responsabilidad | Archivos |
| --- | --- | --- |
| **MASTER** | Coordinación, alcance, presupuesto, entrega | `README.md`, `ROADMAP.md`, `CHANGELOG.md` |
| **FRONTEND** | UI Mobile First, calendario público, panel admin | `site/**` |
| **BACKEND** | API HTTP, auth, validación, orquestación | `backend/index.js`, `lib/{http,auth,validate,repo,migrate,selftest}.js`, `server.js` |
| **DATABASE** | Esquema, migraciones versionadas, RLS, permisos | `migrations/*.sql`, `lib/db.js`, `scripts/bundle-migrations.js`, `DATABASE_SCHEMA.md` |
| **SENTINEL** | Seguridad, secretos, endurecimiento, aprobación previa al deploy | `SECURITY.md`, `lib/security.js`, `.env.example` |
| **QA** | Pruebas E2E reales (API + navegador) y reporte | `lib/selftest.js`, `tests/e2e/**`, `TEST_REPORT.md` |
| **DEVOPS** | Vercel, GitHub Pages, Actions, variables de entorno | `DEPLOYMENT.md`, `.github/workflows/**`, `package.json` |

## 3. Reglas inviolables

1. **No reiniciar desde cero.** El proyecto se recupera y continúa; el punto de
   restauración es el tag `recovery-pre-v1.0`.
2. **Nada de SQLite.** PostgreSQL/Neon es la única fuente de verdad. No reintroducir
   `better-sqlite3`, archivos `*.db`, ni código de persistencia local.
3. **Ningún secreto en el repositorio ni en el frontend estático.** `DATABASE_URL`,
   `SESSION_PEPPER` y `ADMIN_BOOTSTRAP_TOKEN` viven solo en Vercel. GitHub Pages sirve
   únicamente HTML/CSS/JS sin credenciales.
4. **Autenticación real, nunca simulada.** No hay "login de mentira" en el cliente:
   toda verificación ocurre en el backend contra `admin_users` (scrypt) y `sessions`.
5. **Escritura anónima prohibida.** Las rutas `/api/admin/**` y `/api/auth/**`
   (excepto `bootstrap`/`login`) exigen token de sesión. RLS y `REVOKE` son la segunda
   barrera en la base de datos.
6. **Privacidad del cliente.** `tasks.location` puede contener direcciones privadas.
   Solo se expone en la API pública cuando `location_public = true`. `description` y
   `notes` nunca se exponen públicamente.
7. **Idioma pt-BR en la UI**, con errores accionables y sin filtrar internals.
8. **No inventar resultados.** Cada prueba se ejecuta o se marca `BLOCKED` con la causa.
9. **No tocar otros proyectos** (`UGO`, `GestorOnline`, `faxina`/FloriClean en Vercel).

## 4. Flujo de trabajo

```
rama de trabajo  →  commits  →  deploy Vercel (backend)  →  suites E2E  →  merge a main  →  GitHub Pages  →  tag
```

* La rama de sesión actual es `arena/642e7e72-faxinacalendar`, bifurcada de `a780773`.
* `main` publica el frontend en GitHub Pages a través de `.github/workflows/pages.yml`.
* Vercel construye el backend desde cualquier rama; el alias de producción apunta a
  `faxinacalendar-backend.vercel.app`.

## 5. Comandos útiles

```bash
npm install                 # única dependencia de runtime: pg
npm run bundle:migrations   # obligatorio tras editar migrations/*.sql
npm start                   # servidor local en :3000 (sirve site/ + /api + /srv)
npm run e2e:browser         # Playwright contra las URLs públicas
FAXINA_MAINTENANCE_KEY=... npm run e2e:api   # suítes de servidor por HTTPS
```

### Migraciones

`lib/migrations.generated.js` es el bundle que viaja con el despliegue. Se regenera con
`npm run bundle:migrations` y su checksum se valida en runtime: si editas un `.sql` y no
regeneras el bundle, `npm run migrate:status` reportará `checksum_match: false`.

Las migraciones deben ser **idempotentes**: Neon ya tenía tablas con columnas `IDENTITY`
previas, por lo que `001_core_schema.sql` usa bloques `DO $do$ … IF NOT EXISTS …` antes
de alterar columnas.

### Mantenimiento: CLI local, nunca HTTP

Durante la recuperación del proyecto existió un bloque temporal `/srv/maintenance/*`
(migraciones, auditoría, siembras, selftest y una ruta de diagnóstico que devolvía el
stack real de un error). **Se retiró antes del release**, junto con `/debug/boot` de
`server.js` y el secreto `MAINTENANCE_SECRET` de Vercel: la única superficie expuesta es
`/api/*`, y la suíte `s4_security_b` verifica que todas esas rutas devuelvan `404`.

Las mismas operaciones quedan en `scripts/maintenance-cli.js`, que ejecuta el operador
desde su máquina con `DATABASE_URL` en el entorno:

```bash
npm run migrate          # aplica migraciones pendientes (idempotente)
npm run migrate:status   # versiones, checksums y pendientes
npm run db:audit         # tablas, columnas, RLS, políticas y grants
npm run selftest         # las 13 suítes E2E contra la API pública
npm run cleanup:test-data  # retira registros [E2E]-/[DEMO]- (nunca datos reales)
```

Regla: ninguna herramienta de operación vuelve a exponerse por HTTP en producción.

## 6. Convenciones de código

* Node >= 22, CommonJS en el backend (`require`), ES modules solo en `tests/e2e/*.mjs`.
* Frontend sin build ni dependencias: JS vanilla en `site/assets/js/*.js`.
* **Nunca** usar `innerHTML` con datos. `site/assets/js/dom.js` expone `el()` que asigna
  `textContent`; eso es la defensa XSS del cliente.
* SQL siempre parametrizado (`$1`, `$2`…). Prohibido concatenar strings en consultas.
* Errores HTTP con `HttpError(status, messagePtBr, details)` de `lib/http.js`.
* Validación de entrada centralizada en `lib/validate.js` (devuelve 422 con mensajes pt-BR).
* Respuestas JSON con `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` y
  `Referrer-Policy: no-referrer`.

## 7. Verificación mínima antes de declarar "listo"

1. `GET /api/health` → 200 con `database_configured: true` y `missing_env: []`.
2. `npm run migrate:status` → migraciones aplicadas y checksums coincidentes.
3. Las 13 suítes en PASS (`npm run selftest`): `s1_public`, `s2_auth_a`, `s2_auth_b`,
   `s3_crud_a`…`s3_crud_d`, `s4_security`, `s4_security_b`, `s6_clients`,
   `s6_availability`, `s6_protected` y, siempre al final, `s5_cleanup`.
4. Escritura como admin → lectura anónima en `/api/calendar` (multi-dispositivo).
5. Sin datos de prueba residuales (`[E2E]`, `[DEMO]`, cuentas `e2e_admin_*`, sesiones
   `e2e:%`) y con los datos reales intactos: 4 funcionarios, 7 clientes, 6 serviços
   protegidos de 14 a 19/12/2026 y sus 9 vínculos.
6. `GET /api/admin/status` → `activated: false` y `bootstrap_available: true` hasta que
   el propietario active su cuenta.

## 8. Bloqueos conocidos

Ver `BLOCKERS.md`. Resumen: el sandbox de desarrollo no tiene Chromium ni salida a la CDN
de Playwright, por lo que las pruebas de navegador real se ejecutan en GitHub Actions
(`.github/workflows/e2e.yml`) una vez que la rama está en `main`.
