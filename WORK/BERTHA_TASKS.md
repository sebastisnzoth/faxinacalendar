# Bertha — aplicación de reservas: tareas y estado

Rama de trabajo: `arena/642e7e72-faxinacalendar` · Base: `main` · Fecha de este informe: 2026-12-08
Evidencia completa: [`WORK/BERTHA_TEST_RESULTS.md`](BERTHA_TEST_RESULTS.md) y despliegue: [`WORK/BERTHA_DEPLOYMENT.md`](BERTHA_DEPLOYMENT.md)
Informes JSON reales de las ejecuciones: `WORK/reports/*.json` (los commite el workflow `local-e2e.yml`).

Leyenda: **PASS** ejecutado y verificado · **FAIL** ejecutado y roto · **BLOCKED** imposible con los medios autorizados · **PENDING** por ejecutar.

## 1. Experiencia pedida por el dueño

| Requisito | Estado | Evidencia |
| --- | --- | --- |
| Pantalla inicial «Olá, Bertha!» + «Nova reserva» | PASS | DB01 (jsdom) y B01 (Chromium): texto exacto; captura `WORK/screenshots/bertha-01-acesso.png` |
| Campos: Nome do cliente, Data da faxina, Horário inicial, Horário final, Endereço, Tipo de faxina, Responsáveis sugeridos, Observações | PASS | DB02: los ocho campos con su etiqueta y tipo (`date`, `time`, select, textarea) |
| Tipo de faxina = Fixo ou Extra | PASS | DB03: exactamente dos opciones, `Extra` y `Cliente fixo` |
| Botón primario verde «Enviar reserva» | PASS | B04: botón de 60 px de alto en emulación Android; captura `bertha-02-app-android.png` |
| Botón secundario «Enviar pelo WhatsApp» | PASS | B16/DB14: abre `wa.me/?text=…` con el resumen y **no escribe nada** en la base |
| Confirmación «Reserva enviada com sucesso!» | PASS | B08/DB09 + captura `bertha-04-sucesso.png` |
| Permitir otra reserva inmediatamente | PASS | DB10: «Fazer outra reserva» deja el formulario vacío al instante |
| Datos faltantes quedan pendientes de confirmación | PASS | B11/DB11: fecha y horarios `NULL`, `status = 'novo'`, detalle «data a confirmar» |
| Sin funciones administrativas en la pantalla | PASS | DB04: ni botones ni llamadas a `/api/admin`; B17: 401 con la cookie de Bertha |

## 2. Acceso privado de Bertha

| Requisito | Estado | Evidencia |
| --- | --- | --- |
| El código se escribe una vez por sesión válida | PASS | B03: tras recargar no vuelve a pedirlo (cookie de sesión de 12 h) |
| Mecanismo restringido, revocable y seguro | PASS | `bertha_sessions` con `sha256(token)`; `GET/DELETE /api/admin/bertha-sessions[/:id]`; suite s8_bertha (revocación) |
| Credencial errónea rechazada | PASS | B02/DB05: 401 «Código de acesso inválido.» y la app no se abre |
| Sin reutilizar la cuenta administrativa | PASS | B17: el token admin recibe 401 en `/api/reservas` y la cookie de Bertha 401 en `/api/admin/*` |
| Secreto fuera de URL, repositorio, estáticos y almacenamiento inseguro | PASS | DB05: `localStorage`/`sessionStorage`/`document.cookie` vacíos; grep del repositorio sin el valor; variable Vercel tipo *sensitive* |
| `BERTHA_RESERVATION_KEY` configurada en Vercel | PASS | Creada con el conector de Vercel (`type: sensitive`, `target: production`, id `0XO171oWVFnza6k0`) |
| Entrega privada al dueño | PASS | Canal privado del chat con el propietario; nunca impresa en informes ni logs |
| Bloqueo de abuso de la credencial | PASS | s8_bertha: 3 fallos en 15 min → 429 (`login_attempts`, `username='bertha'`) |

## 3. Responsables sugeridos

| Requisito | Estado | Evidencia |
| --- | --- | --- |
| Consulta de funcionarios activos reales | PASS | B06/DB06: Mirna, Melisa, Naty y Tony (ids reales de `employees` con `active = true`) |
| Multi-selección simple | PASS | B06/DB06: checkboxes con chip visible; se marcan y desmarcan varios |
| Selección vacía permitida | PASS | B08/DB11 sin responsables → la reserva se crea igual |
| Sugerencias, nunca asignaciones confirmadas | PASS | s8_bertha + B18: se guarda en `suggested_employee_ids` y en las notas; `employees` de la tarea sigue vacío hasta que el administrador convierte |

## 4. Integración con Neon y el flujo administrativo

| Requisito | Estado | Evidencia |
| --- | --- | --- |
| Reutiliza `service_requests` y el flujo existente | PASS | Migración 008 aditiva (`origin`, `suggested_employee_ids`, `bertha_sessions`) |
| Guarda id único, cliente, fecha, horarios, dirección, tipo, sugeridos, notas, origen Bertha, fecha de creación y estado pendiente | PASS | B08/DB09: fila con `origin='bertha'`, `status='novo'`, `description='Reserva recebida de Bertha — …'` |
| Aparece en Pendências | PASS | B09: listado `/api/admin/requests?status=novo` la muestra (pendência #16 en el run real) |
| El administrador convierte y asigna | PASS | B18: `POST /api/admin/requests/:id/convert` → 201 y `status='agendado'` con `converted_task_id` |
| Nunca modifica servicios fijos, disponibilidad ni fechas protegidas | PASS | B18/DB-suites: los 6 servicios con `protected_date` quedan idénticos (ids y contador) |

## 5. Seguridad

| Control | Estado | Evidencia |
| --- | --- | --- |
| Autenticación independiente de Bertha | PASS | s8_bertha: sesión propia, cookie `bertha_session` HttpOnly/Secure/SameSite=None, `Path=/api/reservas` |
| Rechazo de credenciales erróneas | PASS | s8_bertha + B02 + DB05 |
| Código de Bertha inútil en rutas administrativas | PASS | s8_bertha + B17 |
| Validación estricta del cuerpo | PASS | s8_bertha (5 casos 422) + DB07/DB08 (validación previa en el navegador) |
| Límites de abuso | PASS | s8_bertha: 3 códigos/15 min → 429; 10 reservas/min → 429; B20 lo reproduce en el navegador |
| Protección de datos privados | PASS | `siteSecurityHeaders`, CSP `script-src 'self'`, CORS con credenciales sólo a orígenes permitidos |
| Idempotencia (reintentos, concurrencia, respuestas perdidas) | PASS | s8_bertha (6 concurrentes → 1 fila; huella distinta → 409) + B12/B13/B14 + DB12/DB13 |
| Formulario conservado ante fallo de red | PASS | B15/DB13: datos y `request_id` conservados; confirmación sólo tras commit real |
| Registro correcto del origen Bertha | PASS | B10: `audit_log actor='bertha' action='request.create'` |
| CORS y CSP | PASS | s1_public (suite de servidor) + B21 (la CSP del sitio es real y se respeta) |
| Sin secretos en ficheros públicos | PASS | grep del árbol + DB05; el icono/manifest/sw no contienen credenciales |
| No se debilitó seguridad para pasar pruebas | PASS | Los 429/401/403/409 siguen activos; los arneses sólo esperan ventanas limpias y limpian su propio residuo |

## 6. PWA

| Requisito | Estado | Evidencia |
| --- | --- | --- |
| Instalable desde el navegador | PASS (criterios) / PENDING (dispositivo físico) | B19/B21 + DB15: manifest válido, SW con fetch handler, iconos 192/512 y apple-touch-icon; la instalación real en un teléfono la verifica el dueño al abrirla |
| Nombre «Faxina Reservas», corto «Reservas» | PASS | B19/DB15 |
| `standalone` | PASS | B19/DB15 |
| PNG 192×192 y 512×512 | PASS | B19/DB15: `icon-192.png`, `icon-512.png` servidos `image/png` |
| Apple Touch Icon | PASS | B19/DB15: `icon-180.png` 200 |
| Scope limitado a `/reservas/` | PASS | B21: `scope` termina en `/reservas/`; el SW nunca intercepta `/api/` ni la raíz |
| Service Worker sólo si es necesario | PASS | Añadido porque los navegadores móviles exigen fetch handler para instalar; sólo guarda la casca pública |
| Sin caché de datos privados ni credenciales | PASS | B21: la caché `reservas-v1` no contiene ninguna URL de `/api/`; la cookie es HttpOnly |
| Compatibilidad Android e iPhone | PASS (emulación) / PENDING (físico) | B04 Android 14 360×800 y B05 iPhone iOS 17 390×844, ambos etiquetados como emulación |

## 7. Pruebas y publicación

| Tarea | Estado | Evidencia |
| --- | --- | --- |
| Suites de servidor (incluida `s8_bertha`) | PASS | `WORK/reports/api-report.json`: 126/126 |
| DOM agenda (18) y DOM Bertha (18) | PASS | `WORK/reports/dom-report.json` y `bertha-dom-report.json` |
| Chromium agenda (30 puntos + preflight) | PASS | `WORK/reports/local-report.json`: 31/31 |
| Chromium Bertha (B01–B22 ↔ T01–T24) | PASS | `WORK/reports/bertha-report.json`: 22/22 |
| Lint | PASS | `npm run lint` limpio en local y en CI |
| Workflows existentes | PASS | Runs de GitHub Actions en verde (ver BERTHA_TEST_RESULTS.md) |
| Sincronizar con `main` y publicar | PASS | PR #7 mergeado en `0059814`; PR #6 cerrado como superado; Pages (run 48461240677), Vercel `dpl_EnqA3Y2gt2UDJAFAn9sZ2Qi4htJ4` READY/PROMOTED y runs de `main` 48461240616/48461240749/48461240643 en verde |
| Dispositivos físicos Android/iPhone | BLOCKED (sin hardware en este entorno) | El dueño verificará la instalación real; las capturas de emulación quedan en `WORK/screenshots/` |
