# V1.1 — Bloqueos

Un bloqueo es algo que impide completar una tarea y no se puede resolver con código.
Las dificultades técnicas resolubles no se listan aquí: se diagnostican, se corrigen y se
registran en `V11_PROGRESS.md`.

## Abiertos

### B01 — Duda de negocio: qué significa «clientes anuales» (NO bloquea el desarrollo)

Moreno indica que los 6 clientes fijos son «anuales» y que sus fechas no se pueden mover,
pero no está confirmado si eso significa:

* (a) un servicio por año en esa fecha concreta (14–19/12 de cada año), o
* (b) un contrato anual con frecuencia semanal/mensual dentro del año, o
* (c) fechas fijas de 2026 que se renegocian cada año.

**Decisión aplicada**: la recurrencia queda **preparada pero sin activar**. Los 6 servicios
reales conservan `recurrence = NULL` y `recurrence_confirmed = false`, con `protected_date =
true` (no se pueden mover sin confirmación explícita). La interfaz expone la frecuencia en
una sección avanzada desplegable para cuando Moreno confirme el significado. No se inventa
ninguna frecuencia: activarla sin confirmación crearía decenas de compromisos falsos en la
agenda.

Tarea relacionada: `T17`.

## Cerrados

### B02 — Chromium no descargable en el sandbox de desarrollo → CERRADO

`npx playwright install chromium` falla en el entorno de trabajo (`Failed to download Chrome
for Testing`): el host de descarga no es alcanzable. **Resuelto por otra vía**: las pruebas
de navegador se ejecutan en GitHub Actions (`.github/workflows/local-e2e.yml`, runners
ubuntu-latest con Chromium real) y las capturas se guardan en `WORK/screenshots/` dentro del
propio repositorio, con `permissions: contents: write` y un commit `[skip ci]`.

Evidencia: run de Actions + `WORK/screenshots/*.png` + `tests/e2e/artifacts/local-report.json`.

**Complemento local (2026-12-09):** la imposibilidad de descargar Chromium ya no deja la
interfaz sin verificar. `tests/e2e/dom-local.mjs` ejecuta los módulos reales del sitio
(`app.js`, `calendar.js`, `admin.js`, `auth.js`, `api.js`) en un DOM real (jsdom) contra la
aplicación en marcha y la base efímera: **18/18 PASS**. Límite declarado: jsdom no tiene motor
de layout, así que no verifica CSS aplicado, áreas táctiles ni viewports, y no produce capturas —
eso sigue viniendo de Playwright + Chromium en Actions.

### B03 — Suítes de servidor sin `DATABASE_URL` en CI → CERRADO

El job `api` de `.github/workflows/e2e-api.yml` seguía en BLOCKED: las suítes leen y escriben
en Neon, el secreto `FAXINA_DATABASE_URL` no está configurado y la cadena de producción no se
puede leer ni escribir desde este entorno (`gh secret list` → HTTP 403 *Resource not accessible by
integration*; Neon inalcanzable desde el sandbox). **Resuelto sin tocar producción**:
`.github/workflows/local-e2e.yml` levanta un **PostgreSQL 18 efímero** (contenedor de servicio
del runner), aplica el mismo esquema y las mismas 6 migraciones, siembra los mismos datos reales
(4 funcionarios, 7 clientes, 6 servicios fijos protegidos, 9 vínculos) y ejecuta ahí las 14
suítes de servidor —incluida la nueva `s7_v11`— más la aplicación real (`node server.js`) y las
pruebas de navegador. La cuenta administrativa es temporal (`e2e_owner_local`, contraseña
generada en cada ejecución) y la base se descarta al terminar el job.

El job `api` contra Neon sigue existiendo y sigue requiriendo el secreto: si el propietario lo
configura, las mismas suítes se ejecutan contra producción. Nada se simula: lo que no se pudo
ejecutar se registró como BLOCKED hasta esta vía alternativa.

**Actualización (2026-12-09): las suítes ya se ejecutaron de verdad, también en local.** Se
instaló un PostgreSQL 18.6 efímero dentro del sandbox (`embedded-postgres`, cluster
`/tmp/pgdata`, base `faxina_e2e`, rol `faxina`) y se sirvió la aplicación real con
`node server.js` en `http://localhost:3000`. Resultado: **104/104 PASS** en las 14 suítes de
servidor (incluida `s7_v11`), **11 PASS + 1 OMITIDO** en la superficie pública (el control
TLS sólo es verificable contra un origen https) y **18/18 PASS** en el DOM real. Producción
(Neon y Vercel) no se tocó en ninguna de estas corridas.

Esa ejecución local destapó tres defectos reales que ya están corregidos y documentados en
`V11_PROGRESS.md`: `repo.splitTask()` no gravaba los vínculos del servicio nuevo, la cadena de
migraciones no activaba el RLS de `employees`/`tasks`/`assignments` (nueva migración 007,
idempotente) y `auth.bootstrap` podía sobrescribir una contraseña ya definida.

### B04 — Artefactos y capturas de Actions no descargables desde el sandbox → CERRADO

Para diagnosticar los 3 fallos del paso de navegador (run `48416621283`) hacía falta ver las
capturas `fail-08/19/21-desktop.png` del artefacto `v11-local-e2e-2`. `gh api .../artifacts/<id>/zip`
redirige a `productionresultssa19.blob.core.windows.net`, un host fuera de la lista de salida
permitida: la descarga no llega a empezar. **Resuelto por otra vía**: el diagnóstico salió de
`gh api .../check-runs/<job_id>/annotations` (mensajes y *call logs* de Playwright) y del
comentario que `report-comment.mjs` publica en el PR, más la reproducción del mismo flujo en
jsdom contra la aplicación real (`dom-debug4.mjs`, temporal, ya borrado), que acotó el fallo a
la interacción y no a la lógica. Como consecuencia se endureció el arnés: ningún control puede
ya terminar en un timeout mudo — o la ventana se cierra, o se informa el aviso que la propia
interfaz mostró y la respuesta HTTP real del servidor.

Límite que sigue en pie: desde el sandbox no se puede descargar ningún artefacto de Actions ni
leer los logs completos de un job; sólo anotaciones, comentarios de PR y estados de checks.
