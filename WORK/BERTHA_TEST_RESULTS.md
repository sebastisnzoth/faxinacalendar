# Bertha — resultados reales de pruebas

**Run de referencia (todo en verde):** GitHub Actions `local-e2e.yml` run **48454618692** (push a `arena/642e7e72-faxinacalendar`, commit de los arneses Bertha). Informes JSON commiteados en `WORK/reports/`. Capturas reales en `WORK/screenshots/`.

Entorno de las pruebas: aplicación real (`node server.js`) contra **PostgreSQL 18 efímero** con el mismo esquema, migraciones y datos reales que Neon. Producción (Neon/Vercel/Pages) **no se tocó** en ninguna prueba. Los 30 puntos de la agenda original corren en el mismo job (`browser-local.mjs`) y sus suites no se modificaron.

Honestidad del entorno: **no hay dispositivos físicos en este sandbox**. Android 14 (360×800) e iPhone iOS 17 (390×844) son perfiles de **emulación** de Playwright/Chromium headless; cada fila lo indica. La instalación PWA real y el «Add to Home Screen» de un teléfono quedan como verificación del propietario (PENDING físico), con todos los criterios técnicos verificados (B19/B21/DB15).

## Totales del run 48454618692

| Arnés | Informe | Total | PASS | FAIL |
| --- | --- | --- | --- | --- |
| Suites de servidor (`lib/selftest.js`, s1–s8) | `WORK/reports/api-report.json` | 126 | 126 | 0 |
| Superficie pública (cabeceras, rutas retiradas) | `WORK/reports/surface-report.json` | 13 | 12 | 0 (1 SKIP: TLS, que se verifica contra producción en el job `e2e-api`) |
| Agenda en DOM (jsdom) | `WORK/reports/dom-report.json` | 18 | 18 | 0 |
| Agenda en Chromium (30 puntos obligatorios) | `WORK/reports/local-report.json` | 31 | 31 | 0 |
| **Bertha en Chromium** | `WORK/reports/bertha-report.json` | 22 | 22 | 0 |
| **Bertha en DOM (jsdom)** | `WORK/reports/bertha-dom-report.json` | 18 | 18 | 0 |
| `npm run lint` | paso CI | — | limpio | 0 |

## Cobertura T01–T24 (controles obligatorios del encargo)

| # | Control | Ítem del arnés | Modo | Resultado | Evidencia del run |
| --- | --- | --- | --- | --- | --- |
| T01 | La página abre | B01 | Chromium desktop | PASS | «abre en Chromium desktop 1280×900 con "Olá, Bertha!" y formulario de código» · `bertha-01-acesso.png` |
| T02 | Diseño móvil Android | B04 | **emulación** Android 14 | PASS | sin scroll horizontal, botón primario de 60 px · `bertha-02-app-android.png` |
| T03 | Diseño móvil iPhone | B05 | **emulación** iPhone iOS 17 | PASS | sin scroll horizontal · `bertha-03-app-iphone.png` |
| T04 | Acceso autorizado | B03 | Chromium | PASS | «sesión viva tras recargar: el código se pide una sola vez» |
| T05 | Acceso erróneo rechazado | B02 | Chromium | PASS | 401 visible y la app no se abre |
| T06 | Creación de reserva | B08 | Chromium | PASS | request #16 creada y confirmación exacta |
| T07 | Persistencia en PostgreSQL | B08 | Chromium + consulta SQL | PASS | fila con cliente, fecha, horarios, dirección, tipo y sugeridos |
| T08 | Aparece en Pendências | B09 | Chromium + API admin | PASS | «pendência #16 visible para la administración» |
| T09 | Origen Bertha registrado | B08/B10 | SQL `service_requests.origin` + `audit_log` | PASS | `origin='bertha'`, `audit_log actor='bertha' action='request.create'` |
| T10 | Validación de horarios | B07 + DB07/DB08 | Chromium + jsdom | PASS | «posterior ao inicial» y «Informe os dois horários…» sin tocar el servidor |
| T11 | Datos opcionales pendientes | B11 + DB11 | Chromium + SQL | PASS | fecha/horarios `NULL`, `status='novo'`, nada inventado |
| T12 | Doble clic | B12 + DB12 | Chromium + jsdom | PASS | 1 POST y 1 fila pese al doble/triple disparo |
| T13 | Peticiones concurrentes | B13 + s8 (6 vías) | Chromium + servidor | PASS | mismo `id` para dos envíos concurrentes; 1 fila |
| T14 | Reintentos sin duplicar | B14 + DB13 | Chromium + jsdom | PASS | `replayed=true`, mismo `request_id`, 1 fila |
| T15 | Límite de peticiones | B20 + s8 | Chromium + servidor | PASS | 10 aceptadas y la siguiente 429 |
| T16 | Pérdida de conexión | B15 + DB13 | Chromium + jsdom | PASS | aviso sin confirmar, formulario y `request_id` conservados, envío OK al reconectar |
| T17 | Envío por WhatsApp | B16 + DB14 | Chromium + jsdom | PASS | `wa.me/?text=…` con el resumen completo; 0 escrituras |
| T18 | Multi-select de funcionarios | B06 + DB06 | Chromium + jsdom | PASS | Mirna/Melisa/Naty/Tony reales, selección múltiple y vacía |
| T19 | Conversión administrativa | B18 | Chromium + API admin | PASS | request #16 → task #37 con funcionario asignado |
| T20 | Protección de fechas fijas | B18 + suites de agenda | SQL | PASS | los 6 servicios `protected_date` intactos (ids y contador) |
| T21 | Aislamiento de permisos | B17 + s8 | Chromium + servidor | PASS | 401 en ambas direcciones (cookie Bertha ↔ token admin) |
| T22 | Manifest e instalación | B19 + B21 + DB15 | Chromium + jsdom | PASS | nombre/corto/standalone/scope `./`, PNG 192+512, apple-touch-icon 200, SW con scope `/reservas/` y sin `/api/` en caché |
| T23 | Regresión completa de la agenda | job completo (30 puntos + DOM + suites + superficie) | Chromium + jsdom + servidor | PASS | 31/31, 18/18, 126/126 y 12/13 en el mismo run |
| T24 | Integridad de datos existentes | B22 + DB-suites | SQL | PASS | 4 funcionarios activos, 7 clientes, 6 protegidos, 9 vínculos `task_clients`; 0 residuos del arnés |

## Suite de servidor específica: `s8_bertha` (21 controles)

Ejecutada dentro de `api-report.json` (126/126). Cubre: clave configurada, ventana de intentos limpia, 401 sin cookie, banderas de la cookie (HttpOnly/Secure/SameSite=None), `GET /api/reservas/session`, CSRF 403 sin `X-Requested-With`, creación con sesión + origen + auditoría, idempotencia de reintento (`replayed:true`), huella distinta → 409, 6 envíos concurrentes → 1 fila, Bearer 201, 5 cuerpos inválidos → 422, sugeridos guardados y desconocidos → 422, credencial de Bertha 401 en rutas admin, token admin 401 en `/reservas`, 10/min → 429, bloqueo 3×401 → 429, listado y revocación administrativa, conversión a tarea, integridad de datos reales y autolimpieza.

## Historial de ejecución (para auditoría)

| Run | Resultado | Nota |
| --- | --- | --- |
| 48452460398 | failure | Primera versión de los arneses: B02 cayó por la CSP (`waitForFunction` evalúa como cadena) y B08/B11 por la cuota de 10/min dejada llena por las suites de servidor del mismo job. Defectos del arnés, no del producto. |
| 48453179727 | failure | Chromium Bertha 22/22 ya en verde; el arnés DOM aún chocaba con la cuota del paso anterior. |
| **48454618692** | **success** | Todo en verde; informes y capturas commiteados en `WORK/reports/` y `WORK/screenshots/`. |

Runs anteriores de la V1.1 (agenda) siguen en verde y no se tocaron: 48436663715 y 48436663365.
