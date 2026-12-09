// V1.1 — Pruebas de navegador REAL (Playwright/Chromium) contra una instancia
// local de la aplicación conectada a una base de datos EFÍMERA con el mismo
// esquema, las mismas migraciones y los mismos datos reales que Neon.
//
// Cubre los 30 puntos obligatorios del cliente: inicio de sesión, apertura directa
// de la agenda, los 6 servicios reales, atribución individual/múltiple/cambio/retiro,
// persistencia, actualización inmediata, consulta independiente de la equipo,
// filtros, vistas día/semana/mes, edición de horario, fechas protegidas, conflictos,
// pendências y su conversión, disponibilidad confirmada vs desconocida, privacidad
// de clientes, bloqueo de escritura anónima, responsive y conservación de datos.
//
// La base efímera se descarta al terminar: producción (Neon) nunca se toca.
// Resultados reales en tests/e2e/artifacts/local-report.json y capturas en
// WORK/screenshots/ (se publican en el repositorio como evidencia).

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
const SHOTS = path.resolve('WORK/screenshots');
fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

function argValue(flag, fallback = null) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const BASE = (argValue('--base') || process.env.E2E_BASE || 'http://localhost:3000').replace(/\/$/, '');
const USER = process.env.E2E_ADMIN_USER || '';
const PASS = process.env.E2E_ADMIN_PASSWORD || '';
const ONLY = (argValue('--only') || '').split(',').map((x) => x.trim()).filter(Boolean);

/* Datos reales del negocio, los mismos que siembra prepare-local.mjs. */
const REAL_WEEK = { from: '2026-12-14', to: '2026-12-20' }; // segunda a domingo
const REAL_DAY = '2026-12-14';
const REAL_SERVICES = 6;
const CLIENT_NAMES = ['Vanderlei', 'Fer', 'Eliza', 'Nathalia', 'Valquíria', 'Luana', 'Beth Lehr'];
const EMPLOYEE_NAMES = ['Mirna', 'Melisa', 'Naty', 'Tony'];
const TAG = `L${Date.now().toString(36).slice(-5).toUpperCase()}`;
const PREFIX = `[E2E]-${TAG}`;

/*
 * Las cuatro resoluciones que el cliente pidió verificar, con perfiles de emulación
 * coherentes (táctil, UA móvil, densidad). No son dispositivos físicos: cada resultado
 * se etiqueta con `mode` para que el informe distinga emulación de hardware real.
 */
const VIEWPORTS = {
  android: {
    viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    label: 'Android 14 · 360×800',
  },
  iphone: {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    label: 'iPhone iOS 17.5 · 390×844',
  },
  tablet: {
    viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    label: 'iPadOS 17.5 · 768×1024',
  },
  desktop: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, label: 'Escritorio · 1440×900' },
};
const MODE = 'emulacao (Playwright + Chromium headless) + base de dados efímera';

const results = [];
const shots = [];

function record(n, requirement, status, detail = null, error = null, screenshot = null) {
  results.push({ n, requirement, status, detail, error, screenshot, mode: MODE, at: new Date().toISOString() });
  const icon = status === 'PASS' ? '✔' : status === 'FAIL' ? '✘' : '⊘';
  console.log(`${icon} [${String(n).padStart(2, '0')}] ${requirement}${detail ? ` — ${detail}` : ''}${error ? ` — ERRO: ${error}` : ''}`);
}

async function shot(page, name) {
  const file = path.join(SHOTS, name);
  await page.screenshot({ path: file, fullPage: true });
  shots.push(`WORK/screenshots/${name}`);
  return `WORK/screenshots/${name}`;
}

/* ------------------------------------------------------------------ arnés */

async function newContext(browser, device = 'desktop') {
  const options = VIEWPORTS[device] || VIEWPORTS.desktop;
  const context = await browser.newContext({
    ...options, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', bypassCSP: true,
  });
  const page = await context.newPage();
  const actual = page.viewportSize();
  if (!actual || actual.width !== options.viewport.width) {
    throw new Error(`emulación no aplicada en ${device}: ${JSON.stringify(actual)}`);
  }
  return { context, page };
}

async function gotoApp(page) {
  await page.goto(`${BASE}/?cb=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('.topbar', { timeout: 20000 });
}

async function login(page, { expectAdmin = true } = {}) {
  await gotoApp(page);
  /*
   * Con una sesión vigente (sessionStorage del mismo contexto) la aplicación entra sola en
   * la administración y #btn-admin queda oculto: esperar #login-senha ahí sería un timeout
   * seguro. Se distingue los dos casos en vez de suponer que siempre hay que rellenar el
   * formulario. Las pruebas que necesitan un login NUEVO limpian sessionStorage antes.
   */
  const adminVisible = await page.locator('#view-admin:not([hidden])').count();
  if (!adminVisible) {
    const needsForm = await page.locator('#login-senha').count();
    if (!needsForm) await page.click('#btn-admin');
    await page.waitForSelector('#login-senha', { timeout: 15000 });
    await page.fill('#login-usuario', USER);
    await page.fill('#login-senha', PASS);
    await page.click('#view-login button[type="submit"]');
  }
  if (!expectAdmin) return;
  await page.waitForSelector('#view-admin:not([hidden])', { timeout: 20000 });
  await page.waitForSelector('#panel-agenda:not([hidden]) [data-agenda-body]', { timeout: 20000 });
}

/** Espera a que la agenda administrativa termine de pintar el período pedido. */
async function gotoAdminDate(page, iso) {
  await page.fill('#agenda-data', iso);
  await page.waitForFunction(
    (wanted) => {
      /*
       * El texto del período sólo contiene la fecha pedida en vista Día (en Semana muestra
       * el rango lunes→domingo y en Mes el mes completo): se compara también contra las
       * celdas pintadas, que sí llevan data-date en las tres vistas. Esperar sólo el texto
       * dejaba la Semana colgada 20 s aunque el servicio ya estuviera creado
       * (run 48421745283, control 21, visible en su captura).
       */
      const period = document.querySelector('#panel-agenda [data-period]');
      if (period && period.textContent.includes(wanted)) return true;
      const body = document.querySelector('#panel-agenda [data-agenda-body]');
      return Boolean(body && body.querySelector(`[data-date="${wanted}"]`));
    },
    iso,
    { timeout: 20000 },
  );
  await page.waitForSelector('#panel-agenda [data-agenda-body] .week, #panel-agenda [data-agenda-body] .svc, #panel-agenda [data-agenda-body] [data-empty]', { timeout: 20000 });
  // La carga es asíncrona: esperar a que el resumen diga cuántos servicios hay.
  await page.waitForSelector('#panel-agenda [data-count]', { timeout: 20000 });
}

async function setMode(page, mode) {
  await page.click(`#panel-agenda .seg__btn[data-view="${mode}"]`);
  await page.waitForSelector('#panel-agenda [data-count]', { timeout: 20000 });
  await page.waitForFunction(
    (wanted) => Boolean(document.querySelector(`#panel-agenda .seg__btn[data-view="${wanted}"].is-active`)),
    mode,
    { timeout: 15000 },
  );
}

async function setGroup(page, group) {
  await page.click(`#panel-agenda .seg__btn[data-group="${group}"]`);
  await page.waitForSelector('#panel-agenda [data-count]', { timeout: 20000 });
}

function cardOf(page, dateIso) {
  return page.locator(`#panel-agenda .week__day[data-date="${dateIso}"] .svc`).first();
}

/**
 * Registra las respuestas reales de la API que interesan a un control.
 * La evidencia de un fallo viene del servidor, no de una suposición del arnés.
 */
function watchApi(page, pattern) {
  const seen = [];
  page.on('response', (res) => {
    if (!pattern.test(res.url())) return;
    const entry = { url: res.url().replace(/^https?:\/\/[^/]+/, ''), status: res.status(), body: null };
    seen.push(entry);
    res.text().then((t) => { entry.body = (t || '').slice(0, 300); }).catch(() => {});
  });
  return seen;
}

/** Estado visible de la ventana modal: título, aviso mostrado y si el envío sigue en curso. */
async function modalState(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('#modal-root .modal');
    if (!modal) return { abierta: false };
    const visible = (node) => Boolean(node && node.getClientRects().length);
    const alert = [...modal.querySelectorAll('.alert')].find(visible);
    const submits = [...modal.querySelectorAll('button[type="submit"]')];
    return {
      abierta: true,
      titulo: (modal.querySelector('.modal__title')?.textContent || '').trim(),
      aviso: alert ? alert.textContent.replace(/\s+/g, ' ').trim().slice(0, 240) : null,
      enviando: submits.length > 0 && submits.every((b) => b.disabled),
      texto: modal.textContent.replace(/\s+/g, ' ').trim().slice(0, 240),
    };
  });
}

/**
 * Después de enviar un formulario la ventana debe cerrarse SOLA. Si el servidor rechaza
 * algo, la ventana queda abierta mostrando el motivo: se espera las dos cosas a la vez
 * para que un rechazo no se disfrace de timeout sin diagnóstico.
 */
async function expectModalClosed(page, { timeout = 20000, accion = 'enviar el formulario' } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await modalState(page);
    if (!last.abierta) return;
    if (last.aviso) throw new Error(`al ${accion} la interfaz mostró: "${last.aviso}"`);
    await page.waitForTimeout(150);
  }
  throw new Error(`al ${accion} la ventana "${last?.titulo}" siguió abierta ${timeout} ms (enviando=${last?.enviando}) · contenido: "${last?.texto}"`);
}

async function openAssign(page, dateIso) {
  await cardOf(page, dateIso).locator('[data-action="assign"]').click();
  await page.waitForSelector('.modal .assign-list', { timeout: 15000 });
}

async function setAssignees(page, names) {
  // Estado final explícito: marca los pedidos y desmarca el resto.
  for (const name of EMPLOYEE_NAMES) {
    const box = page.locator(`.modal .assign-list input[data-employee-name="${name}"]`);
    const should = names.includes(name);
    const isChecked = await box.isChecked();
    if (isChecked !== should) await box.click({ force: true });
  }
}

async function saveAssign(page) {
  await page.click('.modal [data-action="save-assign"]');
  await page.waitForSelector('.modal', { state: 'detached', timeout: 20000 });
  await page.waitForSelector('#panel-agenda [data-count]', { timeout: 20000 });
}

async function assignedNames(page, dateIso) {
  return page.locator(`#panel-agenda .week__day[data-date="${dateIso}"] .svc`).first()
    .locator('[data-people] .person').allTextContents();
}

async function check(n, requirement, device, fn) {
  if (ONLY.length && !ONLY.includes(String(n))) return;
  let context = null;
  try {
    const ctx = await newContext(browser, device);
    context = ctx.context;
    const detail = await fn(ctx.page, ctx.context);
    record(n, requirement, 'PASS', detail ?? null);
  } catch (err) {
    let screenshot = null;
    try {
      if (context) {
        const page = context.pages()[0];
        if (page) {
          const file = `fail-${String(n).padStart(2, '0')}-${device}.png`;
          await page.screenshot({ path: path.join(SHOTS, file), fullPage: false });
          screenshot = `WORK/screenshots/${file}`;
        }
      }
    } catch (_) {}
    record(n, requirement, 'FAIL', screenshot, String(err?.message || err).slice(0, 400), screenshot);
  } finally {
    if (context) await context.close();
  }
}

/* ------------------------------------------------------- consultas de control */

const { withDb } = require('../../lib/db.js');

async function dbCounts() {
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.employees WHERE active) AS employees,
              (SELECT COUNT(*)::int FROM public.clients) AS clients,
              (SELECT COUNT(*)::int FROM public.tasks WHERE protected_date) AS protected_services,
              (SELECT COUNT(*)::int FROM public.tasks WHERE protected_date AND date BETWEEN $1::date AND $2::date) AS real_week_services,
              (SELECT COUNT(*)::int FROM public.task_clients) AS client_links,
              (SELECT COUNT(*)::int FROM public.assignments) AS assignments,
              (SELECT COUNT(*)::int FROM public.tasks WHERE title LIKE $3) AS harness_tasks,
              (SELECT COUNT(*)::int FROM public.service_requests) AS requests,
              (SELECT COUNT(*)::int FROM public.employee_availability) AS availability,
              (SELECT COUNT(*)::int FROM public.tasks t
                 WHERE protected_date
                   AND EXISTS (SELECT 1 FROM public.tasks u
                                WHERE u.id <> t.id AND u.date = t.date AND lower(u.title) = lower(t.title))) AS duplicates`,
      [REAL_WEEK.from, REAL_WEEK.to, `${PREFIX}%`],
    );
    return res.rows[0];
  });
}

async function removeHarnessAssignments() {
  return withDb(async (client) => {
    const real = await client.query(
      `SELECT id FROM public.tasks WHERE protected_date AND date BETWEEN $1::date AND $2::date`,
      [REAL_WEEK.from, REAL_WEEK.to],
    );
    const ids = real.rows.map((r) => Number(r.id));
    if (ids.length) await client.query('DELETE FROM public.assignments WHERE task_id = ANY($1::bigint[])', [ids]);
    return ids.length;
  });
}

/* ------------------------------------------------------------------ pruebas */

const browser = await chromium.launch({ args: ['--no-sandbox'] });

/* Comprobación previa: la instancia debe ser la V1.1 y tener su configuración completa. */
const health = await fetch(`${BASE}/api/health`).then((res) => res.json()).catch((err) => ({ error: String(err?.message || err) }));
if (health.error || health.version !== '1.1.0' || (health.missing_env || []).length) {
  console.log(`::error title=preflight::${JSON.stringify(health)}`);
  fs.writeFileSync(path.join(ARTIFACTS, 'local-report.json'), `${JSON.stringify({
    suite: 'browser-local', base: BASE, fatal: 'preflight', health, results: [], generated_at: new Date().toISOString(),
  }, null, 2)}\n`);
  await browser.close();
  process.exit(1);
}
record('pre', `Preflight: API ${health.version} con configuración completa`, 'PASS', `missing_env=${JSON.stringify(health.missing_env)}`);

const before = await dbCounts();
console.log(`base efímera antes de las pruebas: ${JSON.stringify(before)}`);
console.log(`origen: ${BASE} · cuenta temporal: ${USER} · etiqueta de aislamiento: ${PREFIX}`);

/* 1 — inicio de sesión */
await check(1, 'Login correcto permite entrar como administrador', 'desktop', async (page) => {
  await gotoApp(page);
  await page.click('#btn-admin');
  await page.waitForSelector('#login-senha');
  await page.fill('#login-usuario', USER);
  await page.fill('#login-senha', PASS);
  await page.click('#view-login button[type="submit"]');
  await page.waitForSelector('#view-admin:not([hidden])', { timeout: 20000 });
  const user = (await page.textContent('#admin-usuario')).trim();
  if (user !== USER) throw new Error(`sesión de "${user}", se esperaba "${USER}"`);
  await shot(page, 'v11-01-entrada-admin.png');
  return `sesión iniciada como ${user}`;
});

/* 2 — tras el login abre directo la agenda semanal */
await check(2, 'Después del login se abre directamente la agenda semanal', 'desktop', async (page) => {
  await login(page);
  const activeTab = await page.textContent('.tabs__btn.is-active');
  if (activeTab.trim() !== 'Agenda') throw new Error(`el módulo abierto es "${activeTab.trim()}", no "Agenda"`);
  const agendaVisible = await page.isVisible('#panel-agenda:not([hidden])');
  if (!agendaVisible) throw new Error('el módulo Agenda no está visible tras el login');
  const weekActive = await page.isVisible('#panel-agenda .seg__btn[data-view="week"].is-active');
  if (!weekActive) throw new Error('la agenda no abre en la vista Semana');
  /*
   * CSS aplicado de verdad, no sólo el atributo: sin `[hidden] { display: none !important }`
   * cualquier `display` de autor (.panel, .btn, .grid, .indicators) ganaba al `hidden` del
   * navegador y los módulos cerrados quedaban DIBUJADOS apilados bajo el abierto (capturas
   * reales del run 48416621283). Se mide con getClientRects, que es lo que pinta Chromium.
   */
  const drawn = await page.evaluate(() => {
    const paints = (node) => Boolean(node) && node.getClientRects().length > 0;
    return {
      // Sólo los módulos: el cuerpo interno de la agenda también lleva la clase .panel.
      panels: [...document.querySelectorAll('.panel[role="tabpanel"]')].filter(paints).map((n) => n.id),
      vistas: ['#view-public', '#view-login'].filter((sel) => paints(document.querySelector(sel))),
    };
  });
  if (JSON.stringify(drawn.panels) !== JSON.stringify(['panel-agenda'])) {
    throw new Error(`módulos dibujados a la vez (hidden ignorado por el CSS): ${JSON.stringify(drawn.panels)}`);
  }
  if (drawn.vistas.length) throw new Error(`vistas cerradas dibujadas: ${JSON.stringify(drawn.vistas)}`);
  const panels = await page.locator('.tabs__btn').allTextContents();
  const tabs = panels.map((t) => t.trim());
  const expected = ['Agenda', 'Funcionários', 'Clientes', 'Pendências', 'Configurações'];
  if (JSON.stringify(tabs) !== JSON.stringify(expected)) throw new Error(`navegación ${JSON.stringify(tabs)}`);
  await shot(page, 'v11-02-agenda-abre-direto.png');
  return `módulos ${tabs.join(' · ')} · vista semanal activa`;
});

/* 3 — los 6 servicios reales de la semana */
await check(3, 'La agenda muestra los 6 servicios reales de la semana (14–19/12/2026)', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  const count = await page.locator('#panel-agenda .svc').count();
  if (count !== REAL_SERVICES) throw new Error(`se ven ${count} servicios, se esperaban ${REAL_SERVICES}`);
  const days = await page.locator('#panel-agenda .week__day').allTextContents();
  if (days.length !== 7) throw new Error(`la semana tiene ${days.length} días, se esperaban 7`);
  const firstDay = await page.getAttribute('#panel-agenda .week__day', 'data-date');
  if (firstDay !== REAL_WEEK.from) throw new Error(`la semana no empieza el lunes ${REAL_WEEK.from} sino el ${firstDay}`);
  const labels = await page.locator('#panel-agenda .svc').evaluateAll((nodes) => nodes.map((card) => {
    const single = card.querySelector('[data-client-label]');
    if (single) return single.textContent.trim();
    return [...card.querySelectorAll('.client-tag')].map((tag) => tag.textContent.trim()).join(' e ');
  }));
  await shot(page, 'v11-03-semana-por-data.png');
  return `6 servicios de lunes a domingo: ${labels.join(' · ')}`;
});

/* 4 — atribuir un solo funcionario */
await check(4, 'Se puede atribuir un solo funcionario a un servicio', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Mirna']);
  await shot(page, 'v11-04-atribuicao-caixas.png');
  await saveAssign(page);
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (names.length !== 1 || !names[0].includes('Mirna')) throw new Error(`responsables tras guardar: ${JSON.stringify(names)}`);
  const unassigned = await page.isVisible(`#panel-agenda .week__day[data-date="${REAL_DAY}"] .svc [data-unassigned]`);
  if (unassigned) throw new Error('el aviso "Sem responsável" sigue visible con Mirna atribuida');
  await shot(page, 'v11-05-cartao-atribuido.png');
  return `Mirna atribuida a ${REAL_DAY}; aviso de sem responsável desapareció`;
});

/* 5 — atribuir varios funcionarios */
await check(5, 'Se pueden atribuir varios funcionarios al mismo servicio', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Mirna', 'Melisa']);
  await saveAssign(page);
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (names.length !== 2) throw new Error(`responsables: ${JSON.stringify(names)}`);
  if (!names.some((n) => n.includes('Mirna')) || !names.some((n) => n.includes('Melisa'))) {
    throw new Error(`faltan nombres: ${JSON.stringify(names)}`);
  }
  // La atribución múltiple no es sólo pintura: filas reales en PostgreSQL.
  const rows5 = await withDb((client) => client.query(
    `SELECT e.name FROM public.assignments a
       JOIN public.tasks t ON t.id = a.task_id
       JOIN public.employees e ON e.id = a.employee_id
      WHERE t.date = $1::date ORDER BY e.name`, [REAL_DAY],
  ));
  const inDb5 = rows5.rows.map((r) => r.name);
  if (JSON.stringify(inDb5) !== JSON.stringify(['Melisa', 'Mirna'])) {
    throw new Error(`en PostgreSQL la atribución múltiple quedó como ${JSON.stringify(inDb5)}`);
  }
  return `2 responsables en el mismo servicio: ${names.join(' + ')} · filas en assignments: ${inDb5.join(' + ')}`;
});

/* 6 — cambiar la atribución existente */
await check(6, 'Se puede cambiar la atribución existente', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Naty', 'Tony']);
  await saveAssign(page);
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (names.length !== 2) throw new Error(`responsables: ${JSON.stringify(names)}`);
  if (names.some((n) => n.includes('Mirna')) || names.some((n) => n.includes('Melisa'))) {
    throw new Error(`la atribución anterior no se reemplazó: ${JSON.stringify(names)}`);
  }
  return `atribución cambiada a ${names.join(' + ')}`;
});

/* 7 — retirar un funcionario atribuido */
await check(7, 'Se puede retirar un funcionario atribuido', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Tony']);
  await saveAssign(page);
  let names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (names.length !== 1 || !names[0].includes('Tony')) throw new Error(`tras retirar Naty: ${JSON.stringify(names)}`);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, []);
  await saveAssign(page);
  names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (names.length !== 0) throw new Error(`quedan responsables: ${JSON.stringify(names)}`);
  const back = await page.isVisible(`#panel-agenda .week__day[data-date="${REAL_DAY}"] .svc [data-unassigned]`);
  if (!back) throw new Error('el aviso "Sem responsável" no volvió al retirar a todos');
  // Retirar también es escritura real: ninguna fila de atribución para ese servicio.
  const rows7 = await withDb((client) => client.query(
    `SELECT COUNT(*)::int AS n FROM public.assignments a
       JOIN public.tasks t ON t.id = a.task_id WHERE t.date = $1::date`, [REAL_DAY],
  ));
  if (rows7.rows[0].n !== 0) throw new Error(`quedan ${rows7.rows[0].n} atribuciones en PostgreSQL tras retirarlas`);
  return 'retirada individual y total; el servicio vuelve a ⚠️ Sem responsável y assignments queda sin filas para ese día';
});

/* 8 — persistencia en la base de datos */
await check(8, 'La atribución se guarda en la base y sobrevive a una recarga', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Melisa']);
  await saveAssign(page);

  const persisted = await withDb(async (client) => {
    const res = await client.query(
      `SELECT e.name FROM public.assignments a
       JOIN public.tasks t ON t.id = a.task_id
       JOIN public.employees e ON e.id = a.employee_id
       WHERE t.date = $1::date AND t.protected_date ORDER BY e.name`,
      [REAL_DAY],
    );
    return res.rows.map((r) => r.name);
  });
  if (!persisted.includes('Melisa')) throw new Error(`en la base están: ${JSON.stringify(persisted)}`);

  // Otra sesión de verdad: se descarta el token del navegador y se vuelve a entrar, así
  // lo que aparece viene de la base y no de la sesión anterior.
  await page.evaluate(() => sessionStorage.clear());
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (!names.some((n) => n.includes('Melisa'))) throw new Error(`tras recargar: ${JSON.stringify(names)}`);
  return `filas en assignments: ${JSON.stringify(persisted)} · visibles tras recargar: ${names.join(', ')}`;
});

/* 9 — actualización inmediata de la interfaz y de los indicadores */
await check(9, 'La interfaz y los indicadores se actualizan inmediatamente al guardar', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  // Punto de partida conocido: el servicio del lunes sin responsable.
  await openAssign(page, REAL_DAY);
  await setAssignees(page, []);
  await saveAssign(page);
  const before = Number(await page.getAttribute('#indicadores .kpi[data-key="unassigned"]', 'data-total'));
  await openAssign(page, REAL_DAY);
  await setAssignees(page, ['Mirna']);
  await saveAssign(page);
  await page.waitForFunction(
    (previous) => Number(document.querySelector('#indicadores .kpi[data-key="unassigned"]')?.dataset.total) < previous,
    before,
    { timeout: 20000 },
  );
  const after = Number(await page.getAttribute('#indicadores .kpi[data-key="unassigned"]', 'data-total'));
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (!names.some((n) => n.includes('Mirna'))) throw new Error(`el cartón no se actualizó: ${JSON.stringify(names)}`);
  await shot(page, 'v11-06-indicadores.png');
  return `Sem responsável ${before} → ${after} sin recargar; cartón muestra ${names.join(', ')}`;
});

/* 10 — consulta de la equipo independiente, sin sesión */
await check(10, 'La consulta de la equipo funciona sin iniciar sesión', 'desktop', async (page) => {
  await gotoApp(page);
  await page.waitForSelector('#chips-funcionarios .chip', { timeout: 20000 });
  const cookies = await page.context().cookies();
  if (cookies.some((c) => /faxina|session/i.test(c.name))) throw new Error('la consulta pública recibió cookies de sesión');
  const pickerTitle = (await page.textContent('#titulo-picker')).trim();
  if (pickerTitle !== 'Selecione seu nome') throw new Error(`el encabezado es "${pickerTitle}"`);
  const options = await page.locator('#chips-funcionarios .chip').allTextContents();
  const names = options.map((t) => t.trim());
  if (names[0] !== 'Todos') throw new Error(`la primera opción es "${names[0]}", se esperaba "Todos"`);
  for (const employee of EMPLOYEE_NAMES) {
    if (!names.some((n) => n.includes(employee))) throw new Error(`falta ${employee} en ${JSON.stringify(names)}`);
  }
  await page.fill('#input-data', REAL_WEEK.from);
  await page.waitForSelector(`#calendario .week__day[data-date="${REAL_DAY}"]`, { timeout: 20000 });
  const adminVisible = await page.isVisible('#view-admin');
  if (adminVisible) throw new Error('el panel administrativo es visible sin sesión');
  // Los indicadores son cosa de la administración: sin sesión no se dibujan (CSS real).
  if (await page.locator('#indicadores').isVisible()) throw new Error('los indicadores se dibujan en la consulta pública');
  await shot(page, 'v11-07-consulta-equipe.png');
  return `"Selecione seu nome" con ${names.join(' | ')} · sin sesión ni panel administrativo`;
});

/* 11 — filtro por funcionario en la consulta de la equipo */
await check(11, 'El filtro por funcionario muestra sólo los servicios de esa persona', 'desktop', async (page) => {
  await gotoApp(page);
  await page.waitForSelector('#chips-funcionarios .chip');
  // Mirna quedó atribuida al servicio del 14/12 en las pruebas anteriores.
  await page.click(`#chips-funcionarios .chip[data-employee-name="Mirna"]`);
  await page.fill('#input-data', REAL_WEEK.from);
  await page.waitForFunction(
    () => document.querySelectorAll('#calendario .mini-task').length > 0,
    null,
    { timeout: 20000 },
  );
  const visible = await page.locator('#calendario .mini-task').count();
  const api = await page.evaluate(async ({ base, from, to }) => {
    const employees = await (await fetch(`${base}/api/employees`)).json();
    const mirna = employees.employees.find((e) => e.name === 'Mirna');
    const res = await (await fetch(`${base}/api/calendar?from=${from}&to=${to}&employee_id=${mirna.id}`)).json();
    return { count: res.count, ids: res.tasks.map((t) => t.id) };
  }, { base: BASE, from: REAL_WEEK.from, to: REAL_WEEK.to });
  if (visible !== api.count) throw new Error(`la vista muestra ${visible} y la API ${api.count}`);
  if (visible === 0) throw new Error('el filtro no mostró el servicio atribuido a Mirna');
  return `filtro Mirna: ${visible} servicio(s), igual que la API (${api.ids.join(',')})`;
});

/* 12 — filtro dedicado a servicios sin responsable */
await check(12, 'El filtro "Sem responsável" devuelve sólo los servicios sin responsable', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  const total = await page.locator('#panel-agenda .svc').count();
  await page.click('#panel-agenda [data-filter="unassigned"]');
  await page.waitForFunction(
    (previous) => document.querySelectorAll('#panel-agenda .svc').length !== previous
      || document.querySelector('#panel-agenda [data-filter="unassigned"]').getAttribute('aria-pressed') === 'true',
    total,
    { timeout: 20000 },
  );
  const filtered = await page.locator('#panel-agenda .svc').count();
  const allUnassigned = await page.locator('#panel-agenda .svc[data-assigned="true"]').count();
  if (allUnassigned !== 0) throw new Error(`el filtro dejó ${allUnassigned} servicio(s) con responsable`);
  const indicator = Number(await page.getAttribute('#indicadores .kpi[data-key="unassigned"]', 'data-total'));
  const pressed = await page.getAttribute('#panel-agenda [data-filter="unassigned"]', 'aria-pressed');
  await shot(page, 'v11-08-filtro-sem-responsavel.png');
  return `${filtered} de ${total} servicios sin responsable (filtro ${pressed}); indicador Sem responsável = ${indicator}`;
});

/* 13 — vista de un día */
await check(13, 'La vista de un día muestra los servicios de esa fecha', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_DAY);
  await setMode(page, 'day');
  const cards = await page.locator('#panel-agenda .svc').count();
  if (cards !== 1) throw new Error(`el día ${REAL_DAY} muestra ${cards} servicio(s), se esperaba 1`);
  const heading = (await page.textContent('#panel-agenda .cal-head__title')).trim();
  if (!heading.includes('Segunda-feira')) throw new Error(`encabezado "${heading}"`);
  await shot(page, 'v11-09-vista-dia.png');
  return `vista Día ${heading}: 1 servicio (Vanderlei e Fer)`;
});

/* 14 — vista semanal de lunes a domingo */
await check(14, 'La vista semanal agrupa los servicios de lunes a domingo', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await setMode(page, 'week');
  const days = await page.locator('#panel-agenda .week__day').evaluateAll(
    (nodes) => nodes.map((n) => ({ date: n.dataset.date, count: Number(n.dataset.count) })),
  );
  if (days.length !== 7) throw new Error(`${days.length} días en la semana`);
  const first = new Date(`${days[0].date}T12:00:00Z`).getUTCDay();
  if (first !== 1) throw new Error(`la semana no empieza en lunes (${days[0].date})`);
  const total = days.reduce((acc, d) => acc + d.count, 0);
  if (total !== REAL_SERVICES) throw new Error(`la semana suma ${total} servicios, se esperaban ${REAL_SERVICES}`);
  const sunday = days[6];
  if (sunday.count !== 0) throw new Error(`el domingo ${sunday.date} tiene ${sunday.count} servicios`);
  return `lunes ${days[0].date} → domingo ${days[6].date} · ${total} servicios repartidos`;
});

/* 15 — vista mensual */
await check(15, 'La vista mensal muestra el mes completo con los servicios', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await setMode(page, 'month');
  const cells = await page.locator('#panel-agenda .month__cell').count();
  if (cells !== 42) throw new Error(`la grade mensual tiene ${cells} celdas, se esperaban 42`);
  const title = (await page.textContent('#panel-agenda .cal-head__title')).trim();
  if (!title.includes('Dezembro de 2026')) throw new Error(`encabezado "${title}"`);
  const marked = await page.locator('#panel-agenda .month__cell .month__chip').count();
  if (marked < REAL_SERVICES) throw new Error(`sólo ${marked} servicios marcados en el mes`);
  await shot(page, 'v11-10-vista-mes.png');
  return `${title}: 42 celdas, ${marked} servicios marcados`;
});

/* 16 — editar el horario de un servicio */
let tempTaskId = null;
await check(16, 'Se puede editar el horario de un servicio', 'desktop', async (page) => {
  await login(page);
  // Servicio temporal aislado: nunca se edita el horario de un dato real.
  const created = await page.evaluate(async ({ base, prefix, day }) => {
    const token = sessionStorage.getItem('faxina.token');
    const res = await fetch(`${base}/api/admin/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        title: `${prefix} horário`, date: day, service_kind: 'extra', status: 'pendente',
        time_confirmed: false, employee_ids: [], client_ids: [],
      }),
    });
    return { status: res.status, body: await res.json() };
  }, { base: BASE, prefix: PREFIX, day: REAL_WEEK.to });
  if (created.status !== 201) throw new Error(`no se creó el servicio temporal: ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);
  tempTaskId = created.body.task.id;

  await gotoAdminDate(page, REAL_WEEK.from);
  await setMode(page, 'week');
  const card = page.locator(`#panel-agenda .week__day[data-date="${REAL_WEEK.to}"] .svc`).first();
  await card.locator('[data-action="reschedule"]').click();
  await page.waitForSelector('#re-inicio');
  await page.fill('#re-data', '2026-12-20');
  await page.fill('#re-inicio', '09:00');
  await page.fill('#re-fim', '11:30');
  await page.click('.modal button[type="submit"]');
  await page.waitForSelector('.modal', { state: 'detached', timeout: 20000 });
  await page.waitForSelector('#panel-agenda [data-count]');
  const time = (await page.locator(`#panel-agenda .week__day[data-date="${REAL_WEEK.to}"] .svc [data-time]`).first().textContent()).trim();
  if (!time.includes('09:00') || !time.includes('11:30')) throw new Error(`el horario quedó en "${time}"`);
  await shot(page, 'v11-11-horario-editado.png');
  return `servicio temporal #${tempTaskId} con horario 09:00–11:30 (${time})`;
});

/* 17 — fecha protegida: no se mueve sin confirmación explícita */
await check(17, 'No se puede mover una fecha protegida sin confirmación explícita', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  const card = cardOf(page, REAL_DAY);
  await card.locator('[data-action="reschedule"]').click();
  await page.waitForSelector('#re-data');
  await page.fill('#re-data', '2026-12-21');
  await page.fill('#re-inicio', '08:00');
  await page.fill('#re-fim', '10:00');
  await page.click('.modal button[type="submit"]');

  // La API responde 423 y la interfaz lo explica sin mover el servicio.
  const apiCheck = await page.evaluate(async ({ base, day }) => {
    const token = sessionStorage.getItem('faxina.token');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const list = await (await fetch(`${base}/api/admin/tasks?from=${day}&to=${day}`, { headers: auth })).json();
    const task = list.tasks[0];
    const res = await fetch(`${base}/api/admin/tasks/${task.id}/reschedule`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ date: '2026-12-21', start_time: '08:00', end_time: '10:00' }),
    });
    return { status: res.status, body: await res.json(), protected: task.protected_date };
  }, { base: BASE, day: REAL_DAY });
  if (!apiCheck.protected) throw new Error('el servicio consultado no es de fecha protegida');

  if (apiCheck.status !== 423) throw new Error(`la API devolvió ${apiCheck.status}, se esperaba 423`);
  if (!apiCheck.body.details?.protected_date) throw new Error('la respuesta 423 no informa protected_date');
  const stillThere = await page.locator(`#panel-agenda .week__day[data-date="${REAL_DAY}"] .svc`).count();
  if (stillThere !== 1) throw new Error('el servicio protegido desapareció de su fecha');
  const when = (await page.locator(`#panel-agenda .week__day[data-date="${REAL_DAY}"] .svc [data-when]`).first().textContent()).trim();
  if (!when.includes('14/12/2026')) throw new Error(`el cartón ya no dice 14/12/2026 sino "${when}"`);
  const persistedDate = await withDb(async (client) => {
    const res = await client.query(
      `SELECT date::text AS date FROM public.tasks
        WHERE protected_date AND notes LIKE 'Importado dos dados informados pelo proprietário%' AND date = $1::date`,
      [REAL_DAY],
    );
    return res.rows.length;
  });
  if (persistedDate !== 1) throw new Error('en la base ya no hay servicio protegido en 14/12/2026');
  await shot(page, 'v11-12-data-protegida.png');
  return `423 protected_date con motivo "${String(apiCheck.body.details.protected_reason || '').slice(0, 60)}…" · el servicio sigue en ${REAL_DAY}`;
});

/* 18 — atribuir responsables en fecha protegida NO exige desbloquear */
await check(18, 'Atribuir responsables en fecha protegida no exige desbloquearla', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await openAssign(page, REAL_DAY);
  const note = await page.isVisible('.modal [data-note="data-protegida"]');
  if (!note) throw new Error('la ventana de atribución no explica que la fecha protegida no se toca');
  await setAssignees(page, ['Tony']);
  const response = await page.evaluate(async ({ base, day, name }) => {
    const token = sessionStorage.getItem('faxina.token');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const list = await (await fetch(`${base}/api/admin/tasks?from=${day}&to=${day}`, { headers: auth })).json();
    const task = list.tasks[0];
    const employees = await (await fetch(`${base}/api/employees`)).json();
    const employee = employees.employees.find((e) => e.name === name);
    const res = await fetch(`${base}/api/admin/tasks/${task.id}`, {
      method: 'PATCH', headers: auth,
      body: JSON.stringify({ employee_ids: [employee.id] }),
    });
    return { status: res.status, protected: task.protected_date, unlock_sent: false };
  }, { base: BASE, day: REAL_DAY, name: 'Tony' });
  if (!response.protected) throw new Error('el servicio de la prueba no está protegido');
  if (response.status !== 200) throw new Error(`PATCH sólo con employee_ids devolvió ${response.status}`);
  // saveAssign espera que a recarga da agenda termine (o esqueleto some e os
  // cartões voltam): ler os nomes antes disso lia a grelha ainda em carregamento.
  await saveAssign(page);
  const names = (await assignedNames(page, REAL_DAY)).map((t) => t.trim());
  if (!names.some((n) => n.includes('Tony'))) throw new Error(`no se guardó: ${JSON.stringify(names)}`);
  return `PATCH sin confirm_unlock → ${response.status} · responsables ${names.join(', ')} en fecha protegida`;
});

/* 19 — detección de conflictos de horario */
await check(19, 'El sistema detecta conflictos de horario antes de confirmar', 'desktop', async (page) => {
  await login(page);
  const created = await page.evaluate(async ({ base, prefix, day }) => {
    const token = sessionStorage.getItem('faxina.token');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const employees = await (await fetch(`${base}/api/employees`)).json();
    const employee = employees.employees.find((e) => e.name === 'Naty');
    const first = await fetch(`${base}/api/admin/tasks`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        title: `${prefix} conflito A`, date: day, start_time: '14:00', end_time: '16:00',
        time_confirmed: true, service_kind: 'extra', status: 'confirmado',
        employee_ids: [employee.id], client_ids: [],
      }),
    });
    // Sin excepción: la API debe detectar el solapamiento ANTES de grabar.
    const second = await fetch(`${base}/api/admin/tasks`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        title: `${prefix} conflito B`, date: day, start_time: '15:00', end_time: '17:00',
        time_confirmed: true, service_kind: 'extra', status: 'confirmado',
        employee_ids: [employee.id], client_ids: [],
      }),
    });
    const rejected = { status: second.status, body: await second.json() };
    /*
     * Con la excepción explícita sí se graba: hace falta un solapamiento REAL para que la
     * interfaz pueda mostrarlo. Sin este paso el segundo servicio no existe y reprogramar
     * el primero no choca con nada (fallo real detectado en el run 48416621283).
     */
    const forced = await fetch(`${base}/api/admin/tasks`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({
        title: `${prefix} conflito B`, date: day, start_time: '15:00', end_time: '17:00',
        time_confirmed: true, service_kind: 'extra', status: 'confirmado',
        employee_ids: [employee.id], client_ids: [], ignore_conflicts: true,
      }),
    });
    const forcedBody = await forced.json();
    const firstBody = await first.json().catch(() => ({}));
    return {
      first: first.status,
      firstId: firstBody.task?.id ?? null,
      rejected: rejected.status,
      rejectedBody: rejected.body,
      forced: forced.status,
      forcedId: forcedBody.task?.id ?? null,
    };
  }, { base: BASE, prefix: PREFIX, day: '2026-12-21' });
  if (created.rejected !== 409) throw new Error(`el segundo servicio solapado devolvió ${created.rejected}: ${JSON.stringify(created.rejectedBody).slice(0, 200)}`);
  if (!created.rejectedBody.details?.conflicts?.length) throw new Error('el 409 no trae la lista de conflictos');
  if (created.forced !== 201) throw new Error(`con ignore_conflicts debería grabarse y devolvió ${created.forced}`);

  // Y en la interfaz: el conflicto se muestra antes de guardar, sobre el servicio A.
  await gotoAdminDate(page, '2026-12-21');
  await setMode(page, 'week');
  const card = page.locator(`#panel-agenda .svc[data-task-id="${created.firstId}"]`).first();
  if (!(await card.count())) throw new Error(`no se encuentra el servicio ${created.firstId} en la semana`);
  await card.locator('[data-action="reschedule"]').click();
  await page.waitForSelector('#re-inicio');
  await page.fill('#re-data', '2026-12-21');
  await page.fill('#re-inicio', '15:30');
  await page.fill('#re-fim', '17:30');
  // Sin conflicto todavía, la excepción explícita no debe existir en pantalla.
  const override0 = page.locator('.modal button', { hasText: /mesmo assim/i });
  if (await override0.count() && await override0.first().isVisible()) {
    throw new Error('el botón de excepción "mesmo assim" está dibujado sin que haya ningún conflicto');
  }
  const rescheduleCalls = watchApi(page, /\/api\/admin\/tasks\/\d+\/reschedule/);
  await page.click('.modal button[type="submit"]');
  await page.waitForSelector('.modal .alert--warn', { timeout: 20000 }).catch(async (err) => {
    await page.waitForTimeout(400);
    throw new Error(`${String(err.message).split('\n')[0]} · ventana: ${JSON.stringify(await modalState(page))} · servidor: ${JSON.stringify(rescheduleCalls)}`);
  });
  const override = page.locator('.modal button', { hasText: /mesmo assim/i });
  if (!(await override.count())) throw new Error('el conflicto no ofrece la excepción explícita "Reprogramar mesmo assim"');
  if (!(await override.first().isVisible())) throw new Error('la excepción explícita existe pero no se dibuja con el conflicto en pantalla');
  await shot(page, 'v11-13-conflito-horario.png');
  const text = (await page.locator('.modal').first().textContent()).replace(/\s+/g, ' ');
  if (!/conflito/i.test(text)) throw new Error('la ventana no menciona el conflicto');
  // La excepción explícita guarda de verdad (no es un botón decorativo).
  await override.first().click();
  await page.waitForSelector('.modal', { state: 'detached', timeout: 20000 });
  const moved = await withDb((client) => client.query(
    'SELECT start_time::text AS s, end_time::text AS e FROM public.tasks WHERE id = $1', [created.firstId],
  ));
  if (!moved.rows[0].s.startsWith('15:30')) throw new Error(`la excepción no guardó el horario: ${moved.rows[0].s}`);
  return `API: solapamiento rechazado 409 con ${created.rejectedBody.details.conflicts.length} conflicto(s) y aceptado con ignore_conflicts (201) · interfaz: aviso antes de guardar + excepción explícita que graba 15:30–17:30`;
});

/* 20 — crear una pendência sin fecha ni horario */
await check(20, 'Se puede crear una pendência cuando no se sabe la fecha ni el horario', 'desktop', async (page) => {
  await login(page);
  await page.click('#panel-agenda [data-action="new-service"]');
  await page.waitForSelector('#novo-cliente');
  await page.selectOption('#novo-cliente', { label: 'Beth Lehr' });
  await page.check('#novo-pendencia');
  if (!(await page.isDisabled('#novo-data'))) throw new Error('la fecha sigue activa al crear una pendência');
  await page.fill('#novo-observacoes', `${PREFIX} pendência sem data`);
  await shot(page, 'v11-14-novo-agendamento-pendencia.png');
  await page.click('.modal button[type="submit"]');
  await page.waitForSelector('.modal', { state: 'detached', timeout: 20000 });

  await page.click('.tabs__btn[data-panel="requests"]');
  await page.waitForSelector('#panel-requests:not([hidden]) .row-item', { timeout: 20000 });
  const text = (await page.locator('#panel-requests').textContent()).replace(/\s+/g, ' ');
  if (!text.includes('Beth Lehr')) throw new Error('la pendência no aparece en Pendências');
  await shot(page, 'v11-15-pendencias.png');
  return 'pendência creada sin fecha/horario y visible en el módulo Pendências';
});

/* 21 — mover una pendência al calendario */
await check(21, 'Se puede mover una pendência al calendario con fecha y horario', 'desktop', async (page) => {
  await login(page);
  // Pendência propia del arnés: así la prueba agenda exactamente la que creó.
  const created = await page.evaluate(async ({ base, prefix }) => {
    const token = sessionStorage.getItem('faxina.token');
    const res = await fetch(`${base}/api/admin/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        description: `${prefix} agendar pela interface`, contact_name: 'Beth Lehr',
        notes: `${prefix} sem data`, status: 'novo', priority: 'alta',
      }),
    });
    return { status: res.status, body: await res.json() };
  }, { base: BASE, prefix: PREFIX });
  if (created.status !== 201) throw new Error(`no se creó la pendência: ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);
  const requestId = created.body.request.id;

  await page.click('.tabs__btn[data-panel="requests"]');
  await page.waitForSelector(`#panel-requests:not([hidden]) [data-action="schedule-request"][data-request-id="${requestId}"]`, { timeout: 20000 });
  await page.locator(`#panel-requests [data-action="schedule-request"][data-request-id="${requestId}"]`).click();
  await page.waitForSelector('#convert-data');
  await page.fill('#convert-data', '2026-12-22');
  await page.check('#convert-horario');
  /*
   * Al confirmar el horario la ventana consulta las jornadas REALES y repinta su caja de
   * huecos libres. Se espera a que esa consulta termine antes de tocar nada: clicar con la
   * ventana a medio repintar deja el envío en cualquier estado (carrera real observada en
   * la ejecución 48416621283 de CI, donde este control agotó el tiempo sin diagnóstico).
   */
  await page.waitForFunction(() => {
    const box = document.querySelector('.modal [data-free-slots]');
    return Boolean(box) && !/consultando/i.test(box.textContent || '');
  }, null, { timeout: 20000 });
  await page.fill('#convert-inicio', '10:00');
  await page.fill('#convert-fim', '12:00');
  const employees = await page.evaluate(async (base) => {
    const token = sessionStorage.getItem('faxina.token');
    const res = await (await fetch(`${base}/api/employees`)).json();
    return res.employees.map((e) => e.name);
  }, BASE);
  // El selector de responsables, no los chips de huecos libres: ambos son `.chip` y sólo
  // el grupo con role="group" marca un funcionario (aria-pressed).
  const pickerChip = page.locator('.modal .chips[role="group"] .chip', { hasText: employees[0] }).first();
  await pickerChip.click();
  const pressed = await pickerChip.getAttribute('aria-pressed');
  if (pressed !== 'true') throw new Error(`al pulsar "${employees[0]}" su chip quedó aria-pressed=${pressed}`);
  const convertCalls = watchApi(page, /\/api\/admin\/requests\/\d+\/convert/);
  await page.click('.modal [data-action="schedule-request"]');
  try {
    await expectModalClosed(page, { accion: 'agendar la pendência' });
  } catch (err) {
    await page.waitForTimeout(400); // deja que se lea el cuerpo de la respuesta registrada
    const calls = JSON.stringify(convertCalls);
    throw new Error(`${err.message} · respuestas del servidor: ${calls}${convertCalls.length ? '' : ' · el formulario no llegó a enviar nada'}`);
  }

  await page.click('.tabs__btn[data-panel="agenda"]');
  await gotoAdminDate(page, '2026-12-22');
  await setMode(page, 'day');
  const cards = await page.locator('#panel-agenda .svc').count();
  if (cards < 1) throw new Error('la pendência agendada no aparece en el calendario');
  const time = (await page.locator('#panel-agenda .svc [data-time]').first().textContent()).trim();
  if (!time.includes('10:00')) throw new Error(`horario ${time}`);
  const people = (await page.locator('#panel-agenda .svc [data-people] .person').allTextContents()).map((t) => t.trim());
  if (!people.some((name) => name.includes(employees[0]))) throw new Error(`el servicio quedó sin ${employees[0]}: ${JSON.stringify(people)}`);
  const stored = await withDb((client) => client.query(
    `SELECT sr.status, t.time_confirmed FROM public.service_requests sr
       JOIN public.tasks t ON t.id = sr.converted_task_id WHERE sr.id = $1`, [requestId],
  ));
  if (stored.rows[0]?.status !== 'agendado') throw new Error(`la pendência quedó como "${stored.rows[0]?.status}"`);
  if (stored.rows[0]?.time_confirmed !== true) throw new Error('el horario no quedó confirmado en la base');
  await shot(page, 'v11-16-pendencia-agendada.png');
  return `pendência #${requestId} convertida en servicio de 2026-12-22 ${time} con ${employees[0]} · status=agendado, time_confirmed=true`;
});

/* 22 — disponibilidad confirmada vs desconocida */
await check(22, 'La disponibilidad confirmada se distingue de la desconocida', 'desktop', async (page) => {
  await login(page);
  // Jornada confirmada para Mirna los lunes: crea disponibilidad real.
  const created = await page.evaluate(async ({ base, prefix }) => {
    const token = sessionStorage.getItem('faxina.token');
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const employees = await (await fetch(`${base}/api/employees`)).json();
    const mirna = employees.employees.find((e) => e.name === 'Mirna');
    const res = await fetch(`${base}/api/admin/availability`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ employee_id: mirna.id, weekday: 1, start_time: '08:00', end_time: '12:00', notes: `${prefix} jornada` }),
    });
    return { status: res.status, body: await res.json() };
  }, { base: BASE, prefix: PREFIX });
  if (created.status !== 201) throw new Error(`no se registró la jornada: ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);

  await gotoAdminDate(page, REAL_WEEK.from);
  await setMode(page, 'week');
  await setGroup(page, 'employee');
  await page.waitForSelector('#panel-agenda .staff-row', { timeout: 20000 });
  const mirnaRow = page.locator('#panel-agenda .staff-row[data-employee="Mirna"]');
  const monday = mirnaRow.locator(`.staff-day[data-date="${REAL_DAY}"]`);
  const status = await monday.getAttribute('data-status');
  if (status === 'desconhecida') throw new Error('con jornada registrada el lunes sigue como desconocida');
  const otherRow = page.locator('#panel-agenda .staff-row[data-employee="Tony"]');
  const otherStatus = await otherRow.locator(`.staff-day[data-date="${REAL_DAY}"]`).getAttribute('data-status');
  if (otherStatus !== 'desconhecida') throw new Error(`Tony sin jornada aparece como "${otherStatus}"`);
  await shot(page, 'v11-17-semana-por-funcionario.png');
  return `Mirna lunes ${status} (jornada 08:00–12:00) · Tony lunes ${otherStatus}`;
});

/* 23 — jornada desconocida nunca aparece como libre */
await check(23, 'La jornada desconocida nunca aparece como horario libre', 'desktop', async (page) => {
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  await setMode(page, 'week');
  await setGroup(page, 'employee');
  await page.waitForSelector('#panel-agenda .staff-row');
  const rows = await page.locator('#panel-agenda .staff-row').evaluateAll((nodes) => nodes.map((row) => ({
    employee: row.dataset.employee,
    hoursKnown: row.dataset.hoursKnown,
    days: [...row.querySelectorAll('.staff-day')].map((day) => ({
      date: day.dataset.date,
      status: day.dataset.status,
      hoursKnown: day.dataset.hoursKnown,
      free: Boolean(day.querySelector('[data-free]')),
      unknownNote: Boolean(day.querySelector('[data-unknown]')),
    })),
  })));
  if (rows.length !== EMPLOYEE_NAMES.length) throw new Error(`${rows.length} filas, se esperaban ${EMPLOYEE_NAMES.length}`);
  let violations = 0;
  let unknownDays = 0;
  for (const row of rows) {
    for (const day of row.days) {
      if (day.hoursKnown === 'false') {
        unknownDays += 1;
        if (day.free) violations += 1;
        if (day.status !== 'desconhecida' && day.status !== 'indisponivel') violations += 1;
        if (!day.unknownNote) violations += 1;
      }
    }
  }
  if (violations) throw new Error(`${violations} vez(es) la jornada desconocida se mostró como libre`);
  return `${unknownDays} día(s) sin jornada informada, ninguno mostrado como libre; todos con aviso "Jornada não informada — não é espaço livre"`;
});

/* 24 — privacidad de clientes en la consulta de la equipo */
await check(24, 'Los nombres de clientes y las direcciones siguen protegidos en la consulta de la equipo', 'desktop', async (page) => {
  await gotoApp(page);
  await page.waitForSelector('#chips-funcionarios .chip');
  await page.fill('#input-data', REAL_WEEK.from);
  await page.waitForFunction(
    () => document.querySelectorAll('#calendario .mini-task').length > 0,
    null,
    { timeout: 20000 },
  );
  const text = (await page.locator('#view-publico').textContent()).replace(/\s+/g, ' ');
  const leaked = CLIENT_NAMES.filter((name) => text.includes(name));
  // "Fer" y "Nathalia" son también substring de palabras legítimas; se comprueban
  // con la respuesta cruda de la API pública, que es la fuente de la vista.
  const api = await page.evaluate(async ({ base, from, to }) => {
    const res = await fetch(`${base}/api/calendar?from=${from}&to=${to}`);
    return { status: res.status, text: await res.text() };
  }, { base: BASE, from: REAL_WEEK.from, to: REAL_WEEK.to });
  const apiLeaks = CLIENT_NAMES.filter((name) => api.text.includes(name));
  const addressLeak = /Rua Privada|address/i.test(api.text);
  if (leaked.length || apiLeaks.length || addressLeak) {
    throw new Error(`fugas: vista=${leaked.join(',')} api=${apiLeaks.join(',')} endereço=${addressLeak}`);
  }
  const labels = await page.locator('#calendario .mini-task__title').allTextContents();
  if (!labels.length) throw new Error('la vista pública no muestra servicios');
  return `vista pública muestra "${labels[0].trim()}" (etiqueta genérica) · 0 nombres de clientes · 0 direcciones`;
});

/* 25 — escritura anónima bloqueada */
await check(25, 'Ninguna escritura es posible sin autenticación', 'desktop', async (page) => {
  await gotoApp(page);
  await page.waitForSelector('#chips-funcionarios .chip');
  const attempts = await page.evaluate(async ({ base, prefix }) => {
    const writes = [
      ['POST', '/api/admin/tasks', { title: `${prefix} anônimo`, date: '2026-12-23', employee_ids: [] }],
      ['PATCH', '/api/admin/tasks/1', { employee_ids: [] }],
      ['POST', '/api/admin/tasks/1/split', { client_ids: [1] }],
      ['POST', '/api/admin/clients', { name: `${prefix} cliente` }],
      ['POST', '/api/admin/requests', { description: `${prefix} pendência` }],
      ['POST', '/api/admin/availability', { employee_id: 1, weekday: 1, start_time: '08:00', end_time: '09:00' }],
      ['DELETE', '/api/admin/employees/1', null],
    ];
    const out = [];
    for (const [method, url, body] of writes) {
      const res = await fetch(`${base}${url}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'include',
      });
      out.push({ method, url, status: res.status, text: (await res.text()).slice(0, 120) });
    }
    return out;
  }, { base: BASE, prefix: PREFIX });

  const accepted = attempts.filter((a) => ![401, 404].includes(a.status));
  if (accepted.length) throw new Error(`escrituras aceptadas: ${JSON.stringify(accepted)}`);
  // Patrones exactos de lo que intentó el anónimo: los registros temporales del
  // arnés (creados con sesión válida) no entran en esta comprobación.
  const persisted = await withDb(async (client) => {
    const res = await client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.tasks WHERE title LIKE $1) AS tasks,
              (SELECT COUNT(*)::int FROM public.clients WHERE name LIKE $2) AS clients,
              (SELECT COUNT(*)::int FROM public.service_requests WHERE description LIKE $3) AS requests,
              (SELECT COUNT(*)::int FROM public.employee_availability) AS availability`,
      [`${PREFIX} anônimo%`, `${PREFIX} cliente%`, `${PREFIX} pendência%`],
    );
    return res.rows[0];
  });
  if (persisted.tasks || persisted.clients || persisted.requests) {
    throw new Error(`algo anónimo quedó guardado: ${JSON.stringify(persisted)}`);
  }
  return `${attempts.length} escrituras anónimas → ${attempts.map((a) => a.status).join(',')} · nada persistido`;
});

/* 26–29 — responsive */
const RESPONSIVE = [
  [26, 'android', 'Android 360×800'],
  [27, 'iphone', 'iPhone 390×844'],
  [28, 'tablet', 'Tablet 768×1024'],
  [29, 'desktop', 'Escritorio 1440×900'],
];
for (const [n, device, label] of RESPONSIVE) {
  await check(n, `Responsive ${label}: agenda usable sin desplazamiento horizontal`, device, async (page) => {
    await login(page);
    await gotoAdminDate(page, REAL_WEEK.from);
    await setMode(page, 'week');
    await page.waitForSelector('#panel-agenda .svc', { timeout: 20000 });

    const metrics = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const small = [];
      for (const node of document.querySelectorAll('#panel-agenda button, #panel-agenda .chip, .tabs__btn, #indicadores .kpi')) {
        const box = node.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        if (box.height < 40) small.push(`${node.textContent.trim().slice(0, 24)}=${Math.round(box.height)}px`);
      }
      const weekColumns = getComputedStyle(document.querySelector('#panel-agenda .week')).gridTemplateColumns.split(' ').length;
      return { overflow, small: small.slice(0, 6), weekColumns, width: window.innerWidth };
    });
    if (metrics.overflow > 1) throw new Error(`desplazamiento horizontal de ${metrics.overflow}px`);
    if (metrics.small.length) throw new Error(`botones con alvo táctil < 40px: ${metrics.small.join(', ')}`);
    if (device === 'desktop' && metrics.weekColumns !== 7) throw new Error(`en pantalla ancha la semana usa ${metrics.weekColumns} columnas`);
    if (device !== 'desktop' && metrics.weekColumns !== 1) throw new Error(`en ${device} la semana usa ${metrics.weekColumns} columnas (debe apilar)`);

    if (device === 'android') {
      await shot(page, 'v11-18-mobile-semana.png');
      await openAssign(page, REAL_DAY);
      await shot(page, 'v11-19-mobile-atribuicao.png');
      const modalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (modalOverflow > 1) throw new Error(`la ventana de atribución desborda ${modalOverflow}px en móvil`);
    }
    if (device === 'desktop') await shot(page, 'v11-20-desktop-semana.png');
    const box = VIEWPORTS[device].viewport;
    return `${box.width}×${box.height} verificados (viewport real ${metrics.width}px) · sin desplazamiento horizontal · ${metrics.weekColumns} columna(s) en la semana · alvos táctiles ≥40px`;
  });
}

/* 30 — conservación de los datos reales */
await check(30, 'Los datos reales se conservan: sin duplicados ni residuos', 'desktop', async (page) => {
  // Retira lo que las pruebas atribuyeron a los servicios reales y limpia lo temporal.
  const removed = await removeHarnessAssignments();
  const cleanup = await withDb(async (client) => {
    // Servicios temporales del arnés y, de la prueba 21, el servicio nacido de una
    // pendência (su nota no lleva la etiqueta, por eso se acota por fecha).
    const tasks = await client.query(
      `SELECT id FROM public.tasks
        WHERE title LIKE $1 OR notes LIKE $1
           OR (notes LIKE 'Convertida da solicitação%' AND date = $2::date)`,
      [`${PREFIX}%`, '2026-12-22'],
    );
    const ids = tasks.rows.map((r) => Number(r.id));
    if (ids.length) await client.query('DELETE FROM public.tasks WHERE id = ANY($1::bigint[])', [ids]);
    await client.query('DELETE FROM public.employee_availability WHERE notes LIKE $1', [`${PREFIX}%`]);
    await client.query('DELETE FROM public.service_requests WHERE notes LIKE $1 OR description LIKE $1', [`${PREFIX}%`]);
    return ids.length;
  });
  const after = await dbCounts();
  await login(page);
  await gotoAdminDate(page, REAL_WEEK.from);
  const visible = await page.locator('#panel-agenda .svc').count();
  const problems = [];
  if (after.employees !== EMPLOYEE_NAMES.length) problems.push(`funcionarios ${after.employees} ≠ ${EMPLOYEE_NAMES.length}`);
  if (after.clients !== CLIENT_NAMES.length) problems.push(`clientes ${after.clients} ≠ ${CLIENT_NAMES.length}`);
  if (after.real_week_services !== REAL_SERVICES) problems.push(`servicios reales ${after.real_week_services} ≠ ${REAL_SERVICES}`);
  if (after.client_links !== 9) problems.push(`vínculos servicio-cliente ${after.client_links} ≠ 9`);
  if (after.duplicates !== 0) problems.push(`${after.duplicates} servicio(s) duplicado(s)`);
  if (after.harness_tasks !== 0) problems.push(`${after.harness_tasks} registro(s) de prueba sin limpiar`);
  if (visible !== REAL_SERVICES) problems.push(`la agenda muestra ${visible} servicios`);
  await shot(page, 'v11-21-dados-reais.png');
  if (problems.length) throw new Error(problems.join(' · '));
  return `${after.employees} funcionarios, ${after.clients} clientes, ${after.real_week_services} servicios fijos protegidos, ${after.client_links} vínculos, 0 duplicados · limpieza: ${cleanup} servicio(s) temporal(es), ${removed} atribución(ones) de prueba retiradas`;
});

await browser.close();

/* ------------------------------------------------------------------ informe */

// El preflight no cuenta entre los 30 puntos obligatorios del cliente.
const scored = results.filter((r) => typeof r.n === 'number');
const summary = {
  total: scored.length,
  pass: scored.filter((r) => r.status === 'PASS').length,
  fail: scored.filter((r) => r.status === 'FAIL').length,
  skipped: ONLY.length ? 30 - scored.length : 0,
  preflight: (results.find((r) => r.n === 'pre') || {}).status || null,
};
const report = {
  suite: 'browser-local',
  base: BASE,
  mode: MODE,
  tag: PREFIX,
  generated_at: new Date().toISOString(),
  summary,
  counts_before: before,
  results,
  screenshots: shots,
};
fs.writeFileSync(path.join(ARTIFACTS, 'local-report.json'), `${JSON.stringify(report, null, 2)}\n`);

for (const result of results) {
  const level = result.status === 'PASS' ? 'notice' : 'error';
  console.log(`::${level} title=V1.1 ${String(result.n).padStart(2, '0')} ${result.requirement}::${result.status === 'PASS' ? (result.detail || 'PASS') : (result.error || 'FAIL')}`);
}
console.log(`::notice title=V1.1 navegador local::total=${summary.total} pass=${summary.pass} fail=${summary.fail}`);
console.log(JSON.stringify(summary));
process.exit(summary.fail ? 1 : 0);
