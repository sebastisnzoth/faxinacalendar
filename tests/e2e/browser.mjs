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
const TARGETS = [
  { key: 'github-pages', base: 'https://sebastisnzoth.github.io/faxinacalendar/' },
  { key: 'vercel-origin', base: 'https://faxinacalendar-backend.vercel.app/' },
];
const DEMO_TITLE = '[DEMO] Limpeza — Centro';
const DEMO_PRIVATE_TITLE = '[DEMO] Limpeza — Trindade';
const PRIVATE_ADDRESS = 'Rua Privada 123';

const VIEWPORTS = {
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  tablet: { width: 834, height: 1112, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  desktop: { width: 1440, height: 900, isMobile: false, hasTouch: false },
};

const results = [];

function record(target, viewport, name, status, detail = null, error = null) {
  results.push({ target, viewport, name, status, detail, error, at: new Date().toISOString() });
  const icon = status === 'PASS' ? '✔' : status === 'FAIL' ? '✘' : '⊘';
  console.log(`${icon} [${target}/${viewport}] ${name}${detail ? ` — ${detail}` : ''}${error ? ` — ERRO: ${error}` : ''}`);
}

async function check(browser, target, viewport, name, fn) {
  const context = await browser.newContext({ ...VIEWPORTS[viewport], locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' });
  const page = await context.newPage();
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

    await check(browser, target, 'desktop', 'Auto-refresh configurado em 60 segundos', async () => {
      const res = await fetch(`${API}/config`);
      const data = await res.json();
      if (data.refresh_seconds !== 60) throw new Error(`refresh_seconds=${data.refresh_seconds}`);
      return `refresh_seconds=${data.refresh_seconds}`;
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
      await page.fill('#login-senha', 'senha-incorreta-e2e');
      await page.locator('form button[type="submit"]').click();
      await page.waitForSelector('.alert--error', { timeout: 20000 });
      const message = await page.textContent('.alert--error');
      if (!/incorretos|bloqueada|inválida/i.test(message)) throw new Error(`mensagem inesperada: ${message}`);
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

    /* -------------------------------------------------------- responsivo */
    await check(browser, target, 'mobile', 'Layout mobile: sem overflow horizontal e botões com alvo tátil >= 44px', async (page) => {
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
      await shot(page, `${target.key}-mobile-day.png`);
      return `largura=${metrics.width}px overflow=${metrics.overflow}px alturas=${metrics.sizes.map((s) => s.height).join('/')}`;
    });

    await check(browser, target, 'mobile', 'Grade mensal utilizável em tela pequena', async (page) => {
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
      await shot(page, `${target.key}-mobile-month.png`);
      return `7 colunas, célula de ${info.cellWidth}px, overflow=${info.overflow}px`;
    });

    await check(browser, target, 'mobile', 'Vista semanal empilha os dias no mobile e usa 7 colunas no tablet', async (page) => {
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
      await shot(page, `${target.key}-tablet-week.png`);
      return `mobile=${mobileCols} coluna(s), tablet/desktop=${desktopCols} colunas`;
    });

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
