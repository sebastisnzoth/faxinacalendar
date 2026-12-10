# Bertha — despliegue y acceso

Estado al cierre de este informe: **código completo y probado en la rama `arena/642e7e72-faxinacalendar`; publicación en curso** (merge a `main` → GitHub Pages + Vercel). Este fichero se actualiza con el commit definitivo y los ids de despliegue en cuanto el merge termina.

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

## Verificación posterior al merge (lista de control)

1. `GET https://faxinacalendar-backend.vercel.app/api/health` → `ok:true` y `missing_env: []`.
2. `GET …/reservas/` desde GitHub Pages → 200 con «Olá, Bertha!»; manifest e iconos 200 (`image/png`).
3. `POST …/api/reservas/session` con clave errónea → 401; con la clave real → 200 + cookie.
4. Una reserva de prueba aparece en Pendências del administrador con origen Bertha (y se borra o se convierte, según decida el dueño).
5. Vercel: despliegue de producción `READY` con el sha del merge (lista de despliegues del proyecto).
6. GitHub Pages: rama/acción `pages.yml` en verde y contenido servido con el sha nuevo.
7. Agenda original: `https://sebastisnzoth.github.io/faxinacalendar/` sin cambios de estética ni comportamiento (regresión 31/31 en el run previo al merge).

## Coste

**USD 0.** GitHub Pages y Actions en plan gratuito, Vercel Hobby, Neon free tier; ninguna prueba usó servicios de pago ni dispositivos alquilados.

## Bloqueantes conocidos

- **Dispositivos físicos Android/iPhone:** no hay hardware en este entorno. La compatibilidad se verificó con emulación etiquetada (B04/B05) y todos los criterios técnicos de instalación (B19/B21/DB15). La instalación real y el «Add to Home Screen» los confirma el propietario al abrir la app en su teléfono.
- **TLS/HTTPS en local:** el control de redirección HTTP→HTTPS de `retired-surface.mjs` queda SKIP en el job local por diseño y se verifica contra producción en el job `e2e-api` (comportamiento previo de la V1.1, no introducido por Bertha).
