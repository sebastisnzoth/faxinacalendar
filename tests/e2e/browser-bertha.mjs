// Reservas de Bertha — pruebas de navegador REAL (Playwright/Chromium) contra la
// aplicación local con base efímera. Mapea los controles T01–T24 del encargo:
//   T01 apertura · T02/T03 móvil Android/iPhone (emulación etiquetada) ·
//   T04 acceso autorizado · T05 rechazo · T06 creación · T07 persistencia ·
//   T08 Pendências · T09 origen Bertha · T10 horarios · T11 opcionales ·
//   T12 doble clic · T13 concurrentes · T14 reintentos · T15 límite ·
//   T16 pérdida de conexión · T17 WhatsApp · T18 selección múltiple ·
//   T19 conversión · T20 fechas protegidas · T21 aislamiento · T22 manifest ·
//   T24 integridad. (T23 = la suite de 30 puntos de la agenda original, que corre
//   en browser-local.mjs dentro del mismo job.)
//
// No es un dispositivo físico: android/iphone son perfiles de emulación de
// Chromium y cada resultado lo declara. Producción (Neon/Vercel) no se toca.

import { chromium } from 'playwright';
import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { withDb } = require('../../lib/db.js');
const { hashPassword } = require('../../lib/security.js');

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
const SHOTS = path.resolve('WORK/screenshots');
fs.mkdirSync(ARTIFACTS, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

function argValue(flag, fallback = null) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const BASE = (argValue('--base') || process.env.E2E_BASE || 'http://localhost:3000').replace(/\/$/, '');
const KEY = String(process.env.BERTHA_RESERVATION_KEY || '');
const PREFIX = `[E2E]-BerthaB${Date.now().toString(36).slice(-4).toUpperCase()}`;
const SUITE_START = new Date();

const VIEWPORTS = {
  android: {
    viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    label: 'emulación Android 14 · 360×800',
  },
  iphone: {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    label: 'emulación iPhone iOS 17 · 390×844',
  },
  desktop: {
    viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    label: 'Chromium desktop 1280×900',
  },
};

const results = [];
let browser = null;

function record(n, name, status, detail) {
  results.push({ n, name, status, detail: detail ?? null });
  const line = `${status} · B${String(n).padStart(2, '0')} ${name}${detail ? ' · ' + detail : ''}`;
  if (status === 'PASS') console.log(`::notice title=Bertha B${String(n).padStart(2, '0')}::${line}`);
  else console.log(`::error title=Bertha B${String(n).padStart(2, '0')}::${line}`);
  console.log(line);
}

async function check(n, name, fn) {
  try {
    const detail = await fn();
    record(n, name, 'PASS', detail ?? null);
  } catch (err) {
    record(n, name, 'FAIL', err.message.slice(0, 300));
  }
}

async function newContext(device = 'desktop') {
  const profile = VIEWPORTS[device];
  const context = await browser.newContext({
    viewport: profile.viewport,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    deviceScaleFactor: profile.deviceScaleFactor,
    userAgent: profile.userAgent,
  });
  return { context, page: await context.newPage(), profile };
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

const RESERVAS = '/reservas/';

/*
 * La CSP del sitio es `script-src 'self'`: `page.waitForFunction` llega a evaluar la
 * función como cadena y Chromium la rechaza. Todo el esperado se hace sondeando con
 * `page.evaluate`, que no pasa por `eval` (igual que el arnés de la agenda).
 */
async function waitForText(page, selector, pattern, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await page.evaluate((sel) => (document.querySelector(sel)?.textContent || '').trim(), selector);
    if (pattern.test(last)) return last;
    await page.waitForTimeout(200);
  }
  throw new Error(`"${last}" no coincide con ${pattern} en ${selector}`);
}

async function waitForSuccess(page, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let last = { success: false, status: '', acesso: false };
  while (Date.now() < deadline) {
    last = await page.evaluate(() => ({
      success: !document.querySelector('#view-sucesso')?.hidden,
      status: (document.querySelector('#status')?.textContent || '').trim(),
      acesso: !document.querySelector('#view-acesso')?.hidden,
    }));
    if (last.success) return last;
    if (last.status && !/^Enviando/i.test(last.status)) throw new Error(`el envío no confirmó: "${last.status}"`);
    if (last.acesso) throw new Error('la sesión se perdió durante el envío');
    await page.waitForTimeout(200);
  }
  throw new Error(`sin confirmación tras ${timeout} ms (último estado: ${JSON.stringify(last)})`);
}

/* El límite real es de 10 reservas por minuto por IP. Las suítes de servidor del mismo
   job crean las suyas justo antes, así que se espera a que la ventana ruede: no se
   debilita el límite, se evita que el residuo de otro arnés falsee el resultado. */
async function awaitQuota(label = '') {
  for (let i = 0; i < 24; i += 1) {
    const row = await withDb(async (client) => client.query(
      "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND created_at > now() - interval '1 minute'",
    ));
    if (row.rows[0].n === 0) return;
    if (i === 0 && label) console.log(`::notice title=Bertha cuota::esperando ventana libre (${row.rows[0].n} reservas en el último minuto) ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error('la ventana de 10 reservas/min no se vació en 2 minutos');
}

async function loginBertha(page) {
  await page.goto(BASE + RESERVAS);
  await page.waitForSelector('#view-acesso:not([hidden])', { timeout: 20000 });
  await page.fill('#codigo', KEY);
  await page.click('#form-acesso button[type="submit"]');
  await page.waitForSelector('#view-app:not([hidden])', { timeout: 20000 });
}

async function fillReservation(page, over = {}) {
  const data = {
    cliente: `${PREFIX} ${Math.random().toString(36).slice(2, 7)}`,
    data: '2027-02-10',
    inicio: '09:00',
    fim: '11:00',
    endereco: 'Rua Bertha, 10',
    tipo: 'Extra',
    obs: 'prueba de navegador',
    ...over,
  };
  await page.fill('#f-cliente', data.cliente);
  if (data.data) await page.fill('#f-data', data.data);
  if (data.inicio) await page.fill('#f-inicio', data.inicio);
  if (data.fim) await page.fill('#f-fim', data.fim);
  await page.fill('#f-endereco', data.endereco);
  await page.selectOption('#f-tipo', data.tipo);
  await page.fill('#f-obs', data.obs);
  return data;
}

async function adminToken() {
  const username = `e2e_admin_bertha_${Date.now().toString(36)}`;
  const password = `BerthaAdm${Date.now().toString(36)}77`;
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO public.admin_users (username, password_hash, activated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, activated_at = now(), failed_attempts = 0, locked_until = NULL`,
      [username, hashPassword(password)],
    );
  });
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`login administrativo temporal ${res.status}`);
  const body = await res.json();
  return { token: body.token, username };
}

async function main() {
  if (KEY.length < 32) {
    record(0, 'BERTHA_RESERVATION_KEY en el entorno del job', 'FAIL', 'clave ausente: el job debe generarla');
    return;
  }
  browser = await chromium.launch({ args: ['--no-sandbox'] });

  // Residuo de las suítes de servidor del mismo job: intentos fallidos y cuota.
  await withDb(async (client) => client.query("DELETE FROM public.login_attempts WHERE username = 'bertha'"));
  await awaitQuota('antes de B01');

  /* B01 / T01 — apertura */
  await check(1, 'T01 La página de reservas abre y muestra el acceso', async () => {
    const { context, page } = await newContext();
    const response = await page.goto(BASE + RESERVAS);
    if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
    await page.waitForSelector('#view-acesso:not([hidden])', { timeout: 20000 });
    const h1 = (await page.textContent('#view-acesso h1')).trim();
    if (h1 !== 'Olá, Bertha!') throw new Error(`encabezado: "${h1}"`);
    await shot(page, 'bertha-01-acesso.png');
    await context.close();
    return `abre en ${VIEWPORTS.desktop.label} con "Olá, Bertha!" y formulario de código`;
  });

  /* B02 / T05 — rechazo */
  await check(2, 'T05 Código incorrecto es rechazado sin sesión', async () => {
    const { context, page } = await newContext();
    await page.goto(BASE + RESERVAS);
    await page.waitForSelector('#view-acesso:not([hidden])');
    await page.fill('#codigo', 'codigo-inventado-123');
    await page.click('#form-acesso button[type="submit"]');
    await waitForText(page, '#acesso-status', /inválid|código|tentativas/i, 15000);
    const stillAccess = await page.isVisible('#view-acesso');
    if (!stillAccess) throw new Error('el acceso rechazado no dejó la vista de acceso');
    const appVisible = await page.isVisible('#view-app');
    if (appVisible) throw new Error('la aplicación quedó accesible con código erróneo');
    await context.close();
    return '401 visible en la pantalla, sin entrar';
  });

  /* B03 / T04 — acceso autorizado + sesión persistente entre reservas */
  await check(3, 'T04 El código correcto abre la sesión y el formulario', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const title = (await page.textContent('#view-app .view__title')).trim();
    if (title !== 'Nova reserva') throw new Error(`título: "${title}"`);
    // Recargar: la sesión sigue viva sin volver a escribir el código.
    await page.reload();
    await page.waitForSelector('#view-app:not([hidden])', { timeout: 20000 });
    const codeField = await page.isVisible('#codigo');
    if (codeField) throw new Error('tras recargar vuelve a pedir el código');
    await context.close();
    return 'sesión viva tras recargar: el código se pide una sola vez';
  });

  /* B04 / T02 — Android */
  await check(4, 'T02 Diseño móvil Android: formulario utilizable a una mano', async () => {
    const { context, page } = await newContext('android');
    await loginBertha(page);
    const box = await page.locator('#enviar').boundingBox();
    if (!box || box.height < 56) throw new Error(`botón principal demasiado pequeño: ${box?.height}`);
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    if (width > 360) throw new Error(`desborda el viewport Android: ${width}px`);
    await shot(page, 'bertha-02-app-android.png');
    await context.close();
    return `${VIEWPORTS.android.label}: sin scroll horizontal, botón ${Math.round(box.height)}px`;
  });

  /* B05 / T03 — iPhone */
  await check(5, 'T03 Diseño móvil iPhone: formulario utilizable a una mano', async () => {
    const { context, page } = await newContext('iphone');
    await loginBertha(page);
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    if (width > 390) throw new Error(`desborda el viewport iPhone: ${width}px`);
    await shot(page, 'bertha-03-app-iphone.png');
    await context.close();
    return `${VIEWPORTS.iphone.label}: sin scroll horizontal`;
  });

  /* B06 / T18 — selección múltiple real */
  await check(6, 'T18 Responsáveis sugeridos: checkboxes con los 4 funcionarios reales', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    await page.waitForSelector('#responsaveis .chip input', { timeout: 20000 });
    const names = await page.$$eval('#responsaveis .chip input', (nodes) => nodes.map((n) => n.dataset.employeeName));
    for (const expected of ['Mirna', 'Melisa', 'Naty', 'Tony']) {
      if (!names.includes(expected)) throw new Error(`falta ${expected}: ${names.join(',')}`);
    }
    if (names.length !== 4) throw new Error(`${names.length} opciones, esperadas 4`);
    await page.check('#responsaveis .chip input[data-employee-name="Mirna"]');
    await page.check('#responsaveis .chip input[data-employee-name="Tony"]');
    const pressed = await page.$$eval('#responsaveis .chip[aria-pressed="true"]', (nodes) => nodes.length);
    if (pressed !== 2) throw new Error(`chips marcados: ${pressed}`);
    await context.close();
    return 'Mirna+Melisa+Naty+Tony como checkboxes; selección múltiple visible';
  });

  /* B07 / T10 — validación de horarios en el navegador */
  await check(7, 'T10 Horario final anterior al inicial se rechaza antes de enviar', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    await fillReservation(page, { fim: '08:00' });
    await page.click('#enviar');
    await waitForText(page, '#status', /posterior/i, 10000);
    const rows = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name LIKE $1', [`${PREFIX}%`],
    ));
    if (rows.rows[0].n !== 0) throw new Error('se creó una reserva con horario inválido');
    await context.close();
    return 'mensaje "posterior ao inicial" y ninguna fila creada';
  });

  /* B08 / T06 + T07 + T09 — creación, persistencia y origen */
  let createdContact = null;
  let createdId = null;
  await check(8, 'T06/T07/T09 Crear reserva: confirmación, PostgreSQL y origen bertha', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    await awaitQuota('antes de B08');
    const data = await fillReservation(page);
    createdContact = data.cliente;
    await page.check('#responsaveis .chip input[data-employee-name="Melisa"]');
    const responses = [];
    page.on('response', (res) => { if (res.url().includes('/api/reservas') && res.request().method() === 'POST') responses.push(res.status()); });
    await page.click('#enviar');
    await waitForSuccess(page);
    if (responses[responses.length - 1] !== 201) throw new Error(`POST /api/reservas → ${responses.join(',')}`);
    const text = (await page.textContent('#view-sucesso .success__title')).trim();
    if (text !== 'Reserva enviada com sucesso!') throw new Error(`confirmación: "${text}"`);
    await shot(page, 'bertha-04-sucesso.png');
    const row = await withDb(async (client) => client.query(
      `SELECT id, origin, status, preferred_date, suggested_employee_ids, notes
         FROM public.service_requests WHERE contact_name = $1`, [data.cliente],
    ));
    if (row.rows.length !== 1) throw new Error(`filas en PostgreSQL: ${row.rows.length}`);
    createdId = Number(row.rows[0].id);
    if (row.rows[0].origin !== 'bertha') throw new Error(`origin=${row.rows[0].origin}`);
    if (row.rows[0].status !== 'novo') throw new Error(`status=${row.rows[0].status}`);
    if (!row.rows[0].suggested_employee_ids?.length) throw new Error('sugeridos no guardados');
    // "Fazer outra reserva" vuelve al formulario limpio al instante.
    await page.click('#outra');
    await page.waitForSelector('#view-app:not([hidden])');
    const value = await page.inputValue('#f-cliente');
    if (value !== '') throw new Error('el formulario no quedó limpio');
    await context.close();
    return `request #${createdId} origin=bertha status=novo · confirmación exacta · formulario listo para otra`;
  });

  /* B09 / T08 — aparece en Pendências del administrador */
  await check(9, 'T08 La reserva aparece en Pendências del administrador', async () => {
    const { token } = await adminToken();
    const res = await fetch(`${BASE}/api/admin/requests?status=novo`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`listado ${res.status}`);
    const body = await res.json();
    const found = (body.requests || []).find((r) => r.contact_name === createdContact);
    if (!found) throw new Error('la reserva no está en Pendências');
    return `pendência #${found.id} visible para la administración`;
  });

  /* B10 / T09 — auditoría con origen Bertha */
  await check(10, 'T09 Auditoría registra el origen bertha', async () => {
    const row = await withDb(async (client) => client.query(
      "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND entity_id = $1",
      [String(createdId)],
    ));
    if (row.rows[0].n !== 1) throw new Error(`entradas de auditoría: ${row.rows[0].n}`);
    return 'audit_log actor=bertha action=request.create';
  });

  /* B11 / T11 — datos opcionales quedan pendientes */
  await check(11, 'T11 Fecha y horario en blanco: reserva pendiente sin datos inventados', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    await awaitQuota('antes de B11');
    const data = await fillReservation(page, { data: '', inicio: '', fim: '' });
    await page.click('#enviar');
    await waitForSuccess(page);
    const row = await withDb(async (client) => client.query(
      'SELECT preferred_date, preferred_start, preferred_end, status FROM public.service_requests WHERE contact_name = $1',
      [data.cliente],
    ));
    const r = row.rows[0];
    if (r.preferred_date || r.preferred_start || r.preferred_end) throw new Error('se inventaron datos pendientes');
    if (r.status !== 'novo') throw new Error(`status ${r.status}`);
    await context.close();
    return 'preferred_date/start/end NULL y status novo';
  });

  /* B12 / T12 — doble clic */
  await check(12, 'T12 Doble clic en Enviar produce una única reserva', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    await awaitQuota('antes de B12');
    const data = await fillReservation(page);
    const posts = [];
    page.on('request', (req) => { if (req.url().includes('/api/reservas') && req.method() === 'POST') posts.push(1); });
    await page.click('#enviar', { clickCount: 2, delay: 40 });
    await waitForSuccess(page);
    const rows = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name = $1', [data.cliente],
    ));
    if (rows.rows[0].n !== 1) throw new Error(`filas: ${rows.rows[0].n}`);
    if (posts.length !== 1) throw new Error(`POST enviados: ${posts.length}`);
    await context.close();
    return '1 POST y 1 fila pese al doble clic';
  });

  /* B13 / T13 — concurrentes desde el navegador */
  await check(13, 'T13 Dos envíos concurrentes con el mismo id: una sola fila', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const outcome = await page.evaluate(async ([base, id]) => {
      const body = JSON.stringify({
        cliente: 'CONC-BERTHA-NO-CONTAR', data: '2027-03-03', inicio: '08:00', fim: '09:00',
        endereco: 'x', tipo: 'Extra', responsaveis: [], obs: '', request_id: id,
      });
      const opts = { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body };
      const [a, b] = await Promise.all([fetch(base + '/api/reservas', opts), fetch(base + '/api/reservas', opts)]);
      return { sa: a.status, sb: b.status, ia: (await a.json()).id, ib: (await b.json()).id };
    }, [BASE, nodeCrypto.randomUUID()]);
    if (outcome.sa !== 201 || outcome.sb !== 201) throw new Error(`status ${outcome.sa}/${outcome.sb}`);
    if (outcome.ia !== outcome.ib) throw new Error('ids distintos');
    await withDb(async (client) => client.query('DELETE FROM public.service_requests WHERE contact_name = $1', ['CONC-BERTHA-NO-CONTAR']));
    await context.close();
    return `concurrentes → mismo id ${outcome.ia}`;
  });

  /* B14 / T14 — reintento tras respuesta perdida */
  await check(14, 'T14 Reenvío del mismo request_id no duplica', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const outcome = await page.evaluate(async ([base, id]) => {
      const make = () => ({
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ cliente: 'RETRY-BERTHA-NO-CONTAR', data: '2027-03-04', inicio: '08:00', fim: '09:00', endereco: 'x', tipo: 'Extra', responsaveis: [], obs: '', request_id: id }),
      });
      const a = await fetch(base + '/api/reservas', make());
      const b = await fetch(base + '/api/reservas', make());
      return { sa: a.status, sb: b.status, replayed: (await b.json()).replayed };
    }, [BASE, nodeCrypto.randomUUID()]);
    if (outcome.sa !== 201 || outcome.sb !== 201) throw new Error(`status ${outcome.sa}/${outcome.sb}`);
    if (outcome.replayed !== true) throw new Error('el reintento no se marcó replayed');
    const rows = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name = $1', ['RETRY-BERTHA-NO-CONTAR'],
    ));
    if (rows.rows[0].n !== 1) throw new Error(`filas: ${rows.rows[0].n}`);
    await withDb(async (client) => client.query('DELETE FROM public.service_requests WHERE contact_name = $1', ['RETRY-BERTHA-NO-CONTAR']));
    await context.close();
    return 'reintento → replayed=true, 1 fila';
  });

  /* B15 / T16 — pérdida de conexión conserva el formulario */
  await check(15, 'T16 Sin conexión: aviso claro y el formulario se conserva', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const data = await fillReservation(page);
    await context.setOffline(true);
    await page.click('#enviar');
    await waitForText(page, '#status', /não confirmado|sem conexão/i, 15000);
    const kept = await page.inputValue('#f-cliente');
    if (kept !== data.cliente) throw new Error('el formulario perdió los datos');
    const successVisible = await page.isVisible('#view-sucesso');
    if (successVisible) throw new Error('confirmación sin commit real');
    await context.setOffline(false);
    await awaitQuota('antes del reintento de B15');
    await page.click('#enviar');
    await waitForSuccess(page);
    await context.close();
    return 'error visible sin conexión, datos conservados, envío OK al reconectar';
  });

  /* B16 / T17 — WhatsApp */
  await check(16, 'T17 Enviar pelo WhatsApp abre wa.me con el resumen', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const data = await fillReservation(page);
    let captured = null;
    page.on('request', (req) => { if (req.url().includes('wa.me')) captured = req.url(); });
    await context.route('**wa.me/**', (route) => route.abort());
    await page.click('#whatsapp');
    for (let i = 0; i < 40 && !captured; i += 1) await page.waitForTimeout(250);
    if (!captured) throw new Error('no se intentó abrir wa.me');
    const decoded = decodeURIComponent(captured);
    if (!decoded.includes('NOVA RESERVA')) throw new Error('el resumen no viaja en el enlace');
    if (!decoded.includes(data.cliente)) throw new Error('falta el cliente en el resumen');
    await context.close();
    return 'wa.me/?text=… con el resumen completo (navegación interceptada)';
  });

  /* B17 / T21 — aislamiento de permisos */
  await check(17, 'T21 La sesión de Bertha no abre rutas administrativas (y viceversa)', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const asBertha = await page.evaluate(async (base) => {
      const res = await fetch(base + '/api/admin/overview', { credentials: 'include' });
      return res.status;
    }, BASE);
    if (asBertha !== 401) throw new Error(`cookie de Bertha en /admin/overview → ${asBertha}`);
    const { token } = await adminToken();
    const asAdmin = await fetch(`${BASE}/api/reservas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ cliente: 'X', tipo: 'Extra', request_id: nodeCrypto.randomUUID() }),
    });
    if (asAdmin.status !== 401) throw new Error(`token admin en /reservas → ${asAdmin.status}`);
    await context.close();
    return '401 en ambas direcciones';
  });

  /* B18 / T19 + T20 — conversión administrativa y fechas protegidas intactas */
  await check(18, 'T19/T20 Conversión en servicio confirmado sin tocar fechas protegidas', async () => {
    const before = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n, array_agg(id ORDER BY id) AS ids FROM public.tasks WHERE protected_date',
    ));
    const { token } = await adminToken();
    const employees = await (await fetch(`${BASE}/api/employees`)).json();
    const activeId = employees.employees.filter((e) => e.active)[0].id;
    const res = await fetch(`${BASE}/api/admin/requests/${createdId}/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ date: '2027-04-05', start_time: '08:00', end_time: '10:00', employee_ids: [activeId] }),
    });
    if (res.status !== 201) throw new Error(`conversión ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const after = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n, array_agg(id ORDER BY id) AS ids FROM public.tasks WHERE protected_date',
    ));
    if (after.rows[0].n !== before.rows[0].n) throw new Error('cambió el número de servicios protegidos');
    if (JSON.stringify(after.rows[0].ids) !== JSON.stringify(before.rows[0].ids)) throw new Error('cambiaron los ids protegidos');
    const row = await withDb(async (client) => client.query(
      'SELECT status, converted_task_id FROM public.service_requests WHERE id = $1', [createdId],
    ));
    if (row.rows[0].status !== 'agendado') throw new Error(`status ${row.rows[0].status}`);
    return `request #${createdId} → task #${row.rows[0].converted_task_id}; ${after.rows[0].n} protegidos intactos`;
  });

  /* B19 / T22 — manifest e instalación */
  await check(19, 'T22 Manifest válido: nombres, standalone, scope y PNG 192/512', async () => {
    const { context, page } = await newContext();
    await page.goto(BASE + RESERVAS);
    const manifest = await (await page.evaluate(async (base) => {
      const res = await fetch(base + '/reservas/manifest.webmanifest');
      return { status: res.status, body: await res.json() };
    }, BASE)).body;
    if (manifest.name !== 'Faxina Reservas') throw new Error(`name=${manifest.name}`);
    if (manifest.short_name !== 'Reservas') throw new Error(`short_name=${manifest.short_name}`);
    if (manifest.display !== 'standalone') throw new Error(`display=${manifest.display}`);
    if (manifest.scope !== './') throw new Error(`scope=${manifest.scope}`);
    const sizes = manifest.icons.map((i) => i.sizes);
    for (const need of ['192x192', '512x512']) {
      if (!sizes.includes(need)) throw new Error(`falta icono ${need}: ${sizes.join(',')}`);
    }
    for (const icon of manifest.icons.filter((i) => i.type === 'image/png')) {
      const res = await page.evaluate(async (href) => {
        const r = await fetch(new URL(href, document.baseURI).href);
        return { status: r.status, type: r.headers.get('content-type') };
      }, icon.src);
      if (res.status !== 200 || !String(res.type).includes('png')) throw new Error(`icono ${icon.src}: ${res.status} ${res.type}`);
    }
    const apple = await page.getAttribute('link[rel="apple-touch-icon"]', 'href');
    if (!apple) throw new Error('falta apple-touch-icon');
    const appleRes = await page.evaluate(async (href) => (await fetch(new URL(href, document.baseURI).href)).status, apple);
    if (appleRes !== 200) throw new Error(`apple-touch-icon ${appleRes}`);
    await context.close();
    return 'name/short_name/standalone/scope ✓ · PNG 192+512+apple 200 image/png';
  });

  /* B20 / T15 — límite de diez por minuto */
  await check(20, 'T15 Undécima reserva en un minuto → 429', async () => {
    await awaitQuota('antes de B20');
    const { context, page } = await newContext();
    await loginBertha(page);
    const ids = Array.from({ length: 11 }, () => nodeCrypto.randomUUID());
    const outcome = await page.evaluate(async ([base, ids]) => {
      const statuses = [];
      for (let i = 0; i < 11; i += 1) {
        const res = await fetch(base + '/api/reservas', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
          body: JSON.stringify({ cliente: `RATE-BERTHA-${i}`, data: '2027-05-05', inicio: '08:00', fim: '09:00', endereco: 'x', tipo: 'Extra', responsaveis: [], obs: '', request_id: ids[i] }),
        });
        statuses.push(res.status);
        if (res.status === 429) break;
      }
      return statuses;
    }, [BASE, ids]);
    const accepted = outcome.filter((s) => s === 201).length;
    const limited = outcome[outcome.length - 1];
    if (accepted !== 10) throw new Error(`aceptadas ${accepted}, esperadas 10`);
    if (limited !== 429) throw new Error(`último status ${limited}`);
    await withDb(async (client) => client.query('DELETE FROM public.service_requests WHERE contact_name LIKE $1', ['RATE-BERTHA-%']));
    await context.close();
    return '10 aceptadas y la siguiente 429';
  });

  /* B21 / T22 — Service Worker: alcance /reservas/, API sin interceptar */
  await check(21, 'T22 Service Worker limitado a /reservas/: la API y la agenda quedan fuera', async () => {
    const { context, page } = await newContext();
    await loginBertha(page);
    const swDeadline = Date.now() + 30000;
    while (Date.now() < swDeadline) {
      const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker?.controller));
      if (controlled) break;
      await page.waitForTimeout(500);
    }
    const info = await page.evaluate(async (base) => {
      const registration = await navigator.serviceWorker.getRegistration();
      const keys = await caches.keys();
      const shell = keys.length ? await (await caches.open(keys[0])).keys() : [];
      const apiHit = await fetch(base + '/api/health').then((r) => r.status).catch(() => 0);
      return { scope: registration?.scope ?? null, keys, cached: shell.map((r) => new URL(r.url).pathname), apiHit };
    }, BASE);
    if (!info.scope || !info.scope.endsWith('/reservas/')) throw new Error(`scope del SW: ${info.scope}`);
    if (info.scope !== BASE.replace(/^https?:\/\/[^/]+/, '') + '/reservas/') {
      // Sólo informativo: en local el scope absoluto es BASE + '/reservas/'.
      console.log(`::notice title=Bertha SW scope::${info.scope}`);
    }
    if (info.cached.some((path) => path.includes('/api/'))) throw new Error(`el SW guardó la API: ${info.cached.join(',')}`);
    if (info.apiHit !== 200) throw new Error(`la API dejó de responder bajo el SW: ${info.apiHit}`);
    // La agenda original no pasa por este SW: su registro no existe en ese origen/ruta.
    const agenda = await page.evaluate(async (base) => {
      const res = await fetch(base + '/');
      return { status: res.status, html: (await res.text()).slice(0, 400) };
    }, BASE);
    if (agenda.status !== 200 || /Faxina Reservas/.test(agenda.html)) throw new Error(`la agenda cambió: ${agenda.status}`);
    await context.close();
    return `scope ${info.scope} · cache ${info.keys.join(',')} sin API · agenda intacta`;
  });

  /* B22 / T24 — integridad de los datos reales + limpieza */
  await check(22, 'T24 Datos reales intactos y limpieza de la prueba', async () => {
    const snap = await withDb(async (client) => client.query(
      `SELECT
         (SELECT count(*)::int FROM public.employees WHERE active) AS employees,
         (SELECT count(*)::int FROM public.clients) AS clients,
         (SELECT count(*)::int FROM public.tasks WHERE protected_date) AS protected,
         (SELECT count(*)::int FROM public.task_clients) AS links`,
    ));
    const row = snap.rows[0];
    if (row.employees !== 4 || row.clients !== 7 || row.protected !== 6 || row.links !== 9) {
      throw new Error(`reales alterados: ${JSON.stringify(row)}`);
    }
    await withDb(async (client) => {
      await client.query(
        `DELETE FROM public.tasks WHERE id IN (
           SELECT converted_task_id FROM public.service_requests
            WHERE converted_task_id IS NOT NULL AND (contact_name LIKE $1 OR description LIKE $1))`,
        [`${PREFIX}%`],
      );
      await client.query(
        'DELETE FROM public.service_requests WHERE contact_name LIKE $1 OR description LIKE $1',
        [`${PREFIX}%`],
      );
      await client.query('DELETE FROM public.bertha_sessions WHERE created_at >= $1', [SUITE_START]);
      await client.query("DELETE FROM public.login_attempts WHERE username = 'bertha'");
      await client.query('DELETE FROM public.admin_users WHERE username LIKE $1', ['e2e_admin_bertha_%']);
    });
    const left = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name LIKE $1', [`${PREFIX}%`],
    ));
    if (left.rows[0].n !== 0) throw new Error(`residuos: ${left.rows[0].n}`);
    return `reales intactos (4/7/6/9) y 0 residuos de ${PREFIX}`;
  });

  await browser.close();
}

await main().catch((err) => {
  record(0, 'ejecución del arnés Bertha', 'FAIL', err.message.slice(0, 300));
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
fs.writeFileSync(path.join(ARTIFACTS, 'bertha-report.json'), JSON.stringify({ suite: 'bertha-browser', base: BASE, pass, fail, results }, null, 2));
console.log(`::notice title=Bertha (Chromium)::total=${results.length} pass=${pass} fail=${fail}`);
console.log(`Bertha Chromium: total=${results.length} pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
