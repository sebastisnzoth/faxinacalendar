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

### B02 — Chromium no descargable en el sandbox de desarrollo (resuelto por otra vía)

`npx playwright install chromium` falla (`Failed to download Chrome for Testing`): el host
de descarga no es alcanzable desde el entorno de trabajo. **No bloquea la entrega**: las
pruebas de navegador y las capturas reales se ejecutan en GitHub Actions (runners
ubuntu-latest con acceso a Chromium) y las capturas se publican en `WORK/screenshots/`
mediante un workflow con permiso de escritura, de modo que quedan como evidencia verificable
en el repositorio.

Tarea relacionada: `T19`.

### B03 — Suítes de servidor en CI requieren `FAXINA_DATABASE_URL` (sin cambiar desde V1.0)

El job `api` de `.github/workflows/e2e-api.yml` informa **BLOCKED** porque las suítes de
servidor leen y escriben en Neon y el secreto no está configurado en el repositorio. No se
traslada la cadena de producción a un runner público sin decisión explícita del propietario.
Las suítes se ejecutan donde exista `DATABASE_URL` (`npm run selftest`) y su cobertura se
registra en `V11_TEST_RESULTS.json` con el build y el modo de ejecución reales.

## Cerrados

*(ninguno todavía en V1.1)*
