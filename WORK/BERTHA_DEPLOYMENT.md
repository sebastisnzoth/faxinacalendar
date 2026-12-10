# Bertha — despliegue y acceso

**PUBLICADO.** Commit definitivo en `main`: **`0059814867c4cdb44d6d1f6f50450772767e519a`** (merge del PR #7; el PR #6 quedó cerrado como superado porque contenía sólo el esqueleto, íntegro dentro del #7). Evidencia posterior al merge commiteada por el workflow en `921bda6` (`WORK/reports/`).

## URLs

| Aplicación | URL |
| --- | --- |
| Reservas de Bertha | `https://sebastisnzoth.github.io/faxinacalendar/reservas/` |
| Agenda original (intacta) | `https://sebastisnzoth.github.io/faxinacalendar/` |
| API | `https://faxinacalendar-backend.vercel.app/api/*` |

Publicación: `pages.yml` publica `site/` en cada push a `main`; Vercel despliega `main` automáticamente (proyecto `prj_QcE5nUviy1FKz0BAvWb6In6ywpb4`, equipo `team_4AqtaRDo0GkMfD6Y1cj7mYA0`).

## Credencial privada de Bertha

- Variable de Vercel **`BERTHA_RESERVATION_KEY`**, tipo *sensitive* (el valor no se puede leer por API), `target: production`, id de configuración `0XO171oWVFnza6k0`. Creada con el conector oficial de Vercel de esta conversación.
- Generada con `crypto.randomBytes(32)` (256 bits). No está en el repositorio, ni en `site/`, ni en URLs, ni en `localStorage`/`sessionStorage`/cookies legibles (verificado en DB05).
- **Entrega privada:** el valor se comunicó al propietario por el canal privado del chat con Arena y no aparece en ningún fichero, log ni informe. Si hace falta rotarla: cambiar la variable en Vercel y redesplegar; las sesiones ya emitidas se pueden revocar con `DELETE /api/admin/bertha-sessions/:id`.
- Flujo para Bertha: abrir la URL → escribir el código una vez → «Nova reserva». El código no se guarda en el teléfono: la sesión vive en una cookie `HttpOnly; Secure; SameSite=None; Path=/api/reservas` con 12 h de vida.

## Migraciones y esquema (Neon `spring-grass-97912889` / `neondb`)

- `migrations/008_bertha_sessions.sql` (aditiva): tabla `bertha_sessions` (RLS activada sin políticas públicas), `service_requests.origin` con `CHECK ('admin','bertha')` e índice, `service_requests.suggested_employee_ids integer[]`, índices por `token_hash` y por sesión activa.
- Se aplica automáticamente al arrancar el backend (`ENSURE_SQL` idempotente + `lib/migrations.generated.js`); la verificación posterior se hace con `GET /api/health` y consultas de sólo lectura.
- Ninguna migración toca datos existentes: los 7 clientes, 4 funcionarios, 6 servicios protegidos y 9 vínculos `task_clients` quedan intactos (T24/B22).

## Verificación posterior al merge (ejecutada)

1. **Vercel**: despliegue de producción `dpl_EnqA3Y2gt2UDJAFAn9sZ2Qi4htJ4`, estado **READY / PROMOTED**, sha `0059814…`, con `BERTHA_RESERVATION_KEY` en el entorno del despliegue (lista de nombres de la API de Vercel; el valor no es legible por ser *sensitive*).
2. **GitHub Pages**: workflow `Publish calendar` (run 48461240677) en verde; `https://sebastisnzoth.github.io/faxinacalendar/reservas/` sirve «Olá, Bertha!» / «Nova reserva» / «Enviar reserva» / «Reserva enviada com sucesso!»; `manifest.webmanifest` y `sw.js` publicados y correctos.
3. **API**: `GET /api/health` → `ok:true`, `database_configured:true`, `missing_env: []`.
4. **Runs de `main` tras el merge**: `E2E local` 48461240616 (suites + Chromium agenda + Bertha, base efímera) **success**; `E2E browser` 48461240749 contra los dos orígenes de producción **success**; `E2E API (Neon)` 48461240643 **success**.
5. **Sin sondas mutantes en producción**: no se escribió ninguna reserva, sesión ni intento de login de prueba en Neon/Vercel. La presencia de la clave se confirma por el entorno del despliegue y por el flujo completo verificado en base efímera; la primera entrada real de Bertha con su código será la comprobación de extremo a extremo.
6. **Agenda original intacta**: la regresión de 30 puntos + DOM + suites corre en verde contra producción en el run 48461240749; estética y comportamiento sin cambios (este PR no toca `site/index.html` ni `site/assets/`).

## Coste

**USD 0.** GitHub Pages y Actions en plan gratuito, Vercel Hobby, Neon free tier; ninguna prueba usó servicios de pago ni dispositivos alquilados.

## Bloqueantes conocidos

- **Interfaz administrativa de sesiones:** deliberadamente no se añadió pantalla nueva al panel (habría cambiado la agenda aprobada). La revocación se hace con el token administrativo vía `GET/DELETE /api/admin/bertha-sessions[/:id]`.
- **Dispositivos físicos Android/iPhone:** no hay hardware en este entorno. La compatibilidad se verificó con emulación etiquetada (B04/B05) y todos los criterios técnicos de instalación (B19/B21/DB15). La instalación real y el «Add to Home Screen» los confirma el propietario al abrir la app en su teléfono.
- **TLS/HTTPS en local:** el control de redirección HTTP→HTTPS de `retired-surface.mjs` queda SKIP en el job local por diseño y se verifica contra producción en el job `e2e-api` (comportamiento previo de la V1.1, no introducido por Bertha).
