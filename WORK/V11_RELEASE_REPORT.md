# V1.1 — Informe de entrega (borrador en construcción)

> Este archivo se completa al cierre de la entrega con datos verificados. Mientras tanto
> contiene la estructura y los datos ya confirmados.

## 1. URLs definitivas

| Componente | URL | Estado |
| --- | --- | --- |
| Aplicación (GitHub Pages) | https://sebastisnzoth.github.io/faxinacalendar/ | pendiente de publicar V1.1 |
| API / origen del backend (Vercel) | https://faxinacalendar-backend.vercel.app/ | pendiente de publicar V1.1 |

## 2. Estado administrativo

* Propietario: `adminfaxina`.
* Activación con token de arranque disponible (`ADMIN_BOOTSTRAP_TOKEN` en Vercel, expira
  `2026-12-15T23:59:59Z`). **No activada todavía**: `activated = false`.
* El token no se publica en este informe ni en ningún archivo del repositorio.

## 3. Estado real de Neon (pendiente de re-verificar tras la publicación)

* Proyecto `spring-grass-97912889`, base `neondb`, PostgreSQL 18.7, zona horaria
  `America/Sao_Paulo`.
* Contadores antes de V1.1: 4 funcionarios activos, 7 clientes, 6 servicios fijos
  protegidos, 9 vínculos servicio-cliente, 2 asignaciones, 0 disponibilidades, 0 ausencias,
  0 residuos de prueba.
* Migraciones aplicadas: 001–006.

## 4. Pruebas

Se documentan en `V11_TEST_RESULTS.json` con el run real de GitHub Actions.

## 5. Capturas reales

Se publican en `WORK/screenshots/` generadas por el workflow de pruebas de navegador en
Chromium real (el sandbox de desarrollo no puede descargar Chromium; ver `V11_BLOCKERS.md`,
B02).

## 6. Costos reales

0 USD. GitHub Pages, GitHub Actions (plan gratuito) y Vercel Hobby sin cargos; Neon free.
