// Verificación de la superficie pública retirada antes del release.
//
// No necesita base de datos ni secretos: sólo hace peticiones HTTPS a la API pública.
// Por eso puede correr en CI en cada push (job `surface` de e2e-api.yml) y sirve de
// evidencia de que los endpoints temporales de diagnóstico/mantenimiento ya no existen.
//
// Uso:
//   node tests/e2e/retired-surface.mjs [--base https://faxinacalendar-backend.vercel.app]

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const baseFlag = args.indexOf('--base');
const BASE = (baseFlag >= 0 && args[baseFlag + 1] ? args[baseFlag + 1] : 'https://faxinacalendar-backend.vercel.app').replace(/\/$/, '');

// Rutas temporales que existieron durante la recuperación del proyecto y que se
// retiraron antes de publicar. Ninguna clave las abre ya, porque no existen.
const RETIRED = [
  '/srv/maintenance/status',
  '/srv/maintenance/migrate',
  '/srv/maintenance/audit-db',
  '/srv/maintenance/diagnose',
  '/srv/maintenance/selftest',
  '/srv/maintenance/selftest-suites',
  '/srv/maintenance/seed-demo',
  '/srv/maintenance/seed-real-data',
  '/srv/maintenance/cleanup-test-data',
  '/srv/maintenance/reset-bootstrap',
  '/srv/maintenance/e2e-token',
  '/srv/maintenance/purge-sessions',
  '/debug/boot',
];

// Datos reales del negocio que la agenda pública debe seguir sirviendo.
const REAL_WEEK = { from: '2026-12-14', to: '2026-12-19' };
const REAL_SERVICES = 6;
const REAL_EMPLOYEES = ['Mirna', 'Melisa', 'Naty', 'Tony'];
const EXPECTED_ADMIN_USER = process.env.ADMIN_USER || 'adminfaxina';

const results = [];
let failures = 0;
let skipped = 0;

/**
 * Control que no puede evaluarse en este entorno. Se registra con su motivo y NO cuenta
 * como fallo ni como éxito: nada se da por verificado sin ejecutarlo de verdad.
 */
function skip(name, reason) {
  skipped += 1;
  results.push({ name, status: 'SKIP', reason });
  console.log(`⊘ ${name} — OMITIDO: ${reason}`);
}

async function probe(target, init) {
  const started = Date.now();
  try {
    const res = await fetch(target, init);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json, ms: Date.now() - started };
  } catch (err) {
    return { status: 0, headers: {}, text: '', json: null, error: err.message, ms: Date.now() - started };
  }
}

async function check(name, fn) {
  try {
    const note = await fn();
    results.push({ name, status: 'PASS', note: note ?? null });
    console.log(`✔ ${name}${note ? ` — ${note}` : ''}`);
  } catch (err) {
    failures += 1;
    results.push({ name, status: 'FAIL', error: err.message });
    console.log(`✘ ${name} — ERRO: ${err.message}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message}: esperado=${JSON.stringify(expected)} obtenido=${JSON.stringify(actual)}`);
}

const startedAt = Date.now();

/*
 * PUERTA DE VERSIÓN DEL DESPLIEGUE
 * --------------------------------
 * Este arnés corre contra PRODUCCIÓN. Cuando el commit bajo prueba todavía no se
 * desplegó (un pull_request, o el hueco entre el merge y el deploy), la superficie que
 * sirve producción es la versión anterior: los controles que dependen de la nueva
 * identidad no se pueden evaluar y se registran OMITIDOS con su motivo. Ni rojo falso
 * (culpar al código de un deploy pendiente) ni verde falso (dar por verificada una
 * superficie que no está servida). Los controles independientes de la versión —rutas
 * retiradas, cabeceras, índice de endpoints, agenda real, TLS— siguen corriendo de verdad.
 */
const EXPECTED_VERSION = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
const deployedHealth = await probe(`${BASE}/api/health`);
const DEPLOYED_VERSION = deployedHealth.json?.version || null;
const DEPLOY_PENDING = Boolean(DEPLOYED_VERSION && DEPLOYED_VERSION !== EXPECTED_VERSION);
if (DEPLOY_PENDING) {
  console.log(`::warning title=superfície: deploy pendiente::produção serve v${DEPLOYED_VERSION} e este commit é v${EXPECTED_VERSION}; os controlos da superfície nova ficam OMITIDOS até ao deploy`);
  console.log(`# producción en v${DEPLOYED_VERSION}, commit bajo prueba en v${EXPECTED_VERSION}: controles de la superficie nueva omitidos con su motivo`);
} else {
  console.log(`# producción y commit bajo prueba en v${EXPECTED_VERSION || '?'}: todos los controles se evalúan`);
}

await check('Rotas temporais de manutenção retiradas (404, também com chave)', async () => {
  const detail = [];
  for (const route of RETIRED) {
    // Con y sin clave de mantenimiento: la ruta no existe, así que la clave es irrelevante.
    const plain = await probe(`${BASE}${route}`);
    const keyed = await probe(`${BASE}${route}?key=chave-qualquer`, { headers: { 'x-maintenance-key': 'chave-qualquer' } });
    assertEqual(plain.status, 404, `${route} sem chave`);
    assertEqual(keyed.status, 404, `${route} com chave`);
    detail.push(`${route}→404`);
  }
  return `${RETIRED.length} rotas → 404 com e sem chave`;
});

await check('Nenhuma rota temporal devolve informação interna (500/stack/variáveis)', async () => {
  const leaks = [];
  for (const route of RETIRED) {
    const res = await probe(`${BASE}${route}`);
    const body = res.text || '';
    if (/DATABASE_URL|SESSION_PEPPER|MAINTENANCE_SECRET|ADMIN_BOOTSTRAP_TOKEN/.test(body)) leaks.push(`${route}: nomes de variáveis`);
    if (/at .*\.js:\d+:\d+/.test(body)) leaks.push(`${route}: stack`);
    if (res.status >= 500) leaks.push(`${route}: HTTP ${res.status}`);
  }
  assert(leaks.length === 0, `fuga de informação interna: ${leaks.join('; ')}`);
  return 'nenhum 5xx, nenhum stack, nenhum nome de variável de ambiente';
});

await check('Índice de endpoints só anuncia /api/* (nenhuma rota temporal anunciada)', async () => {
  // O índice JSON vive em GET /api/; a raíz `/` serve a aplicação estática.
  const res = await probe(`${BASE}/api/`);
  assertEqual(res.status, 200, 'GET /api/');
  const endpoints = res.json?.endpoints || [];
  assert(endpoints.length > 0, 'o índice não anuncia nenhum endpoint');
  const body = JSON.stringify(res.json ?? res.text);
  for (const forbidden of ['maintenance', '/srv', 'selftest', 'diagnose', 'seed', 'reset-bootstrap', 'e2e-token']) {
    assert(!body.includes(forbidden), `o índice ainda anuncia "${forbidden}"`);
  }
  assert(body.includes('GET /api/calendar'), 'o índice deixou de anunciar a agenda pública');
  const outside = endpoints.filter((endpoint) => !endpoint.includes('/api/'));
  assert(outside.length === 0, `endpoints fora de /api/*: ${outside.join(', ')}`);
  return `índice /api/: ${endpoints.length} endpoints, todos dentro de /api/* e nenhum temporal`;
});

const ROOT_NAME = 'A raíz serve a aplicação pública: identidade V1.1 "Agenda de Faxinas" + a agenda em si';
if (DEPLOY_PENDING) {
  skip(ROOT_NAME, `produção serve v${DEPLOYED_VERSION} (este commit é v${EXPECTED_VERSION}): a identidade V1.1 verifica-se depois do deploy, no push a main`);
} else {
  await check(ROOT_NAME, async () => {
    const root = await probe(`${BASE}/`);
    assertEqual(root.status, 200, 'GET /');
    /*
     * A raíz tem de servir a aplicação pública, não o painel de manutenção.
     * Identidade V1.1: "Agenda de Faxinas" (site/index.html) + a agenda em si.
     * Antes verificava /Faxina Calendar/i, o nome do painel V0 — deixado de fora
     * da superfície pública em V1.1.
     */
    assert(/Agenda de Faxinas/i.test(root.text), 'a raíz não serve a aplicação pública (identidade V1.1 ausente)');
    assert(root.text.includes('id="calendario"'), 'a raíz não serve a agenda pública');
    assert(!root.text.includes('maintenance'), 'a aplicação pública menciona manutenção');
    assert(!root.text.includes('/srv/'), 'a aplicação pública menciona o prefixo /srv');
    return `raíz: aplicação pública "${EXPECTED_VERSION}" sem referências a manutenção nem a /srv`;
  });
}

await check('Saúde da API: 200, base configurada e nenhum ambiente em falta', async () => {
  const res = await probe(`${BASE}/api/health`);
  assertEqual(res.status, 200, 'GET /api/health');
  assert(res.json?.ok === true, 'health.ok !== true');
  assert(res.json?.database_configured === true, 'database_configured !== true');
  assert(Array.isArray(res.json?.missing_env) && res.json.missing_env.length === 0,
    `missing_env deveria estar vazio: ${JSON.stringify(res.json?.missing_env)}`);
  return `ok=true · database_configured=true · missing_env=[] (MAINTENANCE_SECRET já não é exigido)`;
});

await check('Agenda pública operativa com os dados reais do proprietário', async () => {
  const res = await probe(`${BASE}/api/calendar?from=${REAL_WEEK.from}&to=${REAL_WEEK.to}`);
  assertEqual(res.status, 200, 'GET /api/calendar');
  const tasks = res.json?.tasks || [];
  assertEqual(res.json?.count, tasks.length, 'count coerente com a lista devolvida');
  /*
   * REAL_SERVICES é a linha de base do release V1.1, não um total congelado: o dono
   * gere os dados reais e pode acrescentar serviços (no release eram 6; depois
   * acrescentou um sétimo). Congelar o total faria este controlo falhar por
   * atividade legítima do negócio. Os invariantes que ficam são os que uma
   * regressão poderia romper: coerência, proteção, horários só quando confirmados
   * e saneamento dos campos privados.
   */
  assert(tasks.length >= REAL_SERVICES, `serviços na semana real: ${tasks.length} < linha de base ${REAL_SERVICES}`);
  const protectedCount = tasks.filter((t) => t.protected_date).length;
  assert(protectedCount >= REAL_SERVICES, `serviços protegidos: ${protectedCount} < linha de base ${REAL_SERVICES}`);
  const halfTime = tasks.filter((t) => Boolean(t.start_time) !== Boolean(t.end_time)).length;
  assertEqual(halfTime, 0, 'serviços com só um dos horários');
  const inconsistent = tasks.filter((t) => Boolean(t.time_confirmed) !== Boolean(t.start_time && t.end_time)).length;
  assertEqual(inconsistent, 0, 'time_confirmed incoerente com os horários publicados');
  for (const field of ['address', 'notes', 'local', 'observations', 'description']) {
    assert(!tasks.some((t) => field in t), `campo privado "${field}" exposto na agenda pública`);
  }
  const labels = new Set(tasks.map((t) => t.title));
  assert(labels.has('Serviço fixo'), 'a etiqueta pública "Serviço fixo" não aparece');
  const employees = await probe(`${BASE}/api/employees`);
  assertEqual(employees.status, 200, 'GET /api/employees');
  const names = (employees.json?.employees || []).filter((e) => e.active).map((e) => e.name).sort();
  for (const expected of REAL_EMPLOYEES) {
    assert(names.includes(expected), `funcionário real ausente da equipa ativa: ${expected}`);
  }
  return `${tasks.length} serviços reais (${protectedCount} protegidos, horários só quando confirmados, sem campos privados) · ativos: ${names.join(', ')}`;
});

await check('Disponibilidade pública: jornada não informada nunca aparece como livre', async () => {
  const res = await probe(`${BASE}/api/availability?from=${REAL_WEEK.from}&to=2026-12-16`);
  assertEqual(res.status, 200, 'GET /api/availability');
  assertEqual(res.json?.mode, 'publico', 'modo da grelha pública');
  const entries = res.json?.employees || [];
  assertEqual(entries.length, REAL_EMPLOYEES.length, 'funcionários na grelha');
  const unknownHours = entries.filter((e) => e.hours_known === false).length;
  assertEqual(unknownHours, entries.length, 'funcionários sem jornada informada');
  const free = entries.flatMap((e) => (e.days || []).flatMap((d) => d.free || []));
  assertEqual(free.length, 0, 'janelas livres inventadas para jornada desconhecida');
  const statuses = new Set(entries.flatMap((e) => (e.days || []).map((d) => d.status)));
  assert(statuses.has('desconhecida'), 'nenhum dia marcado como "desconhecida"');
  assert(!statuses.has('livre'), 'algum dia aparece como "livre" sem jornada informada');
  assertEqual(res.json?.summary?.livre, 0, 'sumário com dias livres');
  return `${entries.length} funcionários · horas conhecidas=false · 0 janelas livres · status=${[...statuses].join(',')} · summary.livre=0`;
});

await check('Escrita anónima rejeitada e sessão inexistente', async () => {
  const writes = [
    ['POST', '/api/admin/tasks', { title: '[E2E-SURFACE] Não deve existir' }],
    ['POST', '/api/admin/employees', { name: '[E2E-SURFACE] Não deve existir' }],
    ['PATCH', '/api/admin/tasks/1', { title: '[E2E-SURFACE] Alterado' }],
    ['DELETE', '/api/admin/tasks/1', null],
    ['GET', '/api/admin/audit', null],
  ];
  const detail = [];
  for (const [method, route, body] of writes) {
    const res = await probe(`${BASE}${route}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    assert([401, 404, 405].includes(res.status), `${method} ${route} → ${res.status} (esperado 401/404/405)`);
    detail.push(`${method} ${route.replace('/api', '')}→${res.status}`);
  }
  const calendar = await probe(`${BASE}/api/calendar?${new URLSearchParams({ from: '2026-12-01', to: '2026-12-31' })}`);
  assert(!(calendar.text || '').includes('[E2E-SURFACE]'), 'a tentativa de escrita ficou persistida');
  return `${detail.join(' · ')} · nada persistido`;
});

const TLS_NAME = 'TLS obrigatório: certificado válido e HTTP simples redirigido para HTTPS';
if (!BASE.startsWith('https://')) {
  skip(TLS_NAME, `BASE=${BASE} é local (http) e não tem certificado TLS; este controlo corre no job 'surface' contra produção`);
} else await check(TLS_NAME, async () => {
  // O pedido HTTPS completa-se sem desactivar a validação do certificado
  // (Node usa o CA store do sistema): se a cadeia fosse inválida, falharia aqui.
  const secure = await probe(`${BASE}/api/health`);
  assertEqual(secure.status, 200, 'GET /api/health por HTTPS com certificado válido');

  const httpUrl = BASE.replace(/^https:/, 'http:');
  assert(httpUrl.startsWith('http://') && httpUrl !== BASE, 'BASE tem de ser https:// para verificar a redireção');
  const followed = await fetch(`${httpUrl}/api/health`, { redirect: 'follow' }).catch((err) => {
    throw new Error(`o pedido por HTTP simples falhou (${err.message}); não foi possível confirmar o redireccionamento`);
  });
  assert(followed.url.startsWith('https://'), `o pedido por HTTP simples terminou em ${followed.url}, não em https://`);
  const manual = await fetch(`${httpUrl}/api/health`, { redirect: 'manual' }).catch(() => null);
  const hop = manual ? `${manual.status} → ${manual.headers.get('location') || '(sem Location)'}` : 'sem salto visível';
  return `HTTPS com certificado válido (200) · HTTP simples acaba em ${followed.url} · redireção ${hop}`;
});

await check('Cabeceras de segurança na API (HSTS, CSP restritiva, sem enquadramento)', async () => {
  const res = await probe(`${BASE}/api/health`);
  assertEqual(res.status, 200, 'GET /api/health');
  const headers = res.headers;
  const hsts = headers['strict-transport-security'] || '';
  assert(/max-age=(\d{7,})/.test(hsts), `HSTS ausente ou curto: "${hsts}"`);
  assert(Number(/max-age=(\d+)/.exec(hsts)[1]) >= 31536000, `HSTS com max-age inferior a um ano: ${hsts}`);
  assertEqual(headers['x-content-type-options'], 'nosniff', 'X-Content-Type-Options');
  assertEqual(headers['referrer-policy'], 'no-referrer', 'Referrer-Policy');
  assertEqual(headers['cache-control'], 'no-store', 'Cache-Control da API');
  assertEqual(headers['x-frame-options'], 'DENY', 'X-Frame-Options');
  assert(/geolocation=\(\)/.test(headers['permissions-policy'] || ''), `Permissions-Policy: ${headers['permissions-policy']}`);
  const csp = headers['content-security-policy'] || '';
  assert(csp.includes("default-src 'none'"), `a CSP da API deveria ser restritiva: "${csp}"`);
  assert(csp.includes("frame-ancestors 'none'"), 'a CSP da API não impede o enquadramento');
  return `HSTS ${hsts} · CSP "${csp}" · nosniff · no-referrer · no-store · DENY · permissions restritas`;
});

await check('Cabeceras de segurança no sitio estático (CSP sem scripts inline)', async () => {
  const res = await probe(`${BASE}/`);
  assertEqual(res.status, 200, 'GET /');
  const csp = res.headers['content-security-policy'] || '';
  assert(csp.includes("script-src 'self'"), `a CSP do sitio deveria limitar os scripts: "${csp}"`);
  assert(!csp.includes("script-src 'unsafe-inline'") && !/'unsafe-inline'[^;]*script/.test(csp), 'a CSP do sitio permite scripts inline');
  assert(!csp.includes('unsafe-eval'), 'a CSP do sitio permite eval (script-src/BlobBuilder): vector clássico de XSS');
  assert(csp.includes("object-src 'none'"), 'a CSP do sitio não exclui objetos/plugin');
  assert(csp.includes("frame-ancestors 'none'"), 'a CSP do sitio não impede o enquadramento');
  assert(csp.includes('connect-src'), 'a CSP do sitio não limita as ligações à API');
  assertEqual(res.headers['x-content-type-options'], 'nosniff', 'X-Content-Type-Options do sitio');
  assertEqual(res.headers['x-frame-options'], 'DENY', 'X-Frame-Options do sitio');
  assert(/max-age=\d{7,}/.test(res.headers['strict-transport-security'] || ''), 'HSTS do sitio');
  assert(!res.headers['set-cookie'], 'o sitio público não deveria emitir cookies');
  return `CSP do sitio: ${csp.slice(0, 120)}… · sem cookies · HSTS · DENY`;
});

await check('Sessão: nada autenticado sem credenciais e nenhuma cookie pública', async () => {
  const session = await probe(`${BASE}/api/auth/session`);
  assertEqual(session.status, 401, 'GET /api/auth/session sem token');
  assert(!session.headers['set-cookie'], 'a API emitiu uma cookie sem autenticação');
  assert(!/"?token"?\s*:/.test(session.text), 'a resposta sem sessão não deveria conter um token');

  // O estado da conta é público por desenho, mas nunca pode revelar o token de ativação.
  const status = await probe(`${BASE}/api/admin/status`);
  assertEqual(status.status, 200, 'GET /api/admin/status');
  // El usuario administrativo lo declara el entorno (ADMIN_USER): en producción es
  // `adminfaxina`; en la base efímera de pruebas es el operador temporal que sembró
  // tests/e2e/prepare-local.mjs. Lo que se verifica es la coherencia del estado público.
  assertEqual(status.json?.username, EXPECTED_ADMIN_USER, 'utilizador administrativo');
  assert(typeof status.json?.activated === 'boolean', 'activated deveria ser booleano');
  // Estado mutable: mientras la cuenta no esté activada el bootstrap tiene que estar
  // disponible y con caducidad; una vez activada, el bootstrap debe desaparecer. No se
  // exige un estado concreto, sólo coherencia entre ambos campos.
  if (status.json?.activated === false) {
    assert(status.json?.bootstrap_available === true, 'conta por ativar mas bootstrap indisponível');
    assert(typeof status.json?.bootstrap_expires_at === 'string', 'bootstrap sem caducidade publicada');
  } else {
    assert(status.json?.bootstrap_available === false, 'conta ativada mas bootstrap ainda disponível');
  }
  assert(!/password|hash|scrypt/i.test(JSON.stringify(status.json)), 'o estado público filtra campos de credencial');
  for (const route of ['/api/admin/status', '/api/config', '/api/calendar?from=2026-12-14&to=2026-12-19', '/api/employees', '/']) {
    const res = await probe(`${BASE}${route}`);
    assert(!/FXN-[A-Za-z0-9]/.test(res.text), `${route} filtra o token de ativação`);
    assert(!/SESSION_PEPPER|DATABASE_URL|MAINTENANCE_SECRET/.test(res.text), `${route} filtra nomes de segredos`);
  }
  return `sessão sem token → 401 sem cookie · ${EXPECTED_ADMIN_USER} activated=${status.json?.activated} bootstrap_available=${status.json?.bootstrap_available} (estado coerente) · nenhum token FXN- exposto`;
});

await check('Login inválido rejeitado sem revelar se a conta existe nem criar sessão', async () => {
  // Utilizador inexistente: não consome os intentos de bloqueio da conta real.
  const res = await probe(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'e2e-surface-inexistente', password: 'senha-incorreta-e2e' }),
  });
  assert([401, 403, 423, 429].includes(res.status), `login inválido devolveu ${res.status}`);
  assert(!res.headers['set-cookie'], 'um login inválido emitiu uma cookie de sessão');
  assert(!res.json?.token, 'um login inválido devolveu um token');
  const message = String(res.json?.error || '');
  assert(message.length > 0, 'a resposta não explica a rejeição');
  assert(!/e2e-surface-inexistente/.test(res.text), 'a resposta devolve o utilizador tentado');
  assert(!/scrypt|postgres|neon|admin_users/i.test(res.text), 'a resposta revela detalhes internos da autenticação');

  // Ativação com token inválido: rejeitada e sem filtrar o token real.
  const activation = await probe(`${BASE}/api/auth/bootstrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'FXN-token-invalido-surface', password: 'SenhaForte123456' }),
  });
  assert([403, 409, 422, 429].includes(activation.status), `bootstrap com token inválido devolveu ${activation.status}`);
  assert(!activation.headers['set-cookie'], 'um bootstrap inválido emitiu cookie');
  assert(!/FXN-(?!token-invalido-surface)[A-Za-z0-9]{8,}/.test(activation.text), 'a resposta filtra um token real');
  return `login inválido → ${res.status} "${message}" sem cookie nem token · bootstrap inválido → ${activation.status}`;
});

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
fs.mkdirSync(ARTIFACTS, { recursive: true });
const report = {
  summary: {
    suite: 'retired-surface',
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: failures,
    skipped,
    duration_ms: Date.now() - startedAt,
    base: BASE,
    finished_at: new Date().toISOString(),
  },
  results,
};
fs.writeFileSync(path.join(ARTIFACTS, 'surface-report.json'), JSON.stringify(report, null, 2));
console.log('\n=== SUPERFÍCIE PÚBLICA ===');
console.log(JSON.stringify(report.summary, null, 2));
if (failures > 0) process.exitCode = 1;
