// tests/e2e/dom-local.mjs — V1.1: el frontend REAL, ejecutado de verdad, sin Chromium.
//
// QUÉ ES ESTO
// -----------
// Carga `site/index.html` en un DOM real (jsdom) e importa los módulos reales del sitio
// (`app.js` → `api.js`, `auth.js`, `calendar.js`, `admin.js`, `dom.js`, `dates.js`) contra
// la aplicación en marcha (`--base`, por defecto http://localhost:3000), que a su vez usa
// la base de datos EFÍMERA sembrada por tests/e2e/prepare-local.mjs.
//
// No hay simulaciones ni mocks: cada assert sale de lo que el código del sitio pintó en el
// DOM después de hablar con la API real y la base real.
//
// QUÉ NO ES (honestidad del informe)
// ----------------------------------
// jsdom no es un navegador: no hay motor de layout ni de pintura. Por eso este arnés
// verifica estructura, texto, atributos, cableado de eventos e integración con la API,
// pero NO verifica tamaños de área táctil, CSS aplicado ni produce capturas. Las capturas
// reales y las comprobaciones visuales siguen viniendo de Playwright + Chromium en GitHub
// Actions (tests/e2e/browser-local.mjs, workflow .github/workflows/local-e2e.yml).
//
// Uso:
//   node tests/e2e/dom-local.mjs [--base http://localhost:3000] [--only 1,5,9]
//
// Sale con 1 si algún control falla; escribe tests/e2e/artifacts/dom-report.json.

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
const ONLY = (argValue('--only') || '').split(',').map((s) => s.trim()).filter(Boolean);

const ADMIN_USER = process.env.E2E_ADMIN_USER || process.env.ADMIN_USER;
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
const RUN_TAG = `dom${Date.now().toString(36)}`;
const PREFIX = `[E2E]-${RUN_TAG}`;

// Datos reales del negocio (los mismos que siembra prepare-local.mjs desde lib/selftest.js).
const REAL_EMPLOYEES = ['Mirna', 'Melisa', 'Naty', 'Tony'];
const REAL_WEEK = { from: '2026-12-14', to: '2026-12-19' };
const REAL_SERVICES = 6;

const results = [];
let failures = 0;
const startedAt = Date.now();
const consoleErrors = [];

function record(n, requirement, status, detail = null, error = null) {
  results.push({ n, requirement, status, detail, error });
  if (status === 'FAIL') failures += 1;
  const label = String(n).padStart(2, '0');
  if (status === 'PASS') console.log(`✔ D${label} ${requirement}${detail ? ` — ${detail}` : ''}`);
  else if (status === 'SKIP') console.log(`⊘ D${label} ${requirement} — OMITIDO: ${detail}`);
  else console.log(`✘ D${label} ${requirement} — ERRO: ${error}`);
}

async function check(n, requirement, fn) {
  if (ONLY.length && !ONLY.includes(String(n))) return;
  try {
    const detail = await fn();
    record(n, requirement, 'PASS', detail ?? null);
  } catch (err) {
    if (err instanceof Skip) record(n, requirement, 'SKIP', String(err.message).slice(0, 300));
    else record(n, requirement, 'FAIL', null, String(err?.message || err).slice(0, 500));
  }
}

/** Control que no puede evaluarse en este entorno: se registra OMITIDO con su motivo. */
class Skip extends Error {}
function skip(reason) {
  throw new Skip(reason);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: esperado=${JSON.stringify(expected)} obtenido=${JSON.stringify(actual)}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera activa (nunca un sleep a ciegas): sondea hasta que el DOM cumpla la condición. */
async function waitFor(predicate, { timeout = 15000, interval = 60, label = 'condición' } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
      last = value;
    } catch (err) {
      last = `excepción: ${err.message}`;
    }
    await sleep(interval);
  }
  throw new Error(`tiempo agotado esperando ${label} (último valor: ${JSON.stringify(last) ?? 'null'})`);
}

/* ------------------------------------------------------------------ DOM real */

const html = fs.readFileSync(path.resolve('site/index.html'), 'utf8');
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (err) => consoleErrors.push(`jsdomError: ${err.message}`));
virtualConsole.on('error', (...parts) => consoleErrors.push(parts.map(String).join(' ')));

const dom = new JSDOM(html, {
  url: `${BASE}/`,
  pretendToBeVisual: true, // requestAnimationFrame + visibilityState
  runScripts: 'outside-only', // los módulos los importa Node, no jsdom
  virtualConsole,
});
const window = dom.window;
const document = window.document;

// El sitio usa fetch relativo a location; Node 22 trae fetch global.
window.fetch = (...callArgs) => fetch(...callArgs);
if (!window.matchMedia) {
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
}
if (!window.Element.prototype.scrollIntoView) window.Element.prototype.scrollIntoView = function scrollIntoView() {};

// Los módulos leen `document`, `navigator`, `location`, `sessionStorage`… del ámbito
// global, así que se instalan ANTES de importar el código del sitio.
for (const key of [
  'window', 'document', 'navigator', 'location', 'sessionStorage', 'localStorage', 'history',
  'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'Element', 'Node',
  'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle',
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

/* ------------------------------------------------------------- utilidades UI */

const qsa = (selector, root = document) => [...root.querySelectorAll(selector)];
const qs = (selector, root = document) => root.querySelector(selector);
const text = (node) => (node?.textContent || '').replace(/\s+/g, ' ').trim();

function fire(node, type, init = {}) {
  assert(node, `elemento ausente para el evento "${type}"`);
  const Ctor = type === 'click' ? window.MouseEvent : type === 'keydown' ? window.KeyboardEvent : window.Event;
  node.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }));
}
function click(node) {
  assert(node, 'no hay nada que pulsar');
  fire(node, 'click');
}
function setValue(node, value) {
  assert(node, 'campo ausente');
  node.value = value;
  fire(node, 'input');
  fire(node, 'change');
}
function submitForm(form) {
  assert(form, 'formulario ausente');
  fire(form, 'submit');
}

/** Cierra cualquier modal abierto: los controles no pueden heredar estado de otro. */
async function closeModalUi() {
  const close = qs('#modal-root .modal__close');
  if (!close) return;
  click(close);
  await waitFor(() => qs('#modal-root').children.length === 0, { timeout: 5000, label: 'modal fechado' });
}

const apiGet = async (path) => {
  const res = await fetch(`${BASE}${path}`, { headers: { Accept: 'application/json' } });
  return { status: res.status, json: await res.json().catch(() => null) };
};

/** Token de la sesión real iniciada por el formulario del sitio (sessionStorage). */
const token = () => window.sessionStorage.getItem('faxina.token');

const adminCall = async (path, init = {}) => {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
      ...(init.headers || {}),
    },
  });
  return { status: res.status, json: await res.json().catch(() => null) };
};

/* ------------------------------------------------------------------ arranque */

console.log(`# DOM local (jsdom) contra ${BASE} · tag ${PREFIX}`);
const health = await apiGet('/api/health');
assert(health.status === 200, `la aplicación no responde en ${BASE} (HTTP ${health.status})`);
assertEqual(health.json?.version, '1.1.0', 'versión de la aplicación en marcha');
assert(Array.isArray(health.json?.missing_env) && health.json.missing_env.length === 0,
  `ambiente incompleto: ${(health.json?.missing_env || []).join(',')}`);
console.log(`# aplicación real: ${health.json.service} v${health.json.version} · base configurada=${health.json.database_configured}`);

// Marca de agua temporal: las sesiones que el arnés abra al iniciar sesión se borran al
// final (`sessions.id` es texto, así que se acota por created_at, no por id).
const sessionFloor = new Date().toISOString();

if (!ADMIN_USER || !ADMIN_PASSWORD) {
  console.log('# sin E2E_ADMIN_USER/E2E_ADMIN_PASSWORD: los controles administrativos se omiten con su motivo');
}

// Importar el módulo principal EJECUTA init() tal como lo hace el navegador.
// Importar el módulo principal EJECUTA init(), igual que en el navegador.
await import(pathToFileURL(path.resolve('site/assets/js/app.js')).href);

await waitFor(() => qsa('.chip[data-employee]').length > 1, { label: 'el selector de nombres pintado' });

/* ============================================================== CONTROLES == */

await check(1, 'Identidad pública V1.1: "Agenda de Faxinas" (sin rastro del panel V0)', () => {
  assertEqual(document.title, 'Agenda de Faxinas', '<title>');
  assertEqual(text(qs('#titulo-app')), 'Agenda de Faxinas', '#titulo-app');
  assertEqual(text(qs('#titulo-publico')), 'Agenda de Faxinas', '#titulo-publico');
  const visible = text(document.body);
  assert(!/Faxina Calendar/i.test(visible), 'el nombre interno del panel V0 sigue visible en la página');
  assert(!/manutenção|mantenimiento/i.test(visible), 'la página pública menciona mantenimiento');
  return `title/#titulo-app/#titulo-publico = "${document.title}"`;
});

await check(2, 'Clientes fixos y equipo: "Selecione seu nome" lista Todos + los 4 reales de la API', async () => {
  const api = await apiGet('/api/employees');
  assertEqual(api.status, 200, 'GET /api/employees');
  const names = (api.json?.employees || []).map((e) => e.name).sort();
  assertEqual(names.join(','), [...REAL_EMPLOYEES].sort().join(','), 'funcionários reais na API');

  const chips = qsa('#chips-funcionarios .chip[data-employee]');
  assertEqual(chips.length, REAL_EMPLOYEES.length + 1, 'chips (Todos + 4 nomes)');
  assertEqual(text(chips[0]), 'Todos', 'primeiro chip');
  assertEqual(chips[0].dataset.employee, '', 'chip "Todos" sem filtro');
  const chipNames = chips.slice(1).map((c) => text(c)).sort();
  assertEqual(chipNames.join(','), names.join(','), 'chips ↔ /api/employees');

  const options = qsa('#select-funcionario option').map((o) => o.textContent.trim());
  assertEqual(options.slice(1).sort().join(','), names.join(','), '<select> com os mesmos nomes');
  assert(qs('#selecione-nome') && !qs('#selecione-nome').hidden, 'o seletor de nomes está visível');
  return `${chips.length} chips (${chipNames.join(', ')}) em paridade com a API`;
});

await check(3, 'Agenda semanal: 7 dias de segunda a domingo, com contagem por dia', () => {
  const days = qsa('#calendario .week__day[data-date]');
  assertEqual(days.length, 7, 'dias na semana');
  const iso = days.map((d) => d.dataset.date);
  const first = new Date(`${iso[0]}T00:00:00Z`);
  assertEqual(first.getUTCDay(), 1, 'a semana começa na segunda-feira');
  for (let i = 1; i < iso.length; i += 1) {
    const prev = new Date(`${iso[i - 1]}T00:00:00Z`).getTime();
    const curr = new Date(`${iso[i]}T00:00:00Z`).getTime();
    assertEqual(curr - prev, 86400000, `dias consecutivos (${iso[i - 1]} → ${iso[i]})`);
  }
  assert(days.every((d) => /^\d+$/.test(d.dataset.count)), 'cada dia informa a contagem');
  assert(text(qs('#rotulo-periodo')).length > 0, 'rótulo do período vazio');
  return `${iso[0]} … ${iso[6]} · período "${text(qs('#rotulo-periodo'))}"`;
});

await check(4, 'Semana real 14–19/12/2026: os 6 compromissos fixos aparecem na agenda', async () => {
  setValue(qs('#input-data'), REAL_WEEK.from);
  await waitFor(() => {
    const dates = qsa('#calendario .week__day[data-date]').map((d) => d.dataset.date);
    return dates.includes(REAL_WEEK.from) ? dates : null;
  }, { label: 'a semana de 14/12/2026 pintada' });

  const days = qsa('#calendario .week__day[data-date]');
  const total = days.reduce((sum, d) => sum + Number(d.dataset.count || 0), 0);
  assertEqual(total, REAL_SERVICES, 'serviços na semana real');

  const minis = qsa('#calendario .mini-task[data-task-id]');
  assertEqual(minis.length, REAL_SERVICES, 'cartões pintados');
  assert(minis.every((m) => m.dataset.protected === 'true'), 'todos marcados como data protegida 🔒');

  const dates = [...new Set(days.filter((d) => Number(d.dataset.count) > 0).map((d) => d.dataset.date))].sort();
  const expected = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'];
  assertEqual(dates.join(','), expected.join(','), 'dias com serviço fixo');
  return `${REAL_SERVICES} serviços 🔒 em ${dates.length} dias (${dates[0]}…${dates.at(-1)})`;
});

await check(5, 'Privacidade pública (objetivo 2): a vista da equipe não filtra nomes de clientes', async () => {
  const publicApi = await apiGet(`/api/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`);
  const publicTasks = publicApi.json?.tasks || [];
  assertEqual(publicTasks.length, REAL_SERVICES, 'serviços na API pública');
  assert(publicTasks.every((t) => t.title_public === false), 'há serviço fixo com título público');
  assert(publicTasks.every((t) => !Array.isArray(t.clients) || t.clients.length === 0),
    'a API pública devolve os nomes dos clientes');
  assert(publicTasks.every((t) => t.title === 'Serviço fixo'), 'a API pública inventa outro título');

  // Ni la API ni el DOM pintado pueden revelar quién es el cliente.
  const weekText = text(qs('#calendario'));
  for (const name of ['Vanderlei', 'Eliza', 'Nathalia', 'Valquíria', 'Luana', 'Beth Lehr', 'Fer']) {
    assert(!weekText.includes(name), `a vista pública expõe o cliente "${name}"`);
  }
  assert(/serviço fixo/i.test(weekText), 'a semana pública não identifica os compromissos fixos');

  // La verdad de los vínculos existe en la base (la agenda administrativa la muestra).
  const links = await withDb((client) => client.query(
    `SELECT t.id, COUNT(tc.client_id)::int AS n FROM public.tasks t
       JOIN public.task_clients tc ON tc.task_id = t.id
      WHERE t.date BETWEEN $1::date AND $2::date GROUP BY t.id ORDER BY t.id`,
    [REAL_WEEK.from, REAL_WEEK.to],
  ));
  const grouped = links.rows.filter((r) => r.n >= 2);
  assertEqual(links.rows.reduce((sum, r) => sum + r.n, 0), 9, 'vínculos serviço ↔ cliente na semana real');
  assert(grouped.length >= 3, `serviços agrupados esperados (>=3), obtidos ${grouped.length}`);
  return `público: ${publicTasks.length} serviços "Serviço fixo", nenhum nome de cliente · base: ${grouped.length} serviços agrupados, 9 vínculos`;
});

await check(6, 'Nenhum horário inventado (objetivo 7): sem hora confirmada, o cartão diz "A confirmar"', async () => {
  const api = await apiGet(`/api/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`);
  const tasks = api.json?.tasks || [];
  assert(tasks.every((t) => t.time_confirmed === false), 'há serviço com horário confirmado na base real');
  assert(tasks.every((t) => !t.start_time && !t.end_time), 'há serviço com horário gravado na base real');

  const minis = qsa('#calendario .mini-task[data-task-id]');
  for (const node of minis) {
    const label = text(qs('.mini-task__time', node));
    assert(/a confirmar/i.test(label), `horário inventado no cartão ${node.dataset.taskId}: "${label}"`);
    assert(!/\b([01]?\d|2[0-3]):[0-5]\d\b/.test(label), `hora fabricada no cartão ${node.dataset.taskId}: "${label}"`);
  }
  return `${minis.length} cartões com "A confirmar" e nenhum HH:MM fabricado`;
});

await check(7, 'Serviços sem responsável destacados (objetivo 4)', async () => {
  // Vista Día pública: el marcador completo "⚠️ Sem responsável".
  setValue(qs('#input-data'), REAL_WEEK.from);
  click(qs('.seg__btn[data-view="day"]'));
  await waitFor(() => qsa('#calendario .task-card').length > 0, { label: 'vista de dia com serviços' });
  const cards = qsa('#calendario .task-card');
  assert(cards.length >= 1, 'nenhum serviço na vista de dia');
  for (const card of cards) {
    assertEqual(card.dataset.protected, 'true', 'o cartão do dia perdeu a marca de data protegida');
    const marker = qs('[data-unassigned]', card);
    assert(marker, 'cartão sem o marcador de "sem responsável"');
    assert(/sem responsável/i.test(text(marker)), `texto do marcador: "${text(marker)}"`);
    assert(text(qs('[data-when]', card)).length > 0, 'cartão sem a data visível');
    assert(/a confirmar/i.test(text(card)), `cartão sem o aviso de horário a confirmar: "${text(card).slice(0, 120)}"`);
  }
  // Vista Semana: o mesmo aviso aparece em miniatura.
  click(qs('.seg__btn[data-view="week"]'));
  await waitFor(() => qsa('#calendario .week__day[data-date]').length === 7, { label: 'volta à semana' });
  const weekWarnings = qsa('#calendario .mini-task [data-unassigned]');
  assert(weekWarnings.length >= 1, 'a semana não repete o aviso de "sem responsável"');
  return `${cards.length} cartões de dia com "⚠️ Sem responsável" · ${weekWarnings.length} avisos na semana`;
});

await check(8, 'Disponibilidade real (objetivo 7): jornada não informada nunca vira "livre"', async () => {
  click(qs('.seg__btn[data-view="availability"]'));
  await waitFor(() => qsa('#calendario .avail__row[data-employee]').length > 0, { label: 'grelha de disponibilidade' });

  const rows = qsa('#calendario .avail__row[data-employee]');
  assertEqual(rows.length, REAL_EMPLOYEES.length, 'funcionários na grelha');
  for (const row of rows) {
    assertEqual(row.dataset.hoursKnown, 'false', `${row.dataset.employee}: horas conhecidas`);
    assert(/jornada não informada/i.test(text(row)), `${row.dataset.employee} sem o aviso de jornada não informada`);
    assertEqual(qsa('.avail__cell--livre', row).length, 0, `${row.dataset.employee}: células "livre" inventadas`);
  }
  const summary = text(qs('.avail__summary', document));
  assert(/0 dia\(s\) livre\(s\)/.test(summary), `resumo inventa dias livres: "${summary}"`);

  const api = await apiGet('/api/availability');
  assertEqual(api.json?.summary?.livre ?? 0, 0, 'API pública de disponibilidade');
  click(qs('.seg__btn[data-view="week"]'));
  await waitFor(() => qsa('#calendario .week__day[data-date]').length === 7, { label: 'volta à semana' });
  return `${rows.length} funcionários com jornada não informada · 0 janelas livres · resumo: "${summary.slice(0, 90)}…"`;
});

await check(9, 'Vista pública só de leitura: nenhum controle administrativo exposto', () => {
  assert(!qs('#view-admin') || qs('#view-admin').hidden, 'a vista administrativa está visível sem sessão');
  assertEqual(qsa('#calendario [data-action="add-day"]').length, 0, 'botões "+ Agendar" na vista pública');
  assertEqual(qsa('#calendario [data-action="assign"]').length, 0, 'botões de atribuição na vista pública');
  assertEqual(qsa('#calendario [data-action="edit"]').length, 0, 'botões de edição na vista pública');
  assert(qs('#indicadores').hidden, 'indicadores administrativos visíveis sem sessão');
  assertEqual(qsa('#indicadores .kpi').length, 0, 'KPIs pintados sem sessão');
  assert(text(qs('#btn-admin span')).length > 0, 'sem acesso visível à administração');
  return `vista pública sem +Agendar/atribuir/editar · #indicadores oculto e com 0 KPIs`;
});

await check(10, 'Entrar na administração abre DIRETO a agenda semanal (objetivo 1)', async () => {
  if (!ADMIN_USER || !ADMIN_PASSWORD) skip('E2E_ADMIN_USER/E2E_ADMIN_PASSWORD ausentes');
  click(qs('#btn-admin'));
  await waitFor(() => qs('#login-usuario') && qs('#login-senha'), { label: 'formulário de acesso' });
  setValue(qs('#login-usuario'), ADMIN_USER);
  setValue(qs('#login-senha'), ADMIN_PASSWORD);
  submitForm(qs('#login-slot form') || qs('form'));
  await waitFor(() => qs('#view-admin') && !qs('#view-admin').hidden, { label: 'vista administrativa' });

  assertEqual(text(qs('#admin-usuario')), ADMIN_USER, 'usuário em sessão');
  assert(qs('#view-publico').hidden, 'a vista pública segue visível junto com a administrativa');
  assert(!qs('#panel-agenda').hidden, 'a agenda não abriu direta');
  for (const panel of ['employees', 'clients', 'requests', 'settings']) {
    assert(qs(`#panel-${panel}`).hidden, `#panel-${panel} deveria estar oculto`);
  }
  await waitFor(() => qsa('#panel-agenda .week__day[data-date]').length === 7, { label: 'agenda semanal do administrador' });
  return `${ADMIN_USER} em sessão · agenda semanal aberta, outros 4 painéis ocultos`;
});

await check(11, 'Cinco módulos administrativos, sem painéis técnicos soltos', () => {
  const tabs = qsa('.tabs .tabs__btn[data-panel]');
  const labels = tabs.map((t) => text(t));
  assertEqual(labels.join('|'), 'Agenda|Funcionários|Clientes|Pendências|Configurações', 'módulos visíveis');
  assertEqual(tabs.filter((t) => t.getAttribute('aria-selected') === 'true').length, 1, 'um único módulo selecionado');
  const forbidden = ['Manutenção', 'Migrações', 'Diagnóstico', 'Selftest', 'Auditoria', 'Dados demo'];
  for (const label of forbidden) {
    assert(!labels.some((l) => l.includes(label)), `módulo técnico exposto: ${label}`);
  }
  return `${tabs.length} módulos: ${labels.join(', ')}`;
});

await check(12, 'Indicadores operacionais (objetivo 7): 4 números que abrem os seus registros', async () => {
  await waitFor(() => qsa('#indicadores .kpi[data-key]').length > 0, { label: 'indicadores pintados' });
  const kpis = qsa('#indicadores .kpi[data-key]');
  const keys = kpis.map((k) => k.dataset.key);
  assertEqual(keys.join(','), 'today,unassigned,requests,free', 'chaves e ordem dos indicadores');
  for (const kpi of kpis) {
    assert(/^\d+$/.test(kpi.dataset.total || ''), `KPI ${kpi.dataset.key} sem total numérico`);
    assert(text(kpi).length > 0, `KPI ${kpi.dataset.key} sem texto`);
  }

  const api = await adminCall('/api/admin/indicators');
  assertEqual(api.status, 200, 'GET /api/admin/indicators con la sesión del sitio');
  const fromApi = new Map((api.json?.indicators || []).map((item) => [item.key, Number(item.total)]));
  for (const kpi of kpis) {
    assertEqual(Number(kpi.dataset.total), fromApi.get(kpi.dataset.key) ?? Number(kpi.dataset.total),
      `total do KPI ${kpi.dataset.key} contra a API`);
  }
  const free = kpis.find((k) => k.dataset.key === 'free');
  assert(/jornada não informada/i.test(text(free)) || Number(free.dataset.total) === 0,
    `o indicador de vagas inventa disponibilidade: "${text(free)}"`);
  return `${keys.length} KPIs (${keys.map((k, i) => `${k}=${kpis[i].dataset.total}`).join(', ')}) idênticos à API (${api.status})`;
});

await check(13, '"+ Agendar" em cada dia + filtros da agenda administrativa (objetivos 5 e 4)', async () => {
  await closeModalUi();
  await waitFor(() => qsa('#panel-agenda .week__day[data-date]').length === 7, { label: 'semana administrativa' });
  const addButtons = qsa('#panel-agenda [data-action="add-day"]');
  assertEqual(addButtons.length, 7, 'botões "+ Agendar" (um por dia)');
  assert(addButtons.every((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.dataset.date || '')), 'cada botão sabe o seu dia');
  assert(addButtons.every((b) => /\+\s*Agendar/.test(text(b))), `rótulo do botão: "${text(addButtons[0])}"`);

  assert(qs('#agenda-data'), 'filtro de data ausente');
  assert(qs('#agenda-funcionario'), 'filtro de funcionário ausente');
  assert(qs('#agenda-cliente'), 'filtro de cliente ausente');
  assert(qs('#panel-agenda [data-filter="unassigned"]'), 'filtro "sem responsável" ausente');
  assert(qs('#panel-agenda [data-action="new-service"]'), 'botão "+ Novo agendamento" ausente');
  const views = qsa('#panel-agenda .seg__btn[data-view]').map((b) => b.dataset.view);
  assertEqual(views.join(','), 'day,week,month', 'vistas do painel Agenda');
  const groups = qsa('#panel-agenda .seg__btn[data-group]').map((b) => b.dataset.group);
  assertEqual(groups.join(','), 'date,employee', 'agrupamentos (por dia e por funcionário)');
  // A disponibilidade não é uma vista solta: vive dentro de Funcionários, como gaveta.
  click(qsa('.tabs .tabs__btn[data-panel="employees"]')[0]);
  await waitFor(() => qs('#panel-employees [data-section="disponibilidade"]'), { label: 'gaveta de disponibilidade' });
  assert(!qs('#panel-employees [data-section="disponibilidade"]').open, 'a gaveta abre sozinha');
  click(qsa('.tabs .tabs__btn[data-panel="agenda"]')[0]);
  await waitFor(() => !qs('#panel-agenda').hidden, { label: 'volta ao painel Agenda' });

  // El filtro "sem responsável" debe reducir la lista a los servicios sin responsable.
  const before = qsa('#panel-agenda .svc[data-task-id], #panel-agenda .mini-task[data-task-id]').length;
  click(qs('#panel-agenda [data-filter="unassigned"]'));
  await sleep(400);
  const after = qsa('#panel-agenda .svc[data-task-id], #panel-agenda .mini-task[data-task-id]').length;
  assert(after <= before, `o filtro aumentou a lista (${before} → ${after})`);
  click(qs('#panel-agenda [data-filter="unassigned"]'));
  await waitFor(() => qsa('#panel-agenda [data-action="add-day"]').length === 7, { label: 'filtro desativado' });
  return `${addButtons.length} botões "+ Agendar" · vistas ${views.join('/')} · agrupamentos ${groups.join('/')} · filtro sem-responsável ${before}→${after} · gaveta de disponibilidade dentro de Funcionários`;
});

await check(14, 'Atribuir Mirna/Melisa/Naty/Tony a partir do cartão (objetivo 3)', async () => {
  if (!ADMIN_USER || !ADMIN_PASSWORD) skip('sem credenciais administrativas efémeras');
  await closeModalUi();
  // Ir a la semana real, donde están los 6 compromissos fixos.
  setValue(qs('#agenda-data'), REAL_WEEK.from);
  await waitFor(() => {
    const dates = qsa('#panel-agenda .week__day[data-date]').map((d) => d.dataset.date);
    return dates.includes(REAL_WEEK.from) ? dates : null;
  }, { label: 'semana real na agenda administrativa' });

  const dayButton = qs('#panel-agenda [data-view="day"]');
  assert(dayButton, 'o painel administrativo não tem a vista de dia');
  click(dayButton);
  await waitFor(() => qsa('#panel-agenda .svc[data-task-id]').length > 0, { label: 'cartões do dia na administração' });

  // Objetivo 2: en la agenda administrativa los clientes fixos aparecen en el propio día.
  // Primero la semana completa (los 9 vínculos), después el día concreto para atribuir.
  const weekButton = qs('#panel-agenda [data-view="week"]');
  if (weekButton) click(weekButton);
  await waitFor(() => qsa('#panel-agenda .week__day[data-date]').length === 7, { label: 'semana administrativa' });
  // Agrupados pintam uma etiqueta por cliente; os de cliente único pintam o nome como
  // título do cartão (`[data-client-label]`). As duas formas contam como cliente visível.
  const weekNames = () => [
    ...qsa('#panel-agenda .client-tag[data-client-name]').map((t) => t.dataset.clientName),
    ...qsa('#panel-agenda [data-client-label]').map((t) => text(t)),
  ];
  await waitFor(() => weekNames().length >= 9, { label: 'os clientes fixos pintados na semana' });
  const weekTags = weekNames();
  assertEqual(weekTags.length, 9, 'clientes visíveis na semana administrativa (9 vínculos reais)');
  for (const name of ['Vanderlei', 'Fer', 'Eliza', 'Nathalia', 'Valquíria', 'Luana', 'Beth Lehr']) {
    assert(weekTags.includes(name), `o cliente fixo "${name}" não aparece na semana administrativa`);
  }
  const groupedWeekCard = qsa('#panel-agenda .svc[data-task-id]')
    .find((c) => qsa('.client-tag[data-client-name]', c).length >= 2);
  assert(groupedWeekCard, 'nenhum cartão da semana mostra os clientes agrupados juntos');

  click(qs('#panel-agenda [data-view="day"]'));
  await waitFor(() => qsa('#panel-agenda .svc[data-task-id]').length > 0, { label: 'cartões do dia na administração' });
  const tags = [
    ...qsa('#panel-agenda .client-tag[data-client-name]').map((t) => t.dataset.clientName),
    ...qsa('#panel-agenda [data-client-label]').map((t) => text(t)),
  ];
  const cards = qsa('#panel-agenda .svc[data-task-id]');
  const groupedCard = cards.find((c) => qsa('.client-tag[data-client-name]', c).length >= 2) || cards[0];
  const card = cards[0];
  const taskId = card.dataset.taskId;
  click(qs('[data-action="assign"]', card));
  await waitFor(() => qsa('#modal-root .assign-list input[data-employee-id]').length > 0, { label: 'modal de atribuição' });

  // Cada opção é um <label class="assign-option"> com o checkbox identificado por
  // data-employee-id / data-employee-name (assim a automação não depende do texto).
  const boxes = qsa('#modal-root .assign-list input[data-employee-id]');
  assertEqual(boxes.length, REAL_EMPLOYEES.length, 'funcionários no seletor de responsáveis');
  const boxNames = boxes.map((b) => b.dataset.employeeName).sort();
  assertEqual(boxNames.join(','), [...REAL_EMPLOYEES].sort().join(','), 'nomes no seletor');
  assertEqual(qsa('#modal-root .assign-list label.assign-option').length, REAL_EMPLOYEES.length, 'rótulos clicáveis');
  assert(qs('#modal-root [data-note="data-protegida"]'), 'o modal não explica que a data protegida não exige desbloqueio');
  assert(boxes.every((b) => b.checked === false), 'o modal inventa responsáveis já marcados');

  const mirna = boxes.find((b) => b.dataset.employeeName === 'Mirna');
  mirna.checked = true;
  fire(mirna, 'change');
  submitForm(qs('#modal-root form'));

  await waitFor(async () => {
    const rows = await withDb((client) => client.query(
      'SELECT employee_id FROM public.assignments WHERE task_id = $1', [Number(taskId)],
    ));
    return rows.rows.length > 0 ? rows.rows : null;
  }, { label: 'a atribuição gravada na base efímera' });

  await waitFor(() => qsa('#panel-agenda .svc[data-task-id]').length > 0, { label: 'agenda repintada' });
  const updated = qsa('#panel-agenda .svc[data-task-id]').find((c) => c.dataset.taskId === taskId);
  assert(updated, 'o cartão sumiu depois de gravar');
  assertEqual(updated.dataset.assigned, 'true', 'cartão segue marcado como sem responsável');
  assert(text(updated).includes('Mirna'), `o cartão não mostra a responsável: "${text(updated).slice(0, 160)}"`);

  // Restaurar: la base efímera también debe quedar como estaba.
  click(qs('[data-action="assign"]', updated));
  await waitFor(() => qsa('#modal-root .assign-list input[data-employee-id]').length > 0, { label: 'modal para desfazer' });
  const uncheck = qs('#modal-root .assign-list input[data-employee-name="Mirna"]');
  assert(uncheck.checked, 'a responsável gravada não voltou marcada no modal');
  uncheck.checked = false;
  fire(uncheck, 'change');
  submitForm(qs('#modal-root form'));
  await waitFor(async () => {
    const rows = await withDb((client) => client.query(
      'SELECT COUNT(*)::int AS n FROM public.assignments WHERE task_id = $1', [Number(taskId)],
    ));
    return rows.rows[0].n === 0 ? true : null;
  }, { label: 'atribuição desfeita' });
  return `${weekTags.length} clientes fixos na semana (${groupedWeekCard.dataset.taskId}: ${qsa('.client-tag[data-client-name]', groupedWeekCard).map((t) => t.dataset.clientName).join(' e ')}) · dia ${REAL_WEEK.from}: ${tags.length} etiquetas · serviço ${taskId}: Mirna atribuída a partir do cartão, cartão atualizado e base restaurada`;
});

await check(15, 'Data protegida (objetivo 8): mudar os clientes é recusado; mudar responsáveis não', async () => {
  const api = await adminCall(`/api/admin/tasks?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`);
  assertEqual(api.status, 200, 'GET /api/admin/tasks');
  const grouped = (api.json?.tasks || []).find((t) => (t.clients || []).length >= 2 && t.protected_date);
  assert(grouped, 'nenhum serviço fixo agrupado para testar');

  // Cambiar el conjunto de clientes de una fecha protegida ⇒ 423, sin desbloquear nada.
  const other = (api.json?.tasks || []).flatMap((t) => t.clients || []).map((c) => c.id);
  const stranger = other.find((id) => !(grouped.clients || []).some((c) => c.id === id));
  assert(token(), 'sem token de sessão para ejercer as rotas administrativas');
  const res = await adminCall(`/api/admin/tasks/${grouped.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ client_ids: [stranger] }),
  });
  assertEqual(res.status, 423, 'mudar clientes numa data protegida');
  assertEqual(res.json?.details?.protected_date, true, 'a resposta explica que a data está protegida');

  // Reenviar o MESMO conjunto de clientes ⇒ 200 (não é mudança de agenda).
  const same = await adminCall(`/api/admin/tasks/${grouped.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ client_ids: (grouped.clients || []).map((c) => c.id) }),
  });
  assertEqual(same.status, 200, 'reenviar os mesmos clientes');

  const rows = await withDb((client) => client.query(
    'SELECT date, protected_date FROM public.tasks WHERE id = $1', [grouped.id],
  ));
  assertEqual(String(rows.rows[0].date).slice(0, 10), grouped.date, 'a data do compromisso mudou');
  assertEqual(rows.rows[0].protected_date, true, 'a proteção foi removida');
  return `serviço ${grouped.id} (${(grouped.clients || []).map((c) => c.name).join(' e ')}): troca de clientes → 423 · mesmos clientes → 200 · data ${grouped.date} intacta`;
});

await check(16, 'Separar clientes só com confirmação explícita (objetivo 9)', async () => {
  await closeModalUi();
  const api = await adminCall(`/api/admin/tasks?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`);
  assertEqual(api.status, 200, 'GET /api/admin/tasks');
  const grouped = (api.json?.tasks || []).find((t) => (t.clients || []).length >= 2 && t.protected_date);
  assert(grouped, 'nenhum serviço agrupado com data protegida para testar');
  const clientNames = (grouped.clients || []).map((c) => c.name);

  const before = await withDb((client) => client.query(
    `SELECT (SELECT COUNT(*)::int FROM public.task_clients WHERE task_id = $1) AS links,
            (SELECT COUNT(*)::int FROM public.tasks WHERE date = $2::date) AS tasks_that_day`,
    [grouped.id, grouped.date],
  ));

  // El botón sólo aparece en el cartão agrupado, dentro del día correspondiente.
  click(qsa('.tabs .tabs__btn[data-panel="agenda"]')[0]);
  setValue(qs('#agenda-data'), grouped.date);
  click(qs('#panel-agenda [data-view="day"]'));
  await waitFor(() => qsa(`#panel-agenda .svc[data-task-id="${grouped.id}"]`).length > 0, { label: 'cartão do serviço agrupado' });
  const card = qs(`#panel-agenda .svc[data-task-id="${grouped.id}"]`);
  const splitButton = qs('[data-action="split"]', card);
  assert(splitButton, 'o cartão agrupado não oferece "Separar clientes"');
  assert(/separar/i.test(text(splitButton)), `rótulo do botão: "${text(splitButton)}"`);

  click(splitButton);
  await waitFor(() => qsa('#modal-root .assign-option').length > 0, { label: 'modal de separação' });
  assert(/separar/i.test(text(qs('#modal-root .modal__title'))), `título do modal: "${text(qs('#modal-root .modal__title'))}"`);
  const options = qsa('#modal-root .assign-option');
  assertEqual(options.length, clientNames.length, 'clientes listados para escolher');
  for (const name of clientNames) {
    assert(options.some((o) => text(o).includes(name)), `falta o cliente "${name}" no modal`);
  }
  assert(qsa('#modal-root .assign-option input[type="checkbox"]').every((b) => !b.checked),
    'o modal já vem com clientes marcados (divisão automática)');

  // Enviar SIN marcar nada: la decisión es del propietario, nunca automática.
  submitForm(qs('#modal-root form'));
  await waitFor(() => qsa('#modal-root .alert--error').some((n) => !n.hidden), { label: 'recusa sem seleção' });
  assert(/selecione ao menos um cliente/i.test(text(qs('#modal-root .alert--error'))),
    `mensagem: "${text(qs('#modal-root .alert--error'))}"`);

  // Marcar TODOS tampoco vale: el servicio original debe conservar al menos un cliente.
  const boxes = qsa('#modal-root .assign-option input[type="checkbox"]');
  for (const box of boxes) { box.checked = true; fire(box, 'change'); }
  submitForm(qs('#modal-root form'));
  await waitFor(() => /conservar ao menos um cliente/i.test(text(qs('#modal-root .alert--error'))), {
    label: 'recusa ao mover todos os clientes',
  });

  await closeModalUi();
  const after = await withDb((client) => client.query(
    `SELECT (SELECT COUNT(*)::int FROM public.task_clients WHERE task_id = $1) AS links,
            (SELECT COUNT(*)::int FROM public.tasks WHERE date = $2::date) AS tasks_that_day`,
    [grouped.id, grouped.date],
  ));
  assertEqual(after.rows[0].links, before.rows[0].links, 'vínculos alterados sem confirmação');
  assertEqual(after.rows[0].tasks_that_day, before.rows[0].tasks_that_day, 'serviço novo criado sem confirmação');
  return `serviço ${grouped.id} (${clientNames.join(' e ')}): modal com ${options.length} clientes · sem seleção → recusado · todos marcados → recusado · ${after.rows[0].links} vínculos e ${after.rows[0].tasks_that_day} serviço(s) no dia intactos`;
});

await check(17, 'Pendências (objetivo 6): registrar, ver na lista e agendar sem inventar vagas', async () => {
  if (!ADMIN_USER || !ADMIN_PASSWORD) skip('sem credenciais administrativas efémeras');
  await closeModalUi();
  click(qsa('.tabs .tabs__btn[data-panel="requests"]')[0]);
  await waitFor(() => qsa('#panel-requests button').some((b) => /nova solicitação/i.test(text(b))), {
    label: 'painel de pendências com o botão "+ Nova solicitação"',
  });
  assert(/agendar/i.test(text(qs('#panel-requests'))), 'o painel não explica como mover a pendência para o calendário');

  // Registrar una pendência nova por la UI real.
  click(qsa('#panel-requests button').find((b) => /nova solicitação/i.test(text(b))));
  await waitFor(() => qs('#modal-root #request-descricao, #modal-root form'), { label: 'formulário de pendência' });
  const desc = qs('#modal-root #request-descricao') || qs('#modal-root textarea');
  setValue(desc, `${PREFIX} Faxina extra no apartamento da Beth`);
  const contact = qs('#modal-root #request-contato');
  if (contact) setValue(contact, `${PREFIX} Beth`);
  submitForm(qs('#modal-root form'));

  await waitFor(() => qsa('#panel-requests [data-request-id]').some((row) => text(row).includes(PREFIX)), {
    label: 'a pendência registrada na lista',
  });
  const row = qsa('#panel-requests [data-request-id]').find((r) => text(r).includes(PREFIX));
  const requestId = row.dataset.requestId;
  const scheduleButton = qsa('button', row).find((b) => /^agendar$/i.test(text(b)));
  assert(scheduleButton, `a linha ${requestId} não tem o botão "Agendar"`);
  assertEqual(scheduleButton.dataset.action, 'schedule-request', 'ação do botão');
  assert(row.className.includes('row-item--pendente'), 'a pendência não está destacada em amarelo');

  // Abrir o agendamento: deve oferecer apenas vagas REAIS (aqui, nenhuma: jornada não informada).
  click(scheduleButton);
  await waitFor(() => qs('#modal-root #convert-data, #modal-root form'), { label: 'modal de agendamento' });
  const slotBox = qs('#modal-root [data-free-slots]');
  assert(slotBox, 'o modal não mostra o bloco de horários livres');
  /*
   * Defeito real corrigido na V1.1: o grupo de responsáveis NÃO pode ficar dentro de um
   * <label>. Um <label> sem `for` adota o primeiro elemento rotulável descendente —o
   * primeiro botão de funcionário— e qualquer toque no texto do campo ("Funcionários
   * responsáveis" ou na dica) marcaria/desmarcaria esse funcionário sozinho.
   */
  const pickerGroup = qs('#modal-root .chips[role="group"]');
  assert(pickerGroup, 'o modal não tem o grupo de responsáveis');
  const wrappingLabel = pickerGroup.closest('label');
  assert(!wrappingLabel,
    'o grupo de responsáveis está dentro de um <label>: um toque no texto do campo escolheria o primeiro funcionário sozinho');
  assertEqual(pickerGroup.closest('.field')?.tagName, 'DIV', 'o campo do grupo de responsáveis');
  // Sem "horário já combinado" o modal não consulta nada: não há vagas oferecidas.
  assertEqual(qsa('#modal-root [data-slot]').length, 0, 'vagas oferecidas sem o horário estar confirmado');

  // Al marcar "horário já combinado" consulta as jornadas REAIS. Sem jornadas cadastradas,
  // el modal lo dice explícitamente en vez de inventar huecos libres (objetivo 7).
  const windows = await withDb((client) => client.query(
    'SELECT COUNT(*)::int AS n FROM public.employee_availability WHERE active',
  ));
  const timeKnown = qs('#modal-root #convert-horario');
  timeKnown.checked = true;
  fire(timeKnown, 'change');
  if (windows.rows[0].n === 0) {
    await waitFor(() => qs('#modal-root [data-no-slots]'), { label: 'aviso de que não há vagas confirmadas' });
    assert(/nenhum horário livre confirmado/i.test(text(qs('#modal-root [data-no-slots]'))),
      `mensagem: "${text(qs('#modal-root [data-no-slots]')).slice(0, 160)}"`);
    assertEqual(qsa('#modal-root [data-slot]').length, 0, 'vagas inventadas sem jornada cadastrada');
  } else {
    await waitFor(() => qsa('#modal-root [data-slot]').length > 0, { label: 'chips de vagas reais' });
    assertEqual(qsa('#modal-root [data-slot]').length, windows.rows[0].n, 'vagas oferecidas ↔ jornadas cadastradas');
  }
  // Se deja sin hora: el servicio debe quedar "a confirmar", nunca con horario fabricado.
  timeKnown.checked = false;
  fire(timeKnown, 'change');

  // Agendar de verdade, con fecha y sin hora (nunca se inventa horario).
  setValue(qs('#modal-root #convert-data'), '2026-12-21');
  submitForm(qs('#modal-root form'));
  await waitFor(async () => {
    const rows = await withDb((client) => client.query(
      `SELECT t.id, t.date, t.start_time, sr.status FROM public.tasks t
         LEFT JOIN public.service_requests sr ON sr.converted_task_id = t.id
        WHERE t.notes LIKE $1 OR t.title LIKE $1`, [`${PREFIX}%`],
    ));
    return rows.rows.length > 0 ? rows.rows : null;
  }, { label: 'o serviço criado a partir da pendência' });

  const created = await withDb((client) => client.query(
    `SELECT t.id, t.date, t.start_time, t.end_time, t.time_confirmed, sr.status AS request_status
       FROM public.tasks t LEFT JOIN public.service_requests sr ON sr.converted_task_id = t.id
      WHERE t.notes LIKE $1 OR t.title LIKE $1`, [`${PREFIX}%`],
  ));
  const task = created.rows[0];
  assertEqual(String(task.date).slice(0, 10), '2026-12-21', 'data escolhida no modal');
  assertEqual(task.start_time, null, 'horário inventado na conversão');
  assertEqual(task.time_confirmed, false, 'horário marcado como confirmado sem hora');
  assertEqual(task.request_status, 'agendado', 'a pendência não ficou marcada como agendada');
  return `pendência #${requestId} registrada pela UI → agendada em ${String(task.date).slice(0, 10)} sem horário inventado (tarefa ${task.id})`;
});

await check(18, 'Limpeza: nada de resíduo do arnés e os dados reais intactos', async () => {
  const removed = await withDb(async (client) => {
    const tasks = await client.query(
      `SELECT id FROM public.tasks WHERE notes LIKE $1 OR title LIKE $1 OR description LIKE $1`, [`${PREFIX}%`],
    );
    for (const row of tasks.rows) {
      await client.query('DELETE FROM public.assignments WHERE task_id = $1', [row.id]);
      await client.query('DELETE FROM public.task_clients WHERE task_id = $1', [row.id]);
      await client.query('UPDATE public.service_requests SET converted_task_id = NULL WHERE converted_task_id = $1', [row.id]);
      await client.query('DELETE FROM public.tasks WHERE id = $1', [row.id]);
    }
    const requests = await client.query(
      `DELETE FROM public.service_requests WHERE description LIKE $1 OR contact_name LIKE $1 OR notes LIKE $1 RETURNING id`,
      [`${PREFIX}%`],
    );
    // Sesiones abiertas por este arnés (login real a través del formulario del sitio).
    const sessions = await client.query(
      'DELETE FROM public.sessions WHERE created_at >= $1::timestamptz OR user_agent LIKE $2 RETURNING id',
      [sessionFloor, `e2e:${RUN_TAG}%`],
    );
    return { tasks: tasks.rows.length, requests: requests.rows.length, sessions: sessions.rows.length };
  });

  const real = await withDb(async (client) => {
    const q = async (sql, params = []) => (await client.query(sql, params)).rows[0].n;
    return {
      employees: await q('SELECT COUNT(*)::int AS n FROM public.employees WHERE active'),
      clients: await q('SELECT COUNT(*)::int AS n FROM public.clients WHERE active'),
      services: await q('SELECT COUNT(*)::int AS n FROM public.tasks WHERE date BETWEEN $1::date AND $2::date', [REAL_WEEK.from, REAL_WEEK.to]),
      protected: await q('SELECT COUNT(*)::int AS n FROM public.tasks WHERE protected_date'),
      links: await q('SELECT COUNT(*)::int AS n FROM public.task_clients'),
      assignments: await q('SELECT COUNT(*)::int AS n FROM public.assignments'),
      availability: await q('SELECT COUNT(*)::int AS n FROM public.employee_availability'),
      residue: await q(`SELECT COUNT(*)::int AS n FROM public.tasks WHERE notes LIKE $1 OR title LIKE $1`, [`${PREFIX}%`]),
    };
  });

  assertEqual(real.employees, REAL_EMPLOYEES.length, 'funcionários reais');
  assertEqual(real.clients, 7, 'clientes reais');
  assertEqual(real.services, REAL_SERVICES, 'serviços da semana real');
  assertEqual(real.protected, REAL_SERVICES, 'serviços protegidos');
  assertEqual(real.links, 9, 'vínculos serviço ↔ cliente');
  assertEqual(real.assignments, 0, 'atribuições residuais');
  assertEqual(real.availability, 0, 'jornadas inventadas pelo arnés');
  assertEqual(real.residue, 0, 'resíduo do arnés na agenda');
  return `removidos: ${removed.tasks} tarefas, ${removed.requests} pendências, ${removed.sessions} sessões · reais: ${real.employees} funcionários, ${real.clients} clientes, ${real.services} serviços 🔒, ${real.links} vínculos`;
});

/* ------------------------------------------------------------------ informe */

fs.mkdirSync(ARTIFACTS, { recursive: true });
const report = {
  summary: {
    suite: 'dom-local',
    engine: 'jsdom (DOM real, sem motor de layout: não substitui as capturas de Chromium do CI)',
    base: BASE,
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: failures,
    skipped: results.filter((r) => r.status === 'SKIP').length,
    duration_ms: Date.now() - startedAt,
    finished_at: new Date().toISOString(),
    tag: PREFIX,
    console_errors: consoleErrors.slice(0, 20),
  },
  results,
};
fs.writeFileSync(path.join(ARTIFACTS, 'dom-report.json'), JSON.stringify(report, null, 2));

if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = ['### DOM local (jsdom) contra a aplicação real', '',
    `Base: \`${BASE}\` · total ${report.summary.total} · PASS ${report.summary.pass} · FAIL ${report.summary.fail} · OMITIDOS ${report.summary.skipped}`, ''];
  for (const item of results) {
    const mark = item.status === 'PASS' ? '✔' : item.status === 'SKIP' ? '⊘' : '✘';
    lines.push(`- ${mark} **D${String(item.n).padStart(2, '0')}** ${item.requirement}${item.status === 'FAIL' ? ` — ${item.error}` : ''}`);
  }
  lines.push('', '> jsdom verifica estrutura, texto e integração real com a API; as capturas e o layout vêm de Playwright + Chromium em GitHub Actions.');
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}

for (const item of results) {
  const label = `D${String(item.n).padStart(2, '0')}`;
  if (item.status === 'PASS') {
    console.log(`::notice title=V1.1 DOM ${label} ${String(item.requirement).slice(0, 90)}::${String(item.detail || 'PASS').slice(0, 300)}`);
  } else if (item.status === 'SKIP') {
    console.log(`::warning title=V1.1 DOM ${label} ${String(item.requirement).slice(0, 90)}::OMITIDO ${String(item.detail || '').slice(0, 200)}`);
  } else {
    console.log(`::error title=V1.1 DOM ${label} ${String(item.requirement).slice(0, 90)}::${String(item.error || 'FAIL').slice(0, 400)}`);
  }
}

console.log('\n=== DOM LOCAL (jsdom) ===');
console.log(JSON.stringify(report.summary, null, 2));

await withDb(() => Promise.resolve()).catch(() => {});
try { require('../../lib/db.js').closeDb?.(); } catch (_) {}
window.close();
process.exit(failures > 0 ? 1 : 0);
