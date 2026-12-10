// tests/e2e/dom-bertha.mjs — «Faxina Reservas» (Bertha): el frontend REAL en un DOM real.
//
// QUÉ ES
// ------
// Carga `site/reservas/index.html` en jsdom y ejecuta de verdad `site/reservas/reservas.js`
// contra la aplicación en marcha (`--base`) y la base de datos EFÍMERA. Verifica la UX
// exacta que pidió el dueño («Olá, Bertha!», «Nova reserva», «Enviar reserva», «Enviar pelo
// WhatsApp», «Reserva enviada com sucesso!»), el multi-select de responsables reales, la
// validación de horarios, los datos opcionales pendientes, la idempotencia del request_id,
// el guard de doble clic, la ausencia de funciones administrativas y que el código privado
// no quede en ningún almacenamiento visible para la página.
//
// QUÉ NO ES
// ---------
// jsdom no tiene motor de layout: tamaños, CSS aplicado, instalación PWA y capturas vienen
// de tests/e2e/browser-bertha.mjs (Chromium) en el mismo job de GitHub Actions.
//
// Uso: node tests/e2e/dom-bertha.mjs [--base http://localhost:3000]
// Escribe tests/e2e/artifacts/bertha-dom-report.json y sale con 1 si algo falla.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM, VirtualConsole } from 'jsdom';

const require = createRequire(import.meta.url);
const { withDb } = require('../../lib/db.js');

const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};
const BASE = (argValue('--base') || process.env.E2E_BASE || 'http://localhost:3000').replace(/\/$/, '');
const KEY = String(process.env.BERTHA_RESERVATION_KEY || '');
const ARTIFACTS = path.resolve('tests/e2e/artifacts');
fs.mkdirSync(ARTIFACTS, { recursive: true });

const HARNESS_START = new Date();
const TAG = `dom${Date.now().toString(36).slice(-5).toUpperCase()}`;
const PREFIX = `[E2E]-BerthaD${TAG}`;
const REAL_EMPLOYEES = ['Mirna', 'Melisa', 'Naty', 'Tony'];

const results = [];
const consoleErrors = [];
let failures = 0;

function record(n, requirement, status, detail = null, error = null) {
  results.push({ n, requirement, status, detail, error, mode: 'jsdom (sin layout)' });
  if (status === 'FAIL') failures += 1;
  const line = `${status} · DB${String(n).padStart(2, '0')} ${requirement}${detail ? ' · ' + detail : ''}${error ? ' · ERRO: ' + error : ''}`;
  if (status === 'PASS') console.log(`::notice title=Bertha DOM DB${String(n).padStart(2, '0')}::${line}`);
  else console.log(`::error title=Bertha DOM DB${String(n).padStart(2, '0')}::${line}`);
  console.log(line);
}

async function check(n, requirement, fn) {
  try {
    const detail = await fn();
    record(n, requirement, 'PASS', detail ?? null);
  } catch (err) {
    record(n, requirement, 'FAIL', null, String(err?.message || err).slice(0, 300));
  }
}

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const text = (node) => (node?.textContent || '').replace(/\s+/g, ' ').trim();
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(times = 40, ms = 25) { for (let i = 0; i < times; i += 1) await tick(ms); }

/* ------------------------------------------------------------------ entorno */

const html = fs.readFileSync(path.resolve('site/reservas/index.html'), 'utf8');
const virtualConsole = new VirtualConsole();
const navigationAttempts = [];
virtualConsole.on('jsdomError', (err) => {
  // jsdom no navega: el intento de abrir wa.me llega como «Not implemented: navigation».
  if (/Not implemented: navigation/i.test(err.message)) navigationAttempts.push(err.message);
  else consoleErrors.push(`jsdomError: ${err.message}`);
});
virtualConsole.on('error', (...parts) => consoleErrors.push(parts.map(String).join(' ')));

const dom = new JSDOM(html, {
  url: `${BASE}/reservas/`,
  pretendToBeVisual: true,
  runScripts: 'outside-only',
  virtualConsole,
});
const { window } = dom;
const { document } = window;

/* Tarro de cookies del arnés: la cookie de sesión es HttpOnly, así que la página
   nunca la ve (se comprueba en DB05) pero el servidor sí la necesita. */
const jar = new Map();
const requests = [];
const nodeFetch = globalThis.fetch; // el fetch real de Node, antes de instalar el shim
async function harnessFetch(input, init = {}) {
  const raw = typeof input === 'string' ? input : input.url;
  const url = new URL(raw, `${BASE}/reservas/`).href;
  const method = (init.method || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase();
  requests.push({ method, url, body: init.body ? String(init.body) : null });
  const headers = new Headers(init.headers || {});
  if (jar.size) headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
  const response = await nodeFetch(url, { ...init, method, headers });
  for (const cookie of response.headers.getSetCookie ? response.headers.getSetCookie() : []) {
    const [pair, ...attrs] = cookie.split(';');
    const index = pair.indexOf('=');
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    const expired = !value || /max-age=0/i.test(attrs.join(';')) || /expires=Thu, 01 Jan 1970/i.test(attrs.join(';'));
    if (expired) jar.delete(name); else jar.set(name, value);
  }
  return response;
}
window.fetch = harnessFetch;
// reservas.js se importa como módulo de Node: resuelve `fetch` en globalThis.
Object.defineProperty(globalThis, 'fetch', { value: harnessFetch, writable: true, configurable: true });
if (!window.matchMedia) window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });

for (const key of [
  'window', 'document', 'navigator', 'location', 'sessionStorage', 'localStorage', 'history',
  'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'HTMLAnchorElement',
  'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
  'FormData', // reservas.js hace `new FormData(form)`: debe ser la de jsdom, no la de undici
  'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia',
]) {
  if (window[key] !== undefined) {
    Object.defineProperty(globalThis, key, { value: window[key], writable: true, configurable: true });
  }
}
globalThis.self = window;
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
globalThis.dispatchEvent = window.dispatchEvent.bind(window);

const qs = (selector) => document.querySelector(selector);
const qsa = (selector) => [...document.querySelectorAll(selector)];
const visible = (node) => Boolean(node) && !node.hidden;

function fillForm(over = {}) {
  const data = {
    cliente: `${PREFIX} ${Math.random().toString(36).slice(2, 7)}`,
    data: '2027-02-11',
    inicio: '09:00',
    fim: '11:00',
    endereco: 'Rua Bertha, 10',
    tipo: 'Extra',
    obs: 'prueba DOM',
    ...over,
  };
  const set = (selector, value) => {
    const node = qs(selector);
    assert(node, `campo ausente: ${selector}`);
    node.value = value;
    node.dispatchEvent(new window.Event('input', { bubbles: true }));
    node.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  set('#f-cliente', data.cliente);
  set('#f-data', data.data);
  set('#f-inicio', data.inicio);
  set('#f-fim', data.fim);
  set('#f-endereco', data.endereco);
  set('#f-tipo', data.tipo);
  set('#f-obs', data.obs);
  return data;
}

/* El límite real es de 10 reservas por minuto. El arnés de Chromium del mismo job
   cierra con su prueba de límite, así que se espera a que la ventana ruede antes de
   crear: no se debilita el límite, se evita que otro arnés falsee el resultado. */
async function awaitQuota(label = '') {
  for (let i = 0; i < 24; i += 1) {
    const row = await withDb(async (client) => client.query(
      "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND created_at > now() - interval '1 minute'",
    ));
    if (row.rows[0].n === 0) return;
    if (i === 0) console.log(`::notice title=Bertha DOM cuota::esperando ventana libre (${row.rows[0].n} reservas en el último minuto) ${label}`);
    await tick(5000);
  }
  throw new Error('la ventana de 10 reservas/min no se vació en 2 minutos');
}

async function login(key = KEY) {
  qs('#codigo').value = key;
  qs('#form-acesso button[type="submit"]').click();
  await settle();
}

async function submit() {
  qs('#reserva').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
}

const createdIds = [];
const createdContacts = [];

/* ------------------------------------------------------- ejecución del sitio */

await import(pathToFileURL(path.resolve('site/reservas/reservas.js')).href);
await settle(60);

/* ------------------------------------------------------------------- controles */

await check(1, 'Estructura y textos exactos de la pantalla de Bertha', () => {
  assert(text(qs('#view-acesso h1')) === 'Olá, Bertha!', `título de acceso: "${text(qs('#view-acesso h1'))}"`);
  assert(text(qs('#view-app .view__title')) === 'Nova reserva', `título del formulario: "${text(qs('#view-app .view__title'))}"`);
  assert(text(qs('#enviar')) === 'Enviar reserva', `botón principal: "${text(qs('#enviar'))}"`);
  assert(text(qs('#whatsapp')) === 'Enviar pelo WhatsApp', `botón secundario: "${text(qs('#whatsapp'))}"`);
  assert(text(qs('#view-sucesso .success__title')) === 'Reserva enviada com sucesso!', `confirmación: "${text(qs('#view-sucesso .success__title'))}"`);
  assert(visible(qs('#view-acesso')) && !visible(qs('#view-app')) && !visible(qs('#view-sucesso')), 'estado inicial: sólo el acceso visible');
  return '«Olá, Bertha!», «Nova reserva», «Enviar reserva», «Enviar pelo WhatsApp», «Reserva enviada com sucesso!»';
});

await check(2, 'Los ocho campos pedidos existen con su etiqueta', () => {
  const expected = [
    ['#f-cliente', 'Nome do cliente'],
    ['#f-data', 'Data da faxina'],
    ['#f-inicio', 'Horário inicial'],
    ['#f-fim', 'Horário final'],
    ['#f-endereco', 'Endereço'],
    ['#f-tipo', 'Tipo de faxina'],
    ['#responsaveis', 'Responsáveis sugeridos'],
    ['#f-obs', 'Observações'],
  ];
  for (const [selector, label] of expected) {
    const node = qs(selector);
    assert(node, `falta el campo ${selector}`);
    const wrapper = node.closest('label') || node.closest('.field') || node.parentElement?.parentElement;
    assert(text(wrapper).includes(label), `etiqueta "${label}" ausente cerca de ${selector} (${text(wrapper).slice(0, 60)})`);
  }
  assert(qs('#f-data').type === 'date', 'Data da faxina debe ser un selector de fecha');
  assert(qs('#f-inicio').type === 'time' && qs('#f-fim').type === 'time', 'los horarios deben ser selectores de hora');
  return '8 campos con etiqueta y tipo correcto';
});

await check(3, 'Tipo de faxina ofrece exactamente Fixo/Extra', () => {
  const options = qsa('#f-tipo option').map((node) => ({ value: node.value, label: text(node) }));
  assert(options.length === 2, `opciones: ${JSON.stringify(options)}`);
  const labels = options.map((o) => o.label).join('|');
  assert(/fixo/i.test(labels) && /extra/i.test(labels), `etiquetas: ${labels}`);
  assert(options.every((o) => ['extra', 'cliente fixo'].includes(o.value.toLowerCase())), `valores: ${JSON.stringify(options)}`);
  return labels;
});

await check(4, 'Ninguna función administrativa en la pantalla de Bertha', () => {
  const forbidden = qsa('button, a[href], [role="button"]').filter((node) => /admin|painel|pend[eê]ncia|funcion[aá]ri|editar servi|excluir|relat[oó]ri/i.test(`${text(node)} ${node.getAttribute('href') || ''}`));
  assert(forbidden.length === 0, `controles administrativos: ${forbidden.map((n) => text(n)).join(', ')}`);
  const source = fs.readFileSync(path.resolve('site/reservas/reservas.js'), 'utf8');
  assert(!source.includes('/api/admin'), 'reservas.js referencia rutas administrativas');
  assert(!/ADMIN_TOKEN|adminToken|Bearer/.test(source), 'reservas.js maneja tokens de administrador');
  const htmlSource = fs.readFileSync(path.resolve('site/reservas/index.html'), 'utf8');
  assert(!htmlSource.includes('/api/admin'), 'index.html referencia rutas administrativas');
  return 'sin botones, enlaces ni llamadas administrativas';
});

await check(5, 'El código privado no queda en ningún almacenamiento visible', async () => {
  await login('codigo-inventado-dom');
  assert(text(qs('#acesso-status')).length > 0, 'no hay aviso de rechazo');
  assert(!visible(qs('#view-app')), 'la aplicación se abrió con un código erróneo');
  jar.clear();
  await login(KEY);
  assert(visible(qs('#view-app')), `la sesión no abrió el formulario (${text(qs('#acesso-status'))})`);
  assert(qs('#codigo').value === '', 'el código sigue escrito en el campo');
  const stores = {
    localStorage: Object.keys(window.localStorage),
    sessionStorage: Object.keys(window.sessionStorage),
    cookie: document.cookie,
  };
  for (const [name, keys] of Object.entries(stores)) {
    const values = name === 'cookie' ? [keys] : keys.map((k) => window[name].getItem(k));
    assert(!values.some((value) => String(value).includes(KEY)), `el código aparece en ${name}`);
    assert(values.every((value) => !value || String(value).length === 0), `quedó algo en ${name}`);
  }
  assert(document.cookie === '', `cookie legible para la página: ${document.cookie}`);
  assert(jar.has('bertha_session'), 'el servidor no entregó cookie de sesión');
  return 'HttpOnly confirmada: la página no ve la cookie y no hay rastro del código';
});

await check(6, 'Responsáveis sugeridos: los 4 funcionarios reales como multi-select', () => {
  const boxes = qsa('#responsaveis .chip input[type="checkbox"]');
  assert(boxes.length === 4, `opciones: ${boxes.length}`);
  const names = boxes.map((node) => node.dataset.employeeName);
  for (const expected of REAL_EMPLOYEES) assert(names.includes(expected), `falta ${expected}`);
  for (const box of boxes) assert(/^\d+$/.test(box.value), `value no numérico: ${box.value}`);
  const mirna = boxes.find((node) => node.dataset.employeeName === 'Mirna');
  mirna.click();
  assert(mirna.checked && mirna.closest('.chip').getAttribute('aria-pressed') === 'true', 'el chip no refleja la selección');
  const naty = boxes.find((node) => node.dataset.employeeName === 'Naty');
  naty.click();
  assert(qsa('#responsaveis .chip input:checked').length === 2, 'no se pueden marcar varios a la vez');
  mirna.click();
  assert(qsa('#responsaveis .chip input:checked').length === 1, 'no se puede desmarcar');
  return 'Mirna+Melisa+Naty+Tony, selección múltiple y deselección';
});

await check(7, 'Horario final anterior al inicial: se rechaza sin llamar al servidor', async () => {
  const before = requests.length;
  fillForm({ fim: '08:00' });
  await submit();
  assert(/posterior ao inicial/i.test(text(qs('#status'))), `aviso: "${text(qs('#status'))}"`);
  assert(!visible(qs('#view-sucesso')), 'confirmó una reserva inválida');
  assert(requests.length === before, 'se envió a la API pese a la validación');
  return 'validación en el navegador, cero peticiones';
});

await check(8, 'Sólo un horario informado: se pide completar o dejar ambos en blanco', async () => {
  const before = requests.length;
  fillForm({ fim: '' });
  await submit();
  assert(/dois hor[aá]rios/i.test(text(qs('#status'))), `aviso: "${text(qs('#status'))}"`);
  assert(requests.length === before, 'se envió a la API con horarios incompletos');
  return '«Informe os dois horários ou deixe ambos em branco.»';
});

await check(9, 'Reserva completa: confirmación, PostgreSQL, origen bertha y sugeridos', async () => {
  await awaitQuota('DB9');
  const melisa = qsa('#responsaveis .chip input').find((node) => node.dataset.employeeName === 'Melisa');
  melisa.checked = false;
  melisa.dispatchEvent(new window.Event('change', { bubbles: true }));
  const tony = qsa('#responsaveis .chip input').find((node) => node.dataset.employeeName === 'Tony');
  if (!tony.checked) tony.click();
  const data = fillForm({ obs: 'prueba DOM completa' });
  createdContacts.push(data.cliente);
  const naty = qsa('#responsaveis .chip input').find((node) => node.dataset.employeeName === 'Naty');
  if (!naty.checked) naty.click();
  await submit();
  assert(visible(qs('#view-sucesso')), `no confirmó: "${text(qs('#status'))}"`);
  assert(text(qs('#sucesso-detail')).includes('Pendências'), `detalle: "${text(qs('#sucesso-detail'))}"`);
  const row = await withDb(async (client) => client.query(
    `SELECT id, origin, status, suggested_employee_ids, description,
            to_char(preferred_date, 'YYYY-MM-DD') AS preferred_date,
            to_char(preferred_start, 'HH24:MI') AS preferred_start,
            to_char(preferred_end, 'HH24:MI') AS preferred_end
       FROM public.service_requests WHERE contact_name = $1`, [data.cliente],
  ));
  assert(row.rows.length === 1, `filas: ${row.rows.length}`);
  const saved = row.rows[0];
  createdIds.push(Number(saved.id));
  assert(saved.origin === 'bertha', `origin=${saved.origin}`);
  assert(saved.status === 'novo', `status=${saved.status}`);
  assert(
    saved.preferred_date === '2027-02-11' && saved.preferred_start === '09:00' && saved.preferred_end === '11:00',
    `horarios persistidos: ${JSON.stringify([saved.preferred_date, saved.preferred_start, saved.preferred_end])}`,
  );
  assert(saved.suggested_employee_ids.length === 2, `sugeridos: ${JSON.stringify(saved.suggested_employee_ids)}`);
  assert(/Bertha/.test(saved.description), `descripción: ${saved.description}`);
  return `request #${saved.id} origin=bertha status=novo · 2 sugeridos · confirmado sólo tras el commit`;
});

await check(10, '«Fazer outra reserva» limpia el formulario al instante', () => {
  qs('#outra').click();
  assert(visible(qs('#view-app')), 'no volvió al formulario');
  assert(qs('#f-cliente').value === '' && qs('#f-obs').value === '', 'quedaron datos de la reserva anterior');
  assert(qsa('#responsaveis .chip input:checked').length === 0, 'quedaron responsables marcados');
  return 'formulario vacío y listo para otra reserva';
});

await check(11, 'Datos opcionales en blanco: queda pendiente sin inventar nada', async () => {
  await awaitQuota('DB11');
  const data = fillForm({ data: '', inicio: '', fim: '' });
  createdContacts.push(data.cliente);
  await submit();
  assert(visible(qs('#view-sucesso')), `no confirmó: "${text(qs('#status'))}"`);
  assert(/a confirmar/i.test(text(qs('#sucesso-detail'))), `detalle: "${text(qs('#sucesso-detail'))}"`);
  const row = await withDb(async (client) => client.query(
    'SELECT id, preferred_date, preferred_start, preferred_end, status FROM public.service_requests WHERE contact_name = $1',
    [data.cliente],
  ));
  const saved = row.rows[0];
  createdIds.push(Number(saved.id));
  assert(!saved.preferred_date && !saved.preferred_start && !saved.preferred_end, 'se inventaron datos pendientes');
  assert(saved.status === 'novo', `status=${saved.status}`);
  qs('#outra').click();
  return `request #${saved.id} con fecha y horarios NULL, status novo`;
});

await check(12, 'Doble clic en Enviar: un único envío y una única fila', async () => {
  await awaitQuota('DB12');
  const data = fillForm();
  createdContacts.push(data.cliente);
  const before = requests.filter((r) => r.method === 'POST' && r.url.endsWith('/api/reservas')).length;
  qs('#enviar').click();
  qs('#enviar').click();
  qs('#reserva').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle(80);
  const sent = requests.filter((r) => r.method === 'POST' && r.url.endsWith('/api/reservas') && (r.body || '').includes(data.cliente));
  assert(sent.length === 1, `POST enviados: ${sent.length} (antes ${before})`);
  const row = await withDb(async (client) => client.query(
    'SELECT id FROM public.service_requests WHERE contact_name = $1', [data.cliente],
  ));
  assert(row.rows.length === 1, `filas: ${row.rows.length}`);
  createdIds.push(Number(row.rows[0].id));
  qs('#outra').click();
  return '1 POST y 1 fila pese al triple disparo';
});

await check(13, 'Reintento tras fallo de red: mismo request_id, sin duplicar', async () => {
  await awaitQuota('DB13');
  const data = fillForm();
  createdContacts.push(data.cliente);
  let blocked = true;
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, `${BASE}/reservas/`).href;
      if (blocked && url.endsWith('/api/reservas') && (init.method || 'GET') === 'POST') {
        requests.push({ method: 'POST', url, body: init.body ? String(init.body) : null, blocked: true });
        throw new TypeError('Failed to fetch');
      }
      return harnessFetch(input, init);
    },
    writable: true,
    configurable: true,
  });
  await submit();
  assert(/n[aã]o confirmado/i.test(text(qs('#status'))), `aviso de fallo: "${text(qs('#status'))}"`);
  assert(!visible(qs('#view-sucesso')), 'confirmó sin commit real');
  assert(qs('#f-cliente').value === data.cliente, 'el formulario perdió los datos');
  const firstId = requests.filter((r) => r.method === 'POST' && (r.body || '').includes(data.cliente)).pop();
  blocked = false;
  await submit();
  const secondId = requests.filter((r) => r.method === 'POST' && (r.body || '').includes(data.cliente)).pop();
  assert(firstId && secondId, 'no se registraron los dos intentos');
  const requestIdOf = (entry) => JSON.parse(entry.body).request_id;
  assert(requestIdOf(firstId) === requestIdOf(secondId), 'el reintento cambió de request_id');
  assert(visible(qs('#view-sucesso')), 'el reintento no confirmó');
  const row = await withDb(async (client) => client.query(
    'SELECT id FROM public.service_requests WHERE contact_name = $1', [data.cliente],
  ));
  assert(row.rows.length === 1, `filas tras el reintento: ${row.rows.length}`);
  createdIds.push(Number(row.rows[0].id));
  Object.defineProperty(globalThis, 'fetch', { value: harnessFetch, writable: true, configurable: true });
  qs('#outra').click();
  return `request_id ${requestIdOf(secondId).slice(0, 8)}… reutilizado → 1 fila`;
});

await check(14, 'WhatsApp: resumen completo y ninguna escritura en la base', async () => {
  const data = fillForm();
  const postsBefore = requests.filter((r) => r.method === 'POST' && r.url.endsWith('/api/reservas')).length;
  // «Copiar» usa el mismo constructor de texto que «Enviar pelo WhatsApp».
  let copied = null;
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: async (value) => { copied = value; } },
    configurable: true,
    writable: true,
  });
  qs('#copiar').click();
  await settle();
  assert(copied, 'el botón de copiar no produjo texto');
  const brDate = data.data.split('-').reverse().join('/');
  for (const piece of ['NOVA RESERVA', data.cliente, brDate, data.inicio, data.fim, data.endereco, 'Pendente de confirmação']) {
    assert(copied.includes(piece), `falta "${piece}" en el resumen`);
  }
  const navBefore = navigationAttempts.length;
  qs('#whatsapp').click();
  await settle();
  assert(navigationAttempts.length > navBefore, '«Enviar pelo WhatsApp» no intentó abrir el enlace');
  assert(/Confirme o envio no WhatsApp/.test(text(qs('#status'))), `aviso: "${text(qs('#status'))}"`);
  const postsAfter = requests.filter((r) => r.method === 'POST' && r.url.endsWith('/api/reservas')).length;
  assert(postsAfter === postsBefore, 'WhatsApp creó una reserva en la base');
  return `resumen con cliente/fecha/horarios/dirección; navegación a wa.me; 0 escrituras`;
});

await check(15, 'PWA: manifest enlazado, iconos y metadatos móviles', async () => {
  const link = qs('link[rel="manifest"]');
  assert(link, 'falta <link rel="manifest">');
  const manifestUrl = new URL(link.getAttribute('href'), `${BASE}/reservas/`).href;
  const manifest = await (await fetch(manifestUrl)).json();
  assert(manifest.name === 'Faxina Reservas', `name=${manifest.name}`);
  assert(manifest.short_name === 'Reservas', `short_name=${manifest.short_name}`);
  assert(manifest.display === 'standalone', `display=${manifest.display}`);
  assert(manifest.scope === './' && manifest.start_url === './', `scope=${manifest.scope} start_url=${manifest.start_url}`);
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert(sizes.includes('192x192') && sizes.includes('512x512'), `iconos: ${sizes.join(',')}`);
  assert(qs('meta[name="viewport"]'), 'falta el viewport móvil');
  const apple = qs('link[rel="apple-touch-icon"]');
  assert(apple, 'falta apple-touch-icon');
  const appleStatus = await (await fetch(new URL(apple.getAttribute('href'), `${BASE}/reservas/`).href)).status;
  assert(appleStatus === 200, `apple-touch-icon ${appleStatus}`);
  return 'manifest válido (Faxina Reservas/Reservas/standalone/scope ./) + iconos 192/512 + apple-touch-icon 200';
});

await check(16, 'Cerrar sesión: la cookie muere y vuelve el acceso', async () => {
  await login(KEY);
  assert(visible(qs('#view-app')), 'no recuperó la sesión');
  qs('#sair').click();
  await settle();
  assert(visible(qs('#view-acesso')), 'no volvió a la pantalla de acceso');
  assert(!jar.has('bertha_session'), 'la cookie de sesión sigue viva');
  const stored = await withDb(async (client) => client.query(
    'SELECT count(*)::int AS n FROM public.bertha_sessions WHERE revoked_at IS NULL AND expires_at > now()',
  ));
  return `sesión cerrada; ${stored.rows[0].n} sesión(es) activa(s) restantes del arnés`;
});

/* ------------------------------------------------------------------ limpieza */

await check(17, 'Limpieza: se retiran las reservas creadas por esta prueba', async () => {
  await withDb(async (client) => {
    await client.query('DELETE FROM public.service_requests WHERE contact_name LIKE $1', [`${PREFIX}%`]);
    await client.query("DELETE FROM public.login_attempts WHERE username = 'bertha'");
    await client.query('DELETE FROM public.bertha_sessions WHERE created_at >= $1', [HARNESS_START]);
  });
  const left = await withDb(async (client) => client.query(
    'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name LIKE $1', [`${PREFIX}%`],
  ));
  assert(left.rows[0].n === 0, `residuos: ${left.rows[0].n}`);
  return `0 residuos de ${PREFIX} (${createdIds.length} ids creados y retirados)`;
});

if (consoleErrors.length) {
  record('console', 'Sin errores de consola en la página de Bertha', 'FAIL', null, consoleErrors.slice(0, 3).join(' | '));
} else {
  record('console', 'Sin errores de consola en la página de Bertha', 'PASS', 'jsdom no registró errores');
}

const total = results.length;
const pass = results.filter((r) => r.status === 'PASS').length;
fs.writeFileSync(path.join(ARTIFACTS, 'bertha-dom-report.json'), JSON.stringify({
  suite: 'bertha-dom', base: BASE, summary: { total, pass, fail: failures }, results,
}, null, 2));
console.log(`Bertha DOM (jsdom): total=${total} pass=${pass} fail=${failures}`);
process.exit(failures ? 1 : 0);
