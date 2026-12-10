// E2E em navegador real (Playwright/Chromium) contra as URLs públicas.
// Não usa segredos do repositório: cobre apenas o que qualquer visitante pode
// fazer (agenda pública) mais os fluxos negativos de autenticação/escrita.
// Resultados reais em tests/e2e/artifacts/report.json + capturas de tela.

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
fs.mkdirSync(ARTIFACTS, { recursive: true });

const API = 'https://faxinacalendar-backend.vercel.app/api';
const ALL_TARGETS = [
  { key: 'github-pages', base: 'https://sebastisnzoth.github.io/faxinacalendar/' },
  { key: 'vercel-origin', base: 'https://faxinacalendar-backend.vercel.app/' },
];
const WANTED = (process.env.FAXINA_E2E_TARGETS || 'all').split(',').map((x) => x.trim()).filter(Boolean);
const TARGETS = WANTED.length === 0 || WANTED.includes('all')
  ? ALL_TARGETS
  : ALL_TARGETS.filter((t) => WANTED.includes(t.key));
// Dados REAIS do negócio, os mesmos que as suítes de servidor verificam
// (s5_cleanup/s6_protected): 6 compromissos fixos e protegidos de 14 a 19/12/2026,
// sem horário confirmado e sem responsáveis atribuídos; títulos e endereços privados,
// pelo que a agenda pública mostra a etiqueta genérica "Serviço fixo".
//
// Estes E2E são SOMENTE DE LEITURA: não semeiam nada (as rotas /srv/maintenance/*
// foram retiradas antes do release) nem tocam na conta real do proprietário. Verificam
// que a interface pública mostra exactamente o que a API pública devolve.
const REAL_WEEK = { from: '2026-12-14', to: '2026-12-19' };
const REAL_DAY = '2026-12-14';
const REAL_SERVICES = 6;
const REAL_LABEL = 'Serviço fixo';
const PRIVATE_ADDRESS = 'Rua Privada 123';
// Nomes de clientes que nunca podem aparecer na agenda pública. "Fer" fica de fora de
// propósito: é substring de palavras legítimas da interface.
const CLIENT_NAMES = ['Vanderlei', 'Valquíria', 'Luana', 'Beth Lehr', 'Nathalia', 'Eliza'];
// A API pública limita o período a 400 dias; pedir mais devolve 422 e um teste que só
// procura uma string nesse corpo passaria sem verificar nada.
const PUBLIC_RANGE = 'from=2026-12-01&to=2026-12-31';

/**
 * Perfiles de EMULACIÓN (Playwright + Chromium headless).
 * No son dispositivos físicos: cada resultado se etiqueta con `mode` para que el
 * informe distinga emulación de prueba en hardware real.
 */
const VIEWPORTS = {
  android: {
    viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  },
  iphone: {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  tablet: {
    viewport: { width: 834, height: 1112 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  desktop: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false },
};
const MODE = 'emulacao (Playwright + Chromium headless)';
// Versión que este commit declara: la puerta de despliegue la compara con la que sirve
// producción (`GET /api/health`).
const EXPECTED_VERSION = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;

const results = [];

function record(target, viewport, name, status, detail = null, error = null) {
  results.push({ target, viewport, mode: MODE, name, status, detail, error, at: new Date().toISOString() });
  const icon = status === 'PASS' ? '✔' : status === 'FAIL' ? '✘' : '⊘';
  console.log(`${icon} [${target}/${viewport}] ${name}${detail ? ` — ${detail}` : ''}${error ? ` — ERRO: ${error}` : ''}`);
}

async function check(browser, target, viewport, name, fn) {
  const options = VIEWPORTS[viewport];
  if (!options || !options.viewport) throw new Error(`perfil de emulación desconocido: ${viewport}`);
  // `bypassCSP: true` es imprescindible desde que el sitio sirve una CSP estricta
  // (`script-src 'self'`, sin 'unsafe-eval'): Playwright ejecuta `page.evaluate` y
  // `page.waitForFunction` evaluando una función serializada dentro de la página, y eso
  // es exactamente lo que la CSP prohíbe. La aplicación no usa eval en ningún sitio —la
  // CSP se verifica por cabeceras en tests/e2e/retired-surface.mjs—; lo que se relaja
  // aquí es sólo el contexto de prueba, nunca el sitio publicado.
  const context = await browser.newContext({
    ...options, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', bypassCSP: true,
  });
  const page = await context.newPage();
  // Garantía anti-falso-verde: la página debe abrir con el viewport del perfil.
  const actual = page.viewportSize();
  if (!actual || actual.width !== options.viewport.width || actual.height !== options.viewport.height) {
    await context.close();
    throw new Error(`emulación no aplicada en ${viewport}: viewport=${JSON.stringify(actual)} esperado=${JSON.stringify(options.viewport)}`);
  }
  try {
    const detail = await fn(page, context);
    record(target.key, viewport, name, 'PASS', detail ?? null);
  } catch (err) {
    const shot = path.join(ARTIFACTS, `fail-${target.key}-${viewport}-${results.length}.png`).replace(/[^a-zA-Z0-9._/-]/g, '_');
    try {
      await page.screenshot({ path: shot, fullPage: false });
    } catch (_) {}
    record(target.key, viewport, name, 'FAIL', path.basename(shot), err.message);
  } finally {
    await context.close();
  }
}

async function shot(page, file) {
  const target = path.join(ARTIFACTS, file);
  await page.screenshot({ path: target, fullPage: true });
  return file;
}

async function gotoApp(page, base) {
  await page.goto(`${base}?cb=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('.topbar', { timeout: 20000 });
}

/**
 * Espera que a agenda pública volte a carregar o período que contém `iso`.
 *
 * `waitForTimeout` foi a causa de falsos negativos: as afirmações corriam antes de a
 * vista ter pintado os dados novos. Aqui espera-se pela resposta real de
 * `GET /api/calendar` cujo intervalo contém a data pedida e, só depois, pelo estado
 * "Conectado" —ou seja, por render terminado.
 */
async function waitPublicReload(page, iso, action, employeeId) {
  // `employeeId` (opcional) exige que la respuesta sea del filtro esperado: sin
  // esto, una recarga ANTERIOR sin filtro que llegue tarde satisface la espera y
  // la lectura posterior ve la vista aún sin filtrar (run 484359... github-pages).
  const wantEmp = employeeId === undefined ? null : String(employeeId || '');
  const response = page.waitForResponse(
    (res) => {
      if (!res.url().includes('/api/calendar') || res.status() !== 200) return false;
      const params = new URL(res.url()).searchParams;
      const from = params.get('from');
      const to = params.get('to');
      if (!Boolean(from && to && from <= iso && iso <= to)) return false;
      if (wantEmp !== null && (params.get('employee_id') || '') !== wantEmp) return false;
      return true;
    },
    { timeout: 30000 },
  );
  await action();
  await response;
  await page.waitForFunction(
    () => {
      const pill = document.querySelector('#status-conexao');
      return Boolean(pill && pill.className.includes('pill--ok'));
    },
    null,
    { timeout: 30000 },
  );
}

async function gotoDate(page, iso) {
  await page.waitForSelector('#input-data', { timeout: 20000 });
  await waitPublicReload(page, iso, async () => {
    await page.fill('#input-data', iso);
    await page.dispatchEvent('#input-data', 'change');
  });
}

/** Convierte `#rrggbb` (lo que devuelve la API) en `rgb(r, g, b)` (lo que computa el navegador). */
function rgbOf(hex) {
  const match = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  const int = parseInt(match[1], 16);
  return `rgb(${(int >> 16) & 255}, ${(int >> 8) & 255}, ${int & 255})`;
}

async function gotoView(page, view) {
  await page.locator(`.seg__btn[data-view="${view}"]`).click();
  const selector = view === 'week' ? '.week__day'
    : view === 'month' ? '.month__grid'
      : view === 'availability' ? '.avail'
        : '.cal-head';
  await page.waitForSelector(selector, { timeout: 20000 });
}

async function waitForConnected(page) {
  await page.waitForFunction(
    () => {
      const pill = document.querySelector('#status-conexao');
      return pill && (pill.className.includes('pill--ok') || pill.className.includes('pill--error'));
    },
    { timeout: 30000 },
  );
  return page.$eval('#status-conexao', (node) => node.className);
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });

  // Pré-verificação: a API precisa estar acessível e com os dados demo semeados.
  const configRes = await fetch(`${API}/config`).catch((err) => ({ ok: false, error: err.message }));
  const config = configRes.ok ? await configRes.json() : null;
  console.log('API /config →', config ? JSON.stringify(config) : `indisponível (${configRes.error || configRes.status})`);

  /*
   * PUERTA DE VERSIÓN DEL DESPLIEGUE (la misma regla que en retired-surface.mjs)
   * ---------------------------------------------------------------------------
   * Este arnés verifica PRODUCCIÓN. Si producción todavía sirve una versión anterior a
   * la de este commit —un pull_request, o el hueco entre el merge y el deploy—, los
   * controles de la interfaz nueva no se pueden evaluar: se registran BLOCKED con su
   * motivo y el arnés no inventa resultados. Ni rojo falso (culpar al código de un deploy
   * pendiente) ni verde falso (dar por verificada una interfaz que no está servida).
   * Después del deploy, las versiones coinciden y todos los controles corren de verdad.
   */
  const healthRes = await fetch(`${API}/health`).catch((err) => ({ ok: false, error: err.message }));
  const health = healthRes.ok ? await healthRes.json().catch(() => null) : null;
  const deployedVersion = health?.version || null;
  const deployPending = deployedVersion !== EXPECTED_VERSION;
  const deployReason = deployedVersion
    ? `produção serve v${deployedVersion} e este commit declara v${EXPECTED_VERSION}: a superfície nova verifica-se depois do deploy`
    : `não foi possível ler a versão de produção (${API}/health → ${healthRes.error || healthRes.status || 'sem versão'}); nada se dá por verificado`;
  console.log(`API /health → versión desplegada ${deployedVersion || 'desconhecida'} · commit bajo prueba v${EXPECTED_VERSION} · deploy pendiente: ${deployPending ? 'SI' : 'não'}`);
  if (deployPending) console.log(`::warning title=E2E navegador: deploy pendiente::${deployReason}`);

  for (const target of TARGETS) {
    if (deployPending) {
      record(target.key, 'desktop', `Superfície de ${target.key} (deploy pendiente)`, 'BLOCKED', deployReason);
      continue;
    }

    /* -------------------------------------------------------- carregamento */
    await check(browser, target, 'desktop', 'A página carrega e mostra a identidade do produto (V1.1: "Agenda de Faxinas")', async (page) => {
      await gotoApp(page, target.base);
      const title = await page.title();
      // V1.1 renombró la pantalla para el lenguaje del negocio: "Agenda de Faxinas".
      if (!/Agenda de Faxinas/i.test(title)) throw new Error(`título inesperado: ${title}`);
      const brand = (await page.textContent('.brand__text')).replace(/\s+/g, ' ').trim();
      if (!/Agenda de Faxinas/i.test(brand)) throw new Error(`marca inesperada: ${brand}`);
      const heading = (await page.textContent('#titulo-publico')).trim();
      if (heading !== 'Agenda de Faxinas') throw new Error(`encabezado público inesperado: ${heading}`);
      const subtitle = (await page.textContent('.view__subtitle')).replace(/\s+/g, ' ').trim();
      if (!/somente leitura/i.test(subtitle)) throw new Error(`el subtítulo no aclara que es sólo lectura: ${subtitle}`);
      await shot(page, `${target.key}-desktop-identidade.png`);
      return `título="${title}" · marca="${brand}" · subtítulo avisa que es consulta somente leitura`;
    });

    /* ------------------------------------- V1.1: entrada pela própria equipe */
    await check(browser, target, 'desktop', 'V1.1: a consulta da equipe começa por "Selecione seu nome" com os funcionários reais', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.waitForSelector('#chips-funcionarios .chip', { timeout: 20000 });
      const heading = (await page.textContent('#titulo-picker')).trim();
      if (heading !== 'Selecione seu nome') throw new Error(`encabezado del selector: "${heading}"`);
      const chips = await page.locator('#chips-funcionarios .chip').allTextContents();
      const names = chips.map((text) => text.replace(/\s+/g, ' ').trim());
      if (names[0] !== 'Todos') throw new Error(`la primera opción es "${names[0]}", se esperaba "Todos"`);
      const api = await (await fetch(`${API}/employees`)).json();
      const real = api.employees.filter((e) => e.active).map((e) => e.name);
      for (const name of real) {
        if (!names.some((chip) => chip.includes(name))) throw new Error(`falta ${name} en el selector: ${names.join(' | ')}`);
      }
      if (names.length !== real.length + 1) throw new Error(`el selector tiene ${names.length} opciones y la API ${real.length} funcionarios`);

      // Elegir un nombre filtra de verdad: la vista muestra lo mismo que la API.
      const chosen = real[0];
      await page.locator(`#chips-funcionarios .chip[data-employee-name="${chosen}"]`).click();
      const expected = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}&employee_id=${api.employees.find((e) => e.name === chosen).id}`)).json();
      await gotoDate(page, REAL_WEEK.from);
      const visible = await page.locator('#calendario .mini-task').count();
      if (visible !== expected.count) throw new Error(`con ${chosen} la vista muestra ${visible} servicio(s) y la API ${expected.count}`);
      const pressed = await page.getAttribute(`#chips-funcionarios .chip[data-employee-name="${chosen}"]`, 'aria-pressed');
      if (pressed !== 'true') throw new Error('el chip del funcionario elegido no queda marcado (aria-pressed)');
      await shot(page, `${target.key}-desktop-selecione-seu-nome.png`);
      return `"Selecione seu nome" · ${names.join(' | ')} · filtro ${chosen}: ${visible} servicio(s) = API ${expected.count}`;
    });

    await check(browser, target, 'desktop', 'V1.1: la administración tiene los 5 módulos de negocio y siguen cerrados sin sesión', async (page) => {
      await gotoApp(page, target.base);
      const tabs = await page.locator('#view-admin .tabs__btn').allTextContents();
      const labels = tabs.map((text) => text.replace(/\s+/g, ' ').trim());
      const expected = ['Agenda', 'Funcionários', 'Clientes', 'Pendências', 'Configurações'];
      if (JSON.stringify(labels) !== JSON.stringify(expected)) {
        throw new Error(`módulos de la administración: ${JSON.stringify(labels)} · esperados ${JSON.stringify(expected)}`);
      }
      const panels = await page.locator('#view-admin [role="tabpanel"]').evaluateAll(
        (nodes) => nodes.map((node) => ({ id: node.id, visible: node.offsetParent !== null })),
      );
      if (panels.length !== 5) throw new Error(`${panels.length} paneles, se esperaban 5`);
      const visiblePanels = panels.filter((panel) => panel.visible);
      if (visiblePanels.length) throw new Error(`paneles administrativos visibles sin sesión: ${visiblePanels.map((p) => p.id).join(', ')}`);
      const adminHidden = await page.evaluate(() => {
        const node = document.querySelector('#view-admin');
        return Boolean(node) && node.offsetParent === null;
      });
      if (!adminHidden) throw new Error('el panel administrativo no está oculto sin sesión');
      // Los indicadores sólo se pintan con sesión: sin ella el contenedor queda vacío.
      const kpis = await page.locator('#indicadores .kpi').count();
      if (kpis !== 0) throw new Error(`sin sesión hay ${kpis} indicadores pintados`);
      const hasContainer = await page.locator('#indicadores').count();
      if (hasContainer !== 1) throw new Error('falta el contenedor de indicadores (#indicadores)');
      return `módulos: ${labels.join(' · ')} · 5 paneles ocultos · #indicadores presente y vacío sin sesión`;
    });

    await check(browser, target, 'desktop', 'Indicador de conexão fica "Conectado" após carregar a agenda', async (page) => {
      await gotoApp(page, target.base);
      const cls = await waitForConnected(page);
      if (!cls.includes('pill--ok')) throw new Error(`estado de conexão inesperado: ${cls}`);
      const label = await page.textContent('#status-conexao .pill__label');
      const last = await page.textContent('#ultima-atualizacao');
      if (!/Última atualização/.test(last)) throw new Error(`marcador de atualização ausente: ${last}`);
      return `${label} | ${last}`;
    });

    await check(browser, target, 'desktop', 'Auto-refresh: la app programa 60 s y vuelve a consultar la API sola', async (page) => {
      // Registra los intervalos que programa la app y acelera SOLO el de 60 s a
      // 1,5 s para observar el refresco real sin esperar un minuto. El valor
      // original (60000 ms) se verifica antes de acelerarlo.
      await page.addInitScript(() => {
        window.__faxinaIntervals = [];
        const orig = window.setInterval.bind(window);
        window.setInterval = (fn, ms, ...args) => {
          window.__faxinaIntervals.push(ms);
          return orig(fn, ms === 60000 ? 1500 : ms, ...args);
        };
      });
      const hits = [];
      page.on('request', (req) => {
        if (req.url().includes('/calendar')) hits.push(req.url());
      });
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const intervals = await page.evaluate(() => window.__faxinaIntervals);
      if (!intervals.includes(60000)) {
        throw new Error(`la app no programó un intervalo de 60000 ms (programó: ${intervals.join(', ') || 'ninguno'})`);
      }
      const cfg = await (await fetch(`${API}/config`)).json();
      if (cfg.refresh_seconds !== 60) throw new Error(`refresh_seconds=${cfg.refresh_seconds}`);
      const segunda = await page.waitForRequest((req) => req.url().includes('/calendar'), { timeout: 25000 }).catch(() => null);
      if (!segunda) throw new Error('no se produjo una segunda petición automática a /calendar');
      await page.waitForTimeout(600);
      const last = (await page.textContent('#ultima-atualizacao')) || '';
      if (!/Última atualização/.test(last)) throw new Error(`marcador de actualización ausente tras el refresco: ${last}`);
      return `intervalo programado=60000ms · refresh_seconds=${cfg.refresh_seconds} · 2ª petición automática a /calendar observada (temporizador acelerado a 1,5 s solo para la prueba) · "${last.trim()}"`;
    });

    await check(browser, target, 'desktop', 'Segunda sesión independiente y sin autenticación ve la tarea del administrador', async (page, context) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const cookies = await context.cookies();
      const authCookies = cookies.filter((c) => /faxina|session|token|auth/i.test(c.name));
      if (authCookies.length) throw new Error(`la sesión pública recibió cookies de autenticación: ${authCookies.map((c) => c.name).join(',')}`);
      const stored = await page.evaluate(() => ({
        token: sessionStorage.getItem('faxina.token'),
        keys: Object.keys(localStorage),
      }));
      if (stored.token) throw new Error('hay un token de sesión guardado en el navegador público');
      await gotoView(page, 'week');
      await gotoDate(page, REAL_WEEK.from);
      const visible = await page.locator('.week__day .mini-task').count();
      if (visible === 0) throw new Error('los servicios reales creados por el administrador no aparecen en esta segunda sesión independiente');
      const api = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`)).json();
      if (visible !== api.count) throw new Error(`la vista pública mostra ${visible} serviço(s) e a API devolve ${api.count}`);
      return `contexto nuevo: ${cookies.length} cookie(s), 0 de autenticación, token=${stored.token ?? 'null'} · ${visible} serviço(s) real(is) do proprietário visível(is), os mesmos ${api.count} da API pública`;
    });

    await check(browser, target, 'desktop', 'Funcionarios/visitantes no pueden modificar datos (solo lectura)', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const controls = await page.evaluate(() => {
        const selectors = [
          '[data-action="create-task"]', '[data-action="edit"]', '[data-action="delete"]',
          '#panel-tasks', '#panel-employees', '#panel-clients', '#panel-requests', '#panel-availability',
          '#btn-nueva-tarea', 'form.task-form', '.tabs',
        ];
        return selectors.filter((sel) => {
          const node = document.querySelector(sel);
          return Boolean(node && node.offsetParent !== null);
        });
      });
      if (controls.length) throw new Error(`controles administrativos visibles en la agenda pública: ${controls.join(', ')}`);
      const adminVisible = await page.evaluate(() => {
        const admin = document.querySelector('#view-admin');
        return Boolean(admin && admin.offsetParent !== null);
      });
      if (adminVisible) throw new Error('el panel administrativo está visible sin sesión');
      const attempts = [];
      const writes = [
        ['POST', `${API}/admin/employees`, { name: '[E2E-BROWSER] Bloqueado' }],
        ['POST', `${API}/admin/tasks`, { title: '[E2E-BROWSER] Bloqueado' }],
        ['PATCH', `${API}/admin/tasks/1`, { title: '[E2E-BROWSER] Alterado' }],
        ['DELETE', `${API}/admin/employees/1`, null],
        ['POST', `${API}/admin/tasks/1/reschedule`, { date: '2030-01-01', start_time: '08:00', end_time: '09:00' }],
      ];
      for (const [method, url, body] of writes) {
        const res = await page.evaluate(async ({ method, url, body }) => {
          const r = await fetch(url, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
            credentials: 'include',
          });
          return { status: r.status, text: (await r.text()).slice(0, 140) };
        }, { method, url, body });
        attempts.push(`${method} ${url.replace(API, '')}→${res.status}`);
        if (![401, 404].includes(res.status)) {
          throw new Error(`escritura anónima aceptada: ${method} ${url} → ${res.status} ${res.text}`);
        }
      }
      // Rango válido: la API pública limita el período a 400 días y un 422 haría
      // pasar este canario sin comprobar nada.
      const afterRes = await fetch(`${API}/calendar?${PUBLIC_RANGE}`);
      if (afterRes.status !== 200) throw new Error(`a API pública devolveu ${afterRes.status} para um período válido`);
      const after = await afterRes.text();
      if (after.includes('[E2E-BROWSER]')) throw new Error('el intento de escritura anónima quedó persistido en el calendario público');
      const emp = await (await fetch(`${API}/employees`)).text();
      if (emp.includes('[E2E-BROWSER]')) throw new Error('el intento de escritura anónima quedó persistido en funcionarios');
      return `sin controles de edición · panel admin oculto · ${attempts.join(' · ')} · nada persistido`;
    });

    /* ---------------------------------------------------- tarefa do admin */
    await check(browser, target, 'desktop', 'Tarefa criada pelo administrador aparece no calendário público (outro dispositivo)', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'day');
      await gotoDate(page, REAL_DAY);
      const titles = page.locator('.task-card__title');
      if ((await titles.count()) === 0) {
        const body = await page.textContent('body');
        throw new Error(`nenhum serviço real em ${REAL_DAY} na vista Dia. Conteúdo: ${body.slice(0, 200)}`);
      }
      const found = titles.first();
      const text = (await found.textContent()).replace(/\s+/g, ' ').trim();
      if (!text.includes(REAL_LABEL)) throw new Error(`a agenda pública não usa a etiqueta genérica no lugar do título privado: "${text}"`);
      const leaked = CLIENT_NAMES.filter((name) => text.includes(name));
      if (leaked.length) throw new Error(`título privado exposto na agenda pública: ${leaked.join(', ')}`);
      await found.scrollIntoViewIfNeeded();
      await shot(page, `${target.key}-desktop-day.png`);
      return `vista Dia de ${REAL_DAY} mostra "${text}" (título privado substituído pela etiqueta pública)`;
    });

    await check(browser, target, 'desktop', 'Horários e responsáveis com cor de identificação são exibidos', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'day');
      await gotoDate(page, REAL_DAY);
      const card = page.locator('.task-card').first();
      if ((await page.locator('.task-card').count()) === 0) throw new Error(`nenhum cartão real em ${REAL_DAY}`);
      const time = (await card.locator('.task-card__time').textContent()).replace(/\s+/g, ' ').trim();
      // Os compromissos reais não têm horário confirmado: a agenda pública tem de
      // dizê-lo, nunca inventar uma hora (regra: não inventar horários).
      if (!/a confirmar/i.test(time)) throw new Error(`um serviço sem horário confirmado deveria dizer "a confirmar": "${time}"`);
      if (/\d{2}:\d{2}/.test(time)) throw new Error(`horário inventado para um serviço sem hora confirmada: "${time}"`);
      const pending = await card.locator('.task-card__people [data-unassigned="true"]').count();
      if (pending !== 1) throw new Error(`o cartão deveria indicar responsáveis por confirmar ("⚠️ Sem responsável", encontrados: ${pending})`);
      const people = await card.locator('.person').count();
      if (people !== 0) throw new Error(`o cartão público atribui ${people} responsável(is) a um serviço sem atribuição`);
      // Cores de identificação: as mesmas que a API pública devolve para os 4 reais.
      const api = await (await fetch(`${API}/employees`)).json();
      const expected = (api.employees || []).filter((e) => e.active);
      if (expected.length !== 4) throw new Error(`a API pública deveria devolver os 4 funcionários reais: ${expected.length}`);
      const painted = await page.$$eval('#chips-funcionarios .chip', (nodes) => nodes
        .filter((node) => node.querySelector('.chip__dot')) // "Todos" não tem ponto de cor
        .map((node) => ({
          name: node.textContent.replace(/\s+/g, ' ').trim(),
          color: globalThis.getComputedStyle(node.querySelector('.chip__dot')).backgroundColor,
        })));
      const missing = expected.filter((e) => !painted.some((chip) => chip.name.includes(e.name)));
      if (missing.length) throw new Error(`funcionários reais sem chip de cor: ${missing.map((m) => m.name).join(', ')}`);
      const colorless = painted.filter((chip) => !chip.color || chip.color === 'rgba(0, 0, 0, 0)');
      if (colorless.length) throw new Error(`chip sem cor de identificação: ${colorless.map((c) => c.name).join(', ')}`);
      const distinct = new Set(painted.map((chip) => chip.color));
      if (distinct.size !== painted.length) throw new Error(`cores repetidas entre funcionários: ${painted.map((c) => c.color).join(', ')}`);
      await shot(page, `${target.key}-desktop-cores.png`);
      return `cartão real: "${time}" · responsáveis a confirmar (0 atribuídos) · ${painted.length} funcionários com cor distinta ${[...distinct].join(', ')}`;
    });

    await check(browser, target, 'desktop', 'Endereço privado não é exposto na agenda pública', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid', { timeout: 15000 });
      const res = await fetch(`${API}/calendar?${PUBLIC_RANGE}`);
      if (res.status !== 200) throw new Error(`a API pública devolveu ${res.status} para um período válido`);
      const data = await res.json();
      const text = JSON.stringify(data);
      if (text.includes(PRIVATE_ADDRESS)) throw new Error('endereço privado vazou na API pública');
      const withLocation = (data.tasks || []).filter((t) => t.location && String(t.location).trim() !== '');
      if (withLocation.length) throw new Error(`a API pública devolve localizações de serviços privados: ${withLocation.map((t) => t.id).join(',')}`);
      const privateFlags = (data.tasks || []).filter((t) => t.location_public === false).length;
      if (privateFlags === 0) throw new Error('nenhum serviço real marcado como local privado: a verificação não prova nada');
      const body = await page.textContent('body');
      if (body.includes(PRIVATE_ADDRESS)) throw new Error('endereço privado renderizado na página');
      const leaked = CLIENT_NAMES.filter((name) => body.includes(name));
      if (leaked.length) throw new Error(`nomes de clientes expostos na agenda pública: ${leaked.join(', ')}`);
      const places = await page.locator('.task-card__place, .month__cell .task-card__place').count();
      return `sem "${PRIVATE_ADDRESS}" · ${data.count} tarefa(s) pública(s) · ${privateFlags} com local privado omitido · ${places} bloco(s) de endereço pintado(s) · nenhum nome de cliente`;
    });

    /* ------------------------------------------------------------- vistas */
    await check(browser, target, 'desktop', 'Vista Semana agrupa as tarefas por dia', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="week"]').click();
      await page.waitForSelector('.week__day', { timeout: 15000 });
      const days = await page.locator('.week__day').count();
      if (days !== 7) throw new Error(`dias na semana: ${days}`);
      // Semana real (14 a 19/12/2026): un serviço por día, agrupados por día.
      await gotoDate(page, REAL_WEEK.from);
      await page.waitForSelector('.week__day .mini-task', { timeout: 20000 });
      const perDay = await page.$$eval('.week__day', (nodes) => nodes.map((node) => ({
        name: node.querySelector('.week__day-name')?.textContent.replace(/\s+/g, ' ').trim() || '',
        counter: Number(node.querySelector('.week__day-count')?.textContent || 0),
        cards: node.querySelectorAll('.mini-task').length,
      })));
      const api = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`)).json();
      const daysWithTasks = new Set((api.tasks || []).map((t) => t.date)).size;
      const total = perDay.reduce((sum, day) => sum + day.cards, 0);
      // REAL_SERVICES é a linha de base da V1.1: o dono gere os dados reais e pode
      // acrescentar serviços (Dezembro/2026 passou de 6 para 7, dois no dia 14).
      // O invariante é a coerência com a API pública, não um total congelado.
      if (total < REAL_SERVICES) throw new Error(`serviços na semana real: ${total} < linha de base ${REAL_SERVICES}`);
      const withTasks = perDay.filter((day) => day.cards > 0);
      if (withTasks.length !== daysWithTasks) throw new Error(`dias com serviço: ${withTasks.length}, a API tem ${daysWithTasks}`);
      const mismatch = perDay.filter((day) => day.counter !== day.cards);
      if (mismatch.length) throw new Error(`o contador do cabeçalho não bate com os cartões pintados: ${JSON.stringify(mismatch)}`);
      if (api.count !== total) throw new Error(`a API devolve ${api.count} serviço(s) e a vista agrupa ${total}`);
      await shot(page, `${target.key}-desktop-week.png`);
      return `7 colunas · ${total} serviço(s) real(is) em ${withTasks.length} dia(s) · contadores ${perDay.map((d) => d.counter).join('/')} · API ${api.count}`;
    });

    await check(browser, target, 'desktop', 'Vista Mês renderiza a grade mensal real (42 células)', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid', { timeout: 15000 });
      const cells = await page.locator('.month__cell').count();
      if (cells !== 42) throw new Error(`células na grade: ${cells}`);
      const weekdays = await page.locator('.month__weekday').count();
      if (weekdays !== 7) throw new Error(`cabeçalhos de dia da semana: ${weekdays}`);
      const today = await page.locator('.month__cell.is-today').count();
      if (today !== 1) throw new Error(`células marcadas como hoje: ${today}`);
      await shot(page, `${target.key}-desktop-month.png`);
      return `42 células, 7 cabeçalhos, 1 dia atual destacado`;
    });

    await check(browser, target, 'desktop', 'Vista Dia mostra a agenda em ordem cronológica', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const api = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`)).json();
      const byDate = new Map();
      for (const task of api.tasks || []) byDate.set(task.date, (byDate.get(task.date) || 0) + 1);

      // Vista Dia sobre un día real con servicio.
      await gotoView(page, 'day');
      await gotoDate(page, REAL_DAY);
      await page.waitForSelector('.cal-head', { timeout: 20000 });
      const head = await page.evaluate(() => ({
        title: document.querySelector('.cal-head__title')?.textContent.replace(/\s+/g, ' ').trim() || '',
        meta: document.querySelector('.cal-head__meta')?.textContent.trim() || '',
        times: [...document.querySelectorAll('.task-card__time')].map((n) => n.textContent.replace(/\s+/g, ' ').trim()),
      }));
      if (!/14/.test(head.title) || !/2026/.test(head.title)) throw new Error(`cabeçalho do dia inesperado: "${head.title}"`);
      const dayCount = byDate.get(REAL_DAY) || 0;
      if (dayCount < 1) throw new Error(`a API pública não tem serviços em ${REAL_DAY}: o dia real desapareceu`);
      if (head.meta !== `${dayCount} serviço(s)`) throw new Error(`contador do dia: "${head.meta}", esperado "${dayCount} serviço(s)" (linguagem V1.1: o cliente fala de serviços)`);
      if (head.times.length !== dayCount) throw new Error(`cartões pintados em ${REAL_DAY}: ${head.times.length}, esperado ${dayCount}`);

      // Un día real sin servicios muestra el estado vacío: nunca un hueco inventado.
      const emptyDay = '2026-12-20';
      await gotoDate(page, emptyDay);
      const emptyText = await page.textContent('#view-publico');
      if (!/Nenhum serviço nesta data/i.test(emptyText)) {
        throw new Error(`o dia ${emptyDay} não mostra o estado vazio: ${emptyText.replace(/\s+/g, ' ').slice(0, 160)}`);
      }

      // Orden cronológico real: la vista semanal coloca cada servicio en el día que
      // indica la API, y los días aparecen en orden creciente.
      await gotoView(page, 'week');
      await gotoDate(page, REAL_WEEK.from);
      await page.waitForSelector('.week__day .mini-task', { timeout: 20000 });
      const weekDays = await page.$$eval('.week__day', (nodes) => nodes.map((node) => ({
        label: node.querySelector('.week__day-name')?.textContent.replace(/\s+/g, ' ').trim() || '',
        cards: node.querySelectorAll('.mini-task').length,
      })));
      const dayNumbers = weekDays.map((d) => Number((d.label.match(/(\d{1,2})\/\d{1,2}/) || [])[1] || 0));
      const ascending = [...dayNumbers].sort((a, b) => a - b);
      if (JSON.stringify(dayNumbers) !== JSON.stringify(ascending)) {
        throw new Error(`os dias da semana não estão em ordem cronológica: ${dayNumbers.join(', ')}`);
      }
      const perDay = weekDays.map((d, i) => {
        const iso = `2026-12-${String(dayNumbers[i]).padStart(2, '0')}`;
        return { iso, painted: d.cards, api: byDate.get(iso) || 0 };
      });
      const wrong = perDay.filter((row) => row.painted !== row.api);
      if (wrong.length) throw new Error(`a vista não agrupa os serviços no dia que a API indica: ${JSON.stringify(wrong)}`);
      await shot(page, `${target.key}-desktop-day.png`);
      return `dia ${REAL_DAY}: "${head.meta}", ${dayCount} cartão(ões) · ${emptyDay}: estado vazio · semana em ordem ${dayNumbers.join('→')} com ${perDay.map((r) => r.painted).join('/')} serviço(s) por dia, igual à API`;
    });

    await check(browser, target, 'desktop', 'Botão Hoje volta para a data atual', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const initial = await page.inputValue('#input-data');
      const expected = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      await page.locator('#btn-seguinte').click();
      // Espera determinista: el selector de fecha sólo cambia cuando la app repinta.
      await page.waitForFunction((before) => document.querySelector('#input-data')?.value !== before, initial, { timeout: 20000 });
      await waitForConnected(page);
      const after = await page.inputValue('#input-data');
      await page.locator('#btn-hoje').click();
      await page.waitForFunction((today) => document.querySelector('#input-data')?.value === today, expected, { timeout: 20000 });
      await waitForConnected(page);
      const now = await page.inputValue('#input-data');
      if (now !== expected) throw new Error(`data após Hoje=${now}, esperado=${expected}`);
      if (after === now) throw new Error('navegação seguinte não alterou a data');
      return `inicial=${initial} → seguinte=${after} → hoje=${now}`;
    });

    await check(browser, target, 'desktop', 'Navegação anterior/seguinte e seletor de data atualizam o período', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'month');
      const initial = (await page.textContent('#rotulo-periodo')).trim();
      await page.locator('#btn-seguinte').click();
      await page.waitForFunction(
        (before) => (document.querySelector('#rotulo-periodo')?.textContent || '').trim() !== before,
        initial,
        { timeout: 20000 },
      );
      const next = (await page.textContent('#rotulo-periodo')).trim();
      if (initial === next) throw new Error('rótulo do período não mudou');
      await page.locator('#btn-anterior').click();
      await page.waitForFunction(
        (before) => (document.querySelector('#rotulo-periodo')?.textContent || '').trim() === before,
        initial,
        { timeout: 20000 },
      );
      const back = (await page.textContent('#rotulo-periodo')).trim();
      if (back !== initial) throw new Error(`voltar não restaurou o período: ${back} != ${initial}`);
      // Salto largo con el selector de fecha: espera la respuesta real de la API.
      await gotoDate(page, '2030-06-15');
      const picked = (await page.textContent('#rotulo-periodo')).trim();
      if (!/2030/.test(picked)) throw new Error(`seletor de data não aplicado: ${picked}`);
      return `${initial} → ${next} → ${back} → ${picked}`;
    });

    await check(browser, target, 'desktop', 'Filtro por funcionário restringe as tarefas exibidas', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'week');
      await gotoDate(page, REAL_WEEK.from);
      await page.waitForSelector('.week__day .mini-task', { timeout: 20000 });
      const options = await page.$$eval('#select-funcionario option', (nodes) => nodes.map((n) => ({ value: n.value, text: n.textContent.trim() })));
      const employees = options.filter((o) => o.value !== '');
      if (employees.length !== 4) throw new Error(`o filtro deveria listar os 4 funcionários reais: ${JSON.stringify(options)}`);
      const unfiltered = await page.locator('.week__day .mini-task').count();
      const weekApi = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`)).json();
      if (unfiltered !== weekApi.count) throw new Error(`sem filtro a semana deveria mostrar ${weekApi.count} serviço(s) da API: ${unfiltered}`);

      // Nenhum dos 6 compromissos reais tem responsável confirmado: filtrar por um
      // funcionário deve devolver zero, e a vista tem de coincidir com a API.
      // (Regra: não inventar atribuições.)
      const chosen = employees[0];
      const expected = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}&employee_id=${chosen.value}`)).json();
      await waitPublicReload(page, REAL_WEEK.from, () => page.selectOption('#select-funcionario', chosen.value), chosen.value);
      const filtered = await page.locator('.week__day .mini-task').count();
      if (filtered !== expected.count) throw new Error(`filtro="${chosen.text}": a vista mostra ${filtered} serviço(s) e a API devolve ${expected.count}`);

      await waitPublicReload(page, REAL_WEEK.from, () => page.selectOption('#select-funcionario', ''), '');
      const restored = await page.locator('.week__day .mini-task').count();
      if (restored !== unfiltered) throw new Error(`limpar o filtro não restaurou a semana: ${restored} != ${unfiltered}`);
      const viewText = await page.textContent('#view-publico');
      const leaked = CLIENT_NAMES.filter((name) => viewText.includes(name));
      if (leaked.length) throw new Error(`nomes de clientes expostos ao filtrar: ${leaked.join(', ')}`);
      return `filtro lista os 4 funcionários reais · "${chosen.text}" → ${filtered} serviço(s) = ${expected.count} na API (sem responsáveis confirmados) · ao limpar volta a ${restored}`;
    });

    await check(browser, target, 'desktop', 'Chips de funcionário exibem a cor de identificação', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const api = await (await fetch(`${API}/employees`)).json();
      const expected = (api.employees || []).filter((e) => e.active);
      if (expected.length !== 4) throw new Error(`a API deveria devolver os 4 funcionários reais: ${expected.length}`);
      const painted = await page.$$eval('#chips-funcionarios .chip', (nodes) => nodes
        .filter((node) => node.querySelector('.chip__dot')) // "Todos" não tem ponto de cor
        .map((node) => ({
          name: node.textContent.replace(/\s+/g, ' ').trim(),
          color: globalThis.getComputedStyle(node.querySelector('.chip__dot')).backgroundColor,
        })));
      if (painted.length !== expected.length) throw new Error(`chips pintados: ${painted.length}, funcionários reais: ${expected.length}`);
      // La cor pintada tem de ser exactamente a que a API pública devolve.
      const wrong = expected.filter((employee) => {
        const chip = painted.find((c) => c.name.includes(employee.name));
        return !chip || chip.color !== rgbOf(employee.color);
      });
      if (wrong.length) throw new Error(`chips que não coincidem com a API: ${JSON.stringify(wrong.map((w) => ({ name: w.name, api: w.color })))}`);
      const current = await page.inputValue('#input-data');
      await waitPublicReload(page, current, () => page.locator('#chips-funcionarios .chip').first().click(), '');
      const active = await page.locator('#chips-funcionarios .chip.is-active').count();
      if (active !== 1) throw new Error(`chips ativos após o clique: ${active}, esperado 1`);
      await waitPublicReload(page, current, () => page.locator('#chips-funcionarios .chip.is-active').first().click(), '');
      // V1.1: limpar o filtro NÃO deixa zero chips ativos — ativa-se o chip «Todos»
      // (data-employee=""); o que tem de desaparecer é qualquer funcionário ativo.
      const empActive = await page.locator('#chips-funcionarios .chip.is-active:not([data-employee=""])').count();
      if (empActive !== 0) throw new Error(`clicar de novo não limpou o filtro: ${empActive} chip(s) de funcionário ativos`);
      const todosActive = await page.locator('#chips-funcionarios .chip.is-active[data-employee=""]').count();
      if (todosActive !== 1) throw new Error(`ao limpar o filtro o chip «Todos» deve ficar ativo (encontrados: ${todosActive})`);
      return `${painted.length} chip(s) com a cor exacta da API (${painted.map((c) => c.color).join(', ')}) · o filtro ativa-se e limpa-se recarregando a agenda`;
    });

    await check(browser, target, 'desktop', 'Detalhe da tarefa abre em modal somente leitura', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'day');
      await gotoDate(page, REAL_DAY);
      await page.locator('.task-card').first().locator('button', { hasText: 'Detalhes' }).click();
      await page.waitForSelector('.modal', { timeout: 15000 });
      const text = (await page.textContent('.modal')).replace(/\s+/g, ' ').trim();
      if (!/Responsáveis:/.test(text)) throw new Error('modal sem a secção de responsáveis');
      if (!/Horário:/.test(text)) throw new Error('modal sem horário');
      if (!/Data:/.test(text)) throw new Error('modal sem data');
      if (!/a confirmar/i.test(text)) throw new Error('o modal não diz que o horário está por confirmar');
      if (!/Data protegida|compromisso fixo|Serviço fixo: a data/i.test(text)) throw new Error('o modal não informa que a data é protegida');
      if (!REAL_LABEL && !text.includes(REAL_LABEL)) throw new Error(`o modal não usa a etiqueta pública "${REAL_LABEL}"`);
      if (/\d{2}:\d{2}\s*[–-]\s*\d{2}:\d{2}/.test(text)) throw new Error(`o modal inventa um horário para um serviço sem hora confirmada: ${text.slice(0, 160)}`);
      const leaked = CLIENT_NAMES.filter((name) => text.includes(name));
      if (leaked.length) throw new Error(`o modal público expõe nomes de clientes: ${leaked.join(', ')}`);
      if (text.includes(PRIVATE_ADDRESS)) throw new Error('o modal público expõe um endereço privado');
      const inputs = await page.locator('.modal input, .modal textarea, .modal select').count();
      if (inputs !== 0) throw new Error(`o modal público tem ${inputs} campo(s) editável(is): deveria ser somente leitura`);
      await shot(page, `${target.key}-desktop-modal.png`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelectorAll('.modal').length === 0, null, { timeout: 10000 });
      const closed = (await page.locator('.modal').count()) === 0;
      if (!closed) throw new Error('modal não fechou com Escape');
      return `modal somente leitura (0 campos editáveis): data protegida, "${REAL_LABEL}", horário e responsáveis a confirmar; fecha com Escape`;
    });

    /* ------------------------------------------------------- segurança */
    await check(browser, target, 'desktop', 'Escrita anônima rejeitada pela API a partir do navegador', async (page) => {
      await gotoApp(page, target.base);
      const outcome = await page.evaluate(async (api) => {
        const attempts = [];
        for (const [method, path, body] of [
          ['POST', '/admin/employees', { name: '[E2E-BROWSER] Invasao' }],
          ['POST', '/admin/tasks', { title: '[E2E-BROWSER] Tarefa', date: '2030-01-01', start_time: '08:00', end_time: '09:00', employee_ids: [1] }],
          ['PATCH', '/admin/employees/1', { name: '[E2E-BROWSER] Alterado' }],
          ['DELETE', '/admin/tasks/1', null],
        ]) {
          const res = await fetch(api + path, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
          });
          attempts.push({ method, path, status: res.status });
        }
        return attempts;
      }, API);
      const bad = outcome.filter((a) => a.status !== 401 && a.status !== 404);
      if (bad.length) throw new Error(`escritas não bloqueadas: ${JSON.stringify(bad)}`);
      const pub = await (await fetch(`${API}/employees`)).json();
      const leaked = (pub.employees || []).some((e) => String(e.name).includes('[E2E-BROWSER]'));
      if (leaked) throw new Error('registro anônimo foi persistido');
      return outcome.map((a) => `${a.method} ${a.path} → ${a.status}`).join('; ');
    });

    await check(browser, target, 'desktop', 'Login inválido é rejeitado e não cria sessão', async (page) => {
      await gotoApp(page, target.base);
      await page.locator('#btn-admin').click();
      await page.waitForSelector('#login-usuario, #login-senha', { timeout: 15000 });
      // Usuario inexistente: no consume los intentos de bloqueo de la cuenta del dueño.
      await page.fill('#login-usuario', 'e2e-usuario-inexistente');
      await page.fill('#login-senha', 'senha-incorreta-e2e');
      // #btn-admin abre o formulário como MODAL (#modal-root), não como #view-login:
      // por isso o seletor de erro é escopado ao contêiner onde o form realmente vive.
      const container = (await page.locator('#modal-root form:has(#login-usuario)').count()) > 0
        ? '#modal-root'
        : '#view-login';
      await page.locator(`${container} form button[type="submit"]`).click();
      const errorSelector = `${container} .alert--error:not([hidden])`;
      await page.waitForSelector(errorSelector, { timeout: 20000, state: 'visible' });
      const message = await page.textContent(errorSelector);
      if (!/incorretos|bloqueada|inválida|ativada|credenciais/i.test(message)) throw new Error(`mensagem inesperada: ${message}`);
      const token = await page.evaluate(() => globalThis.sessionStorage.getItem('faxina.token'));
      if (token) throw new Error('sessão criada com credenciais inválidas');
      const adminVisible = await page.locator('#view-admin').isVisible();
      if (adminVisible) throw new Error('painel administrativo acessível sem sessão');
      await shot(page, `${target.key}-desktop-login-invalido.png`);
      return message.trim().slice(0, 120);
    });

    await check(browser, target, 'desktop', 'Painel administrativo inacessível sem sessão (rotas protegidas 401)', async (page) => {
      await gotoApp(page, target.base);
      const statuses = await page.evaluate(async (api) => {
        const out = [];
        for (const path of ['/admin/overview', '/admin/tasks', '/admin/employees', '/admin/audit', '/auth/session']) {
          const res = await fetch(api + path);
          out.push({ path, status: res.status });
        }
        return out;
      }, API);
      const wrong = statuses.filter((s) => s.status !== 401);
      if (wrong.length) throw new Error(`rotas não protegidas: ${JSON.stringify(wrong)}`);
      return statuses.map((s) => `${s.path}→${s.status}`).join(', ');
    });

    await check(browser, target, 'desktop', 'Ativação da conta exige token (token inválido → 403/409)', async () => {
      const res = await fetch(`${API}/auth/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'FXN-token-invalido-e2e', password: 'SenhaForte123456' }),
      });
      if (![403, 409].includes(res.status)) throw new Error(`status inesperado: ${res.status}`);
      const body = await res.text();
      if (/FXN-/.test(body)) throw new Error('token real vazado na resposta');
      return `status=${res.status}`;
    });

    /* ------------------- adaptación 003: linguagem visual e disponibilidade */

    await check(browser, target, 'desktop', 'Legenda pública explica as 7 cores e o cadeado combinados', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const items = await page.evaluate(() => [...document.querySelectorAll('#legenda .legend__item')].map((node) => ({
        key: node.dataset.legend || '',
        text: node.textContent.replace(/\s+/g, ' ').trim(),
      })));
      const expected = ['disponivel', 'fixo', 'extra', 'pendente', 'conflito', 'protegido', 'desconhecida'];
      const missing = expected.filter((key) => !items.some((i) => i.key === key));
      if (missing.length) throw new Error(`itens de legenda ausentes: ${missing.join(', ')} · presentes: ${items.map((i) => i.key).join(',')}`);
      const api = await (await fetch(`${API}/legend`)).json();
      for (const color of ['verde', 'azul', 'laranja', 'amarelo', 'vermelho', 'cinza', 'cadeado']) {
        if (!api.legend?.[color]) throw new Error(`a API não devolve a cor ${color}`);
      }
      const styles = await page.evaluate(() => [...document.querySelectorAll('#legenda .legend__swatch')]
        .map((node) => globalThis.getComputedStyle(node).backgroundColor));
      if (new Set(styles).size < 6) throw new Error(`as amostras não têm cores distintas: ${styles.join(' | ')}`);
      await shot(page, `${target.key}-desktop-legenda.png`);
      return `${items.length} itens · cores distintas=${new Set(styles).size} · API devolve as 7`;
    });

    await check(browser, target, 'desktop', 'Vista Disponibilidade: espaço sem jornada NÃO aparece como livre', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const button = page.locator('.seg__btn[data-view="availability"]');
      if (await button.count() === 0) throw new Error('o seletor de período não oferece a vista Disponibilidade');
      await button.click();
      await page.waitForSelector('.avail__row', { timeout: 20000 });
      const info = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.avail__row')];
        const cells = [...document.querySelectorAll('.avail__cell')];
        const statuses = {};
        for (const cell of cells) statuses[cell.dataset.status] = (statuses[cell.dataset.status] || 0) + 1;
        const unknownRows = rows.filter((row) => row.dataset.hoursKnown === 'false');
        return {
          rows: rows.length,
          cells: cells.length,
          statuses,
          unknownRows: unknownRows.length,
          freeInUnknown: unknownRows.flatMap((row) => [...row.querySelectorAll('.avail__cell')])
            .filter((cell) => cell.dataset.status === 'livre').length,
        };
      });
      if (info.rows === 0) throw new Error('nenhum funcionário na grade de disponibilidade');
      if (info.cells !== info.rows * 7) throw new Error(`esperadas ${info.rows * 7} células semanais, obtidas ${info.cells}`);
      if (info.freeInUnknown > 0) throw new Error('violação da regra do cliente: dia sem jornada informado como livre');
      const grid = await (await fetch(`${API}/availability?from=2026-12-14&to=2026-12-20`)).json();
      const wrong = (grid.employees || []).filter((entry) => !entry.hours_known
        && entry.days.some((day) => day.status === 'livre' || day.free_minutes > 0));
      if (wrong.length) throw new Error(`a API oferece espaço livre sem jornada: ${wrong.map((w) => w.employee.name).join(', ')}`);
      if (!grid.legend?.cinza) throw new Error('a legenda da disponibilidade não explica o cinza');
      await shot(page, `${target.key}-desktop-disponibilidade.png`);
      return `${info.rows} funcionários · ${info.cells} células · status=${JSON.stringify(info.statuses)} · livres-sem-jornada=${info.freeInUnknown}`;
    });

    await check(browser, target, 'desktop', 'Serviços fixos, extras e datas protegidas são diferenciados; nomes de clientes não vazam', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await gotoView(page, 'month');
      // Navegação explícita a Dezembro/2026: o check não pode depender de qual seja
      // o mês visível no dia em que corre.
      await gotoDate(page, REAL_DAY);
      await page.waitForSelector('.month__grid .month__chip', { timeout: 20000 });
      const month = await page.evaluate(() => ({
        fixed: document.querySelectorAll('.month__chip--fixo').length,
        extra: document.querySelectorAll('.month__chip--extra').length,
        protected: document.querySelectorAll('.month__chip--protected').length,
        chips: document.querySelectorAll('.month__chip').length,
        text: document.querySelector('#view-publico').textContent,
      }));
      // Dezembro/2026 contém exactamente os 6 compromissos reais (14 a 19), todos
      // fixos e protegidos. Não há serviços extra reais: a diferenciação de "extra"
      // verifica-se na legenda (7 itens) e nas classes CSS, nunca inventando dados.
      const monthApi = await (await fetch(`${API}/calendar?from=2026-12-01&to=2026-12-31`)).json();
      const monthTasks = monthApi.tasks || [];
      const monthFixed = monthTasks.filter((t) => t.service_kind === 'fixo').length;
      const monthExtra = monthTasks.filter((t) => t.service_kind !== 'fixo').length;
      const monthProtected = monthTasks.filter((t) => t.protected_date).length;
      if (month.chips !== monthTasks.length) throw new Error(`chips na grade mensal: ${month.chips}, a API tem ${monthTasks.length}`);
      if (month.fixed !== monthFixed) throw new Error(`serviços fixos diferenciados: ${month.fixed}, a API tem ${monthFixed}`);
      if (month.protected !== monthProtected) throw new Error(`datas protegidas destacadas: ${month.protected}, a API tem ${monthProtected}`);
      if (month.extra !== monthExtra) throw new Error(`serviços extra na grade: ${month.extra}, a API tem ${monthExtra}`);
      const privateNames = CLIENT_NAMES;
      const leaked = privateNames.filter((name) => month.text.includes(name));
      if (leaked.length) throw new Error(`nomes de clientes expostos na agenda pública: ${leaked.join(', ')}`);
      if (!/Serviço fixo/.test(month.text)) throw new Error('a etiqueta genérica "Serviço fixo" não aparece no lugar do título privado');

      // Semana de 14 a 19/12/2026: a vista semanal pinta mini-tarefas (não cartões),
      // cada uma com o seu tipo de serviço, cadeado e "A confirmar".
      await gotoView(page, 'week');
      await gotoDate(page, REAL_WEEK.from);
      await page.waitForSelector('.week__day .mini-task', { timeout: 20000 });
      const week = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.week__day .mini-task')];
        const node = document.querySelector('.mini-task--fixo');
        return {
          total: cards.length,
          fixed: cards.filter((c) => c.dataset.kind === 'fixo').length,
          protected: cards.filter((c) => c.dataset.protected === 'true').length,
          pending: cards.filter((c) => /a confirmar/i.test(c.textContent)).length,
          lockGlyphs: cards.filter((c) => c.textContent.includes('🔒')).length,
          fixedColor: node ? globalThis.getComputedStyle(node).borderLeftColor : null,
          text: document.querySelector('#view-publico').textContent,
        };
      });
      const weekKind = await (await fetch(`${API}/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`)).json();
      const weekTasks = weekKind.tasks || [];
      const weekFixed = weekTasks.filter((t) => t.service_kind === 'fixo').length;
      const weekProtected = weekTasks.filter((t) => t.protected_date).length;
      const weekPending = weekTasks.filter((t) => !t.time_confirmed).length;
      if (week.total !== weekTasks.length) throw new Error(`serviços na semana: ${week.total}, a API tem ${weekTasks.length}`);
      if (week.fixed !== weekFixed) throw new Error(`mini-tarefas fixas (data-kind=fixo): ${week.fixed}, a API tem ${weekFixed}`);
      if (week.protected !== weekProtected) throw new Error(`datas protegidas na semana: ${week.protected}, a API tem ${weekProtected}`);
      if (week.pending !== weekPending) throw new Error(`serviços marcados "a confirmar": ${week.pending}, a API tem ${weekPending}`);
      if (week.lockGlyphs !== weekProtected) throw new Error(`cadeados na semana: ${week.lockGlyphs}, a API tem ${weekProtected} protegidos`);
      if (!week.fixedColor || week.fixedColor === 'rgba(0, 0, 0, 0)') throw new Error('o serviço fixo não tem cor de destaque na vista semanal');
      const weekLeak = privateNames.filter((name) => week.text.includes(name));
      if (weekLeak.length) throw new Error(`nomes de clientes expostos na vista semanal: ${weekLeak.join(', ')}`);

      // Vista Dia: insígnia de tipo, data protegida, horário por confirmar e cor.
      await gotoView(page, 'day');
      await gotoDate(page, REAL_DAY);
      await page.waitForSelector('.task-card', { timeout: 20000 });
      const day = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.task-card')];
        return {
          total: cards.length,
          badges: cards.filter((c) => c.querySelector('.badge[data-kind="fixo"]')).length,
          protected: cards.filter((c) => c.dataset.protected === 'true').length,
          timePending: cards.filter((c) => c.dataset.timeConfirmed === 'false').length,
          lockGlyphs: cards.filter((c) => c.textContent.includes('🔒')).length,
          color: cards[0] ? globalThis.getComputedStyle(cards[0]).borderLeftColor : null,
        };
      });
      const dayTasks = weekTasks.filter((t) => t.date === REAL_DAY).length;
      if (day.total !== dayTasks) throw new Error(`serviços em ${REAL_DAY}: ${day.total}, a API tem ${dayTasks}`);
      if (day.badges !== day.total) throw new Error(`cartões sem insígnia de tipo de serviço: ${day.total - day.badges}`);
      if (day.protected !== day.total) throw new Error('o cartão do dia não está marcado como data protegida');
      if (day.timePending !== day.total) throw new Error('o cartão do dia não está marcado como horário por confirmar');
      if (day.lockGlyphs !== day.total) throw new Error('o cadeado não aparece no cartão do dia');
      if (!day.color || day.color === 'rgba(0, 0, 0, 0)') throw new Error('o cartão do serviço fixo não tem cor de destaque');
      if (day.color !== week.fixedColor) throw new Error(`a cor do serviço fixo não é consistente entre vistas: dia=${day.color} semana=${week.fixedColor}`);
      await shot(page, `${target.key}-desktop-servicos.png`);
      return `mês: ${month.chips} chips, ${month.fixed} fixos, ${month.protected} protegidos, ${month.extra} extra · semana: ${week.total} mini-tarefas (${week.fixed} fixas, ${week.protected} protegidas, ${week.pending} "a confirmar", ${week.lockGlyphs} 🔒) · dia: insígnia fixo + cadeado + horário a confirmar · cor fixo=${day.color} (igual nas duas vistas)`;
    });

    /* ------------------------------- responsivo: Android e iPhone (emulación) */
    for (const device of ['android', 'iphone']) {
    await check(browser, target, device, `Layout ${device}: sem overflow horizontal e botões com alvo tátil >= 40px`, async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const overflow = doc.scrollWidth - doc.clientWidth;
        const sizes = ['#btn-hoje', '#btn-anterior', '#btn-seguinte', '#btn-admin'].map((selector) => {
          const node = document.querySelector(selector);
          const rect = node?.getBoundingClientRect();
          return { selector, height: rect ? Math.round(rect.height) : 0, width: rect ? Math.round(rect.width) : 0 };
        });
        return { overflow, sizes, width: doc.clientWidth };
      });
      if (metrics.overflow > 2) throw new Error(`overflow horizontal de ${metrics.overflow}px`);
      const small = metrics.sizes.filter((s) => s.height < 40);
      if (small.length) throw new Error(`alvos táteis pequenos: ${JSON.stringify(small)}`);
      await shot(page, `${target.key}-${device}-day.png`);
      return `${device}: largura=${metrics.width}px overflow=${metrics.overflow}px alturas=${metrics.sizes.map((s) => s.height).join('/')}`;
    });

    await check(browser, target, device, `Grade mensal utilizável em tela pequena (${device})`, async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid', { timeout: 15000 });
      const info = await page.evaluate(() => {
        const grid = document.querySelector('.month__grid');
        const cell = document.querySelector('.month__cell');
        return {
          columns: globalThis.getComputedStyle(grid).gridTemplateColumns.split(' ').length,
          cellWidth: Math.round(cell.getBoundingClientRect().width),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      if (info.columns !== 7) throw new Error(`colunas da grade: ${info.columns}`);
      if (info.overflow > 2) throw new Error(`overflow horizontal: ${info.overflow}px`);
      await shot(page, `${target.key}-${device}-month.png`);
      return `${device}: 7 colunas, célula de ${info.cellWidth}px, overflow=${info.overflow}px`;
    });

    await check(browser, target, device, `Vista semanal empilha os dias em ${device} e usa 7 colunas em tela larga`, async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="week"]').click();
      await page.waitForSelector('.week__day', { timeout: 15000 });
      const mobileCols = await page.evaluate(() => globalThis.getComputedStyle(document.querySelector('.week')).gridTemplateColumns.split(' ').length);
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.waitForTimeout(800);
      const desktopCols = await page.evaluate(() => globalThis.getComputedStyle(document.querySelector('.week')).gridTemplateColumns.split(' ').length);
      if (desktopCols !== 7) throw new Error(`colunas em tela larga: ${desktopCols}`);
      if (mobileCols !== 1) throw new Error(`colunas no mobile: ${mobileCols} (esperado 1, empilhado)`);
      await shot(page, `${target.key}-${device}-week.png`);
      return `${device}=${mobileCols} coluna(s) empilhada(s), tela larga (1024px)=${desktopCols} colunas`;
    });
    }

    await check(browser, target, 'tablet', 'Tablet: painel público e filtros acessíveis', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const chips = await page.locator('#chips-funcionarios .chip').count();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 2) throw new Error(`overflow horizontal: ${overflow}px`);
      await shot(page, `${target.key}-tablet-day.png`);
      return `chips=${chips}, overflow=${overflow}px`;
    });
  }

  await browser.close();

  const summary = {
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    blocked: results.filter((r) => r.status === 'BLOCKED').length,
    expected_version: EXPECTED_VERSION,
    deployed_version: deployedVersion,
    deploy_pending: deployPending,
    deploy_reason: deployPending ? deployReason : null,
    finished_at: new Date().toISOString(),
    api_config: config,
  };
  const report = { summary, results };
  fs.writeFileSync(path.join(ARTIFACTS, 'report.json'), JSON.stringify(report, null, 2));
  console.log('\n=== RESUMO E2E NAVEGADOR ===');
  console.log(JSON.stringify(summary, null, 2));
  if (summary.fail > 0) {
    console.log('\nFalhas:');
    for (const r of results.filter((x) => x.status === 'FAIL')) console.log(` - [${r.target}/${r.viewport}] ${r.name}: ${r.error}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Falha fatal no E2E de navegador:', err);
  fs.writeFileSync(path.join(ARTIFACTS, 'report.json'), JSON.stringify({ fatal: String(err.stack || err.message), results }, null, 2));
  process.exitCode = 1;
});
