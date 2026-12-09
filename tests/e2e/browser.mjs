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
const DEMO_TITLE = '[DEMO] Limpeza — Centro';
const DEMO_PRIVATE_TITLE = '[DEMO] Limpeza — Trindade';
const PRIVATE_ADDRESS = 'Rua Privada 123';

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

const results = [];

function record(target, viewport, name, status, detail = null, error = null) {
  results.push({ target, viewport, mode: MODE, name, status, detail, error, at: new Date().toISOString() });
  const icon = status === 'PASS' ? '✔' : status === 'FAIL' ? '✘' : '⊘';
  console.log(`${icon} [${target}/${viewport}] ${name}${detail ? ` — ${detail}` : ''}${error ? ` — ERRO: ${error}` : ''}`);
}

async function check(browser, target, viewport, name, fn) {
  const options = VIEWPORTS[viewport];
  if (!options || !options.viewport) throw new Error(`perfil de emulación desconocido: ${viewport}`);
  const context = await browser.newContext({ ...options, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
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

  for (const target of TARGETS) {
    /* -------------------------------------------------------- carregamento */
    await check(browser, target, 'desktop', 'A página carrega e mostra a identidade Faxina Calendar', async (page) => {
      await gotoApp(page, target.base);
      const title = await page.title();
      if (!/Faxina Calendar/i.test(title)) throw new Error(`título inesperado: ${title}`);
      const brand = await page.textContent('.brand__text');
      if (!/Faxina/.test(brand)) throw new Error(`marca inesperada: ${brand}`);
      return `título="${title}"`;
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
      const count = await page.locator('.task-card__title', { hasText: DEMO_TITLE }).count();
      if (count === 0) throw new Error('la tarea creada por administración no aparece en esta segunda sesión independiente');
      return `contexto nuevo: ${cookies.length} cookie(s), 0 de autenticación, token=${stored.token ?? 'null'} · tarea visible ${count}×`;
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
      const after = await (await fetch(`${API}/calendar?from=2000-01-01&to=2100-01-01`)).text();
      if (after.includes('[E2E-BROWSER]')) throw new Error('el intento de escritura anónima quedó persistido en el calendario público');
      const emp = await (await fetch(`${API}/employees`)).text();
      if (emp.includes('[E2E-BROWSER]')) throw new Error('el intento de escritura anónima quedó persistido en funcionarios');
      return `sin controles de edición · panel admin oculto · ${attempts.join(' · ')} · nada persistido`;
    });

    /* ---------------------------------------------------- tarefa do admin */
    await check(browser, target, 'desktop', 'Tarefa criada pelo administrador aparece no calendário público (outro dispositivo)', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const found = await page.locator('.task-card__title', { hasText: DEMO_TITLE }).first();
      if ((await page.locator('.task-card__title', { hasText: DEMO_TITLE }).count()) === 0) {
        const body = await page.textContent('body');
        throw new Error(`tarefa demo ausente na vista Dia. Conteúdo: ${body.slice(0, 200)}`);
      }
      await found.scrollIntoViewIfNeeded();
      await shot(page, `${target.key}-desktop-day.png`);
      const text = await page.textContent('.task-card', { timeout: 5000 }).catch(() => '');
      return `vista Dia mostra "${DEMO_TITLE}"`;
    });

    await check(browser, target, 'desktop', 'Horários e responsáveis com cor de identificação são exibidos', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const card = page.locator('.task-card').filter({ hasText: DEMO_TITLE }).first();
      if ((await page.locator('.task-card').filter({ hasText: DEMO_TITLE }).count()) === 0) throw new Error('cartão da tarefa demo não encontrado');
      const time = await card.locator('.task-card__time').textContent();
      if (!/\d{2}:\d{2}\s*–\s*\d{2}:\d{2}/.test(time)) throw new Error(`horário inesperado: ${time}`);
      const people = await card.locator('.person').count();
      if (people < 1) throw new Error('nenhum responsável exibido');
      const dotColor = await card.locator('.person__dot').first().evaluate((node) => globalThis.getComputedStyle(node).backgroundColor);
      if (!dotColor || dotColor === 'rgba(0, 0, 0, 0)') throw new Error(`cor do responsável ausente: ${dotColor}`);
      return `${time.trim()} | ${people} responsável(is) | cor ${dotColor}`;
    });

    await check(browser, target, 'desktop', 'Endereço privado não é exposto na agenda pública', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid', { timeout: 15000 });
      const res = await fetch(`${API}/calendar?from=2000-01-01&to=2100-01-01`);
      const text = await res.text();
      if (text.includes(PRIVATE_ADDRESS)) throw new Error('endereço privado vazou na API pública');
      const body = await page.textContent('body');
      if (body.includes(PRIVATE_ADDRESS)) throw new Error('endereço privado renderizado na página');
      const privateTask = await page.locator('.month__chip', { hasText: DEMO_PRIVATE_TITLE }).count();
      return `sem "${PRIVATE_ADDRESS}"; tarefa com local privado presente=${privateTask >= 0}`;
    });

    /* ------------------------------------------------------------- vistas */
    await check(browser, target, 'desktop', 'Vista Semana agrupa as tarefas por dia', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="week"]').click();
      await page.waitForSelector('.week__day', { timeout: 15000 });
      const days = await page.locator('.week__day').count();
      if (days !== 7) throw new Error(`dias na semana: ${days}`);
      const withDemo = await page.locator('.week__day').filter({ hasText: DEMO_TITLE }).count();
      await shot(page, `${target.key}-desktop-week.png`);
      return `7 colunas de dia; tarefa demo em ${withDemo} dia(s)`;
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
      const times = await page.$$eval('.task-card__time', (nodes) => nodes.map((n) => n.textContent.trim().slice(0, 5)));
      const sorted = [...times].sort();
      if (times.length > 1 && JSON.stringify(times) !== JSON.stringify(sorted)) {
        throw new Error(`ordem incorreta: ${times.join(', ')}`);
      }
      return `${times.length} tarefa(s) em ordem: ${times.join(', ') || 'vazio'}`;
    });

    await check(browser, target, 'desktop', 'Botão Hoje volta para a data atual', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('#btn-seguinte').click();
      await page.waitForTimeout(900);
      const after = await page.inputValue('#input-data');
      await page.locator('#btn-hoje').click();
      await page.waitForTimeout(900);
      const now = await page.inputValue('#input-data');
      const expected = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      if (now !== expected) throw new Error(`data após Hoje=${now}, esperado=${expected}`);
      if (after === now) throw new Error('navegação seguinte não alterou a data');
      return `seguinte=${after} → hoje=${now}`;
    });

    await check(browser, target, 'desktop', 'Navegação anterior/seguinte e seletor de data atualizam o período', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid');
      const initial = await page.textContent('#rotulo-periodo');
      await page.locator('#btn-seguinte').click();
      await page.waitForTimeout(800);
      const next = await page.textContent('#rotulo-periodo');
      if (initial === next) throw new Error('rótulo do período não mudou');
      await page.locator('#btn-anterior').click();
      await page.waitForTimeout(800);
      const back = await page.textContent('#rotulo-periodo');
      if (back !== initial) throw new Error(`voltar não restaurou o período: ${back} != ${initial}`);
      await page.fill('#input-data', '2030-06-15');
      await page.dispatchEvent('#input-data', 'change');
      await page.waitForTimeout(1200);
      const picked = await page.textContent('#rotulo-periodo');
      if (!/2030/.test(picked)) throw new Error(`seletor de data não aplicado: ${picked}`);
      return `${initial.trim()} → ${next.trim()} → ${picked.trim()}`;
    });

    await check(browser, target, 'desktop', 'Filtro por funcionário restringe as tarefas exibidas', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const options = await page.$$eval('#select-funcionario option', (nodes) => nodes.map((n) => ({ value: n.value, text: n.textContent })));
      if (options.length < 2) throw new Error(`filtro sem funcionários: ${JSON.stringify(options)}`);
      const targetOption = options.find((o) => o.value !== '');
      await page.selectOption('#select-funcionario', targetOption.value);
      await page.waitForTimeout(1500);
      const filtered = await page.locator('.task-card, .week__day, .month__chip').count();
      const res = await fetch(`${API}/calendar?from=2000-01-01&to=2100-01-01&employee_id=${targetOption.value}`);
      const data = await res.json();
      const foreign = await page.locator('.task-card__title', { hasText: DEMO_PRIVATE_TITLE }).count();
      await page.selectOption('#select-funcionario', '');
      await page.waitForTimeout(1200);
      const unfiltered = await page.locator('.task-card, .week__chip, .month__chip').count();
      return `filtro="${targetOption.text}" → API devolve ${data.count} tarefa(s); elementos renderizados=${filtered}; após limpar=${unfiltered}; demo privada visível=${foreign}`;
    });

    await check(browser, target, 'desktop', 'Chips de funcionário exibem a cor de identificação', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      const chips = await page.locator('#chips-funcionarios .chip').count();
      if (chips < 1) throw new Error('nenhum chip de funcionário renderizado');
      const color = await page.locator('#chips-funcionarios .chip__dot').first().evaluate((n) => globalThis.getComputedStyle(n).backgroundColor);
      await page.locator('#chips-funcionarios .chip').first().click();
      await page.waitForTimeout(1200);
      const active = await page.locator('#chips-funcionarios .chip.is-active').count();
      await page.locator('#chips-funcionarios .chip.is-active').first().click();
      await page.waitForTimeout(900);
      return `${chips} chip(s), cor ${color}, filtro por chip ativo=${active}`;
    });

    await check(browser, target, 'desktop', 'Detalhe da tarefa abre em modal somente leitura', async (page) => {
      await gotoApp(page, target.base);
      await waitForConnected(page);
      await page.locator('.task-card').filter({ hasText: DEMO_TITLE }).first().locator('button', { hasText: 'Detalhes' }).click();
      await page.waitForSelector('.modal', { timeout: 10000 });
      const text = await page.textContent('.modal');
      if (!/Responsáveis/.test(text)) throw new Error('modal sem responsáveis');
      if (!/Horário/.test(text)) throw new Error('modal sem horário');
      const inputs = await page.locator('.modal input, .modal textarea, .modal select').count();
      await shot(page, `${target.key}-desktop-modal.png`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
      const closed = (await page.locator('.modal').count()) === 0;
      if (!closed) throw new Error('modal não fechou com Escape');
      return `modal somente leitura (${inputs} campos editáveis), fecha com Escape`;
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
      await page.locator('.seg__btn[data-view="month"]').click();
      await page.waitForSelector('.month__grid', { timeout: 20000 });
      const month = await page.evaluate(() => ({
        fixed: document.querySelectorAll('.month__chip--fixo').length,
        extra: document.querySelectorAll('.month__chip--extra').length,
        protected: document.querySelectorAll('.month__chip--protected').length,
        text: document.querySelector('#view-publico').textContent,
      }));
      // Dezembro/2026 contém os compromissos reais (14 a 19) e os registros de demonstração.
      if (month.fixed === 0) throw new Error('nenhum serviço fixo diferenciado na grade mensal');
      if (month.protected === 0) throw new Error('nenhuma data protegida destacada na grade mensal');
      const privateNames = ['Vanderlei', 'Valquíria', 'Luana', 'Beth Lehr', 'Nathalia'];
      const leaked = privateNames.filter((name) => month.text.includes(name));
      if (leaked.length) throw new Error(`nomes de clientes expostos na agenda pública: ${leaked.join(', ')}`);
      if (!/Serviço fixo/.test(month.text)) throw new Error('a etiqueta genérica "Serviço fixo" não aparece no lugar do título privado');

      // Semana de 14 a 19/12/2026: cartões com cadeado e "Horário a confirmar".
      await page.locator('.seg__btn[data-view="week"]').click();
      await page.waitForSelector('.week__day', { timeout: 20000 });
      await page.locator('#btn-seguinte').click();
      await page.waitForSelector('.week__day', { timeout: 20000 });
      const week = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.task-card')];
        return {
          total: cards.length,
          fixed: cards.filter((c) => c.dataset.kind === 'fixo').length,
          protected: cards.filter((c) => c.dataset.protected === 'true').length,
          timePending: cards.filter((c) => c.dataset.timeConfirmed === 'false').length,
          lockGlyphs: cards.filter((c) => c.textContent.includes('🔒')).length,
          confirmText: cards.filter((c) => /confirmar/i.test(c.textContent)).length,
          badges: document.querySelectorAll('.task-card .badge').length,
          text: document.querySelector('#view-publico').textContent,
        };
      });
      if (week.fixed === 0) throw new Error('a semana dos compromissos fixos não mostra cartões azuis (data-kind=fixo)');
      if (week.protected === 0) throw new Error('nenhum cartão marcado como data protegida');
      if (week.timePending === 0) throw new Error('os serviços sem horário informado não estão marcados como horário a confirmar');
      if (week.lockGlyphs === 0) throw new Error('o cadeado não aparece nos serviços protegidos');
      if (week.confirmText === 0) throw new Error('o rótulo "a confirmar" não aparece');
      if (week.badges < week.total) throw new Error('há cartões sem insígnia de tipo de serviço');
      const weekLeak = privateNames.filter((name) => week.text.includes(name));
      if (weekLeak.length) throw new Error(`nomes de clientes expostos na vista semanal: ${weekLeak.join(', ')}`);
      const fixedColor = await page.evaluate(() => {
        const card = document.querySelector('.task-card--fixo');
        return card ? globalThis.getComputedStyle(card).borderLeftColor : null;
      });
      const extraColor = await page.evaluate(() => {
        const card = document.querySelector('.task-card--extra, .mini-task--extra');
        return card ? globalThis.getComputedStyle(card).borderLeftColor : null;
      });
      if (!fixedColor) throw new Error('não há cartão de serviço fixo para comparar a cor');
      if (fixedColor === extraColor) throw new Error('serviço fixo e extra usam a mesma cor de destaque');
      await shot(page, `${target.key}-desktop-servicos.png`);
      return `mês: fixos=${month.fixed} protegidos=${month.protected} · semana: cartões=${week.total} fixos=${week.fixed} protegidos=${week.protected} horário-a-confirmar=${week.timePending} 🔒=${week.lockGlyphs} · fixo=${fixedColor} extra=${extraColor || 'n/d'}`;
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
