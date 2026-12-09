// Executa as suítes E2E de servidor (casos reais contra Neon + API HTTPS)
// expostas pelo endpoint de manutenção. A chave vem do ambiente, nunca do
// repositório: FAXINA_MAINTENANCE_KEY.
//
// Uso: node tests/e2e/api-suites.mjs [--base https://.../srv] [--suites s1_public,s2_auth,...]

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const BASE = argValue('--base', 'https://faxinacalendar-backend.vercel.app/srv');
const SUITES = argValue('--suites', 's1_public,s2_auth_a,s2_auth_b,s3_crud_a,s3_crud_b,s3_crud_c,s3_crud_d,s4_security,s4_security_b,s6_clients,s6_availability,s6_protected,s5_cleanup').split(',').map((s) => s.trim()).filter(Boolean);
const KEY = process.env.FAXINA_MAINTENANCE_KEY || '';
const ARTIFACTS = path.resolve('tests/e2e/artifacts');
fs.mkdirSync(ARTIFACTS, { recursive: true });

if (!KEY) {
  const report = {
    status: 'BLOCKED',
    reason: 'FAXINA_MAINTENANCE_KEY ausente no ambiente. As suítes de servidor exigem a chave de manutenção; nada foi executado nem simulado.',
    suites_requested: SUITES,
    finished_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ARTIFACTS, 'api-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const all = [];
const summaries = [];

for (const suite of SUITES) {
  console.log(`\n▶ Executando ${suite} …`);
  const started = Date.now();
  let payload = null;

  // O servidor serializa as corridas com um advisory lock: se outra estiver em
  // curso, responde BLOCKED e nada é executado. Reintentamos em vez de falhar.
  for (let attempt = 1; attempt <= 4 && !payload; attempt += 1) {
    const url = `${BASE}/maintenance/selftest?key=${encodeURIComponent(KEY)}&suite=${encodeURIComponent(suite)}&fmt=html&v=${Date.now()}-${attempt}`;
    try {
      const res = await fetch(url);
      const text = await res.text();
      const match = text.match(/<pre>([\s\S]*)<\/pre>/);
      const jsonText = match
        ? match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
        : text;
      const parsed = JSON.parse(jsonText);
      if (parsed?.summary?.skipped === 'lock-ocupado') {
        console.log(` ⊘ ${suite}: outra corrida em curso (tentativa ${attempt}); aguardando 12s …`);
        await new Promise((r) => setTimeout(r, 12000));
        continue;
      }
      payload = parsed;
    } catch (err) {
      console.log(` ⚠ ${suite}: tentativa ${attempt} falhou (${err.message}); aguardando 8s …`);
      await new Promise((r) => setTimeout(r, 8000));
    }
  }

  if (!payload) {
    summaries.push({ suite, status: 'BLOCKED', error: 'Sem resposta do servidor após 4 tentativas.', duration_ms: Date.now() - started });
    console.log(`⊘ ${suite} BLOCKED: sem resposta após 4 tentativas`);
    continue;
  }

  const results = payload.results || [];
  all.push(...results);
  summaries.push({ ...(payload.summary || {}), suite });
  for (const item of results) {
    const icon = item.status === 'PASS' ? '✔' : item.status === 'BLOCKED' ? '⊘' : '✘';
    console.log(` ${icon} ${item.name}${item.note ? ` — ${item.note}` : ''}${item.error ? ` — ERRO: ${item.error}` : ''}`);
  }
}

const report = {
  summary: {
    total: all.length,
    pass: all.filter((r) => r.status === 'PASS').length,
    fail: all.filter((r) => r.status === 'FAIL').length,
    blocked: all.filter((r) => r.status === 'BLOCKED').length,
    suites: summaries,
    base: BASE,
    finished_at: new Date().toISOString(),
  },
  results: all,
};

fs.writeFileSync(path.join(ARTIFACTS, 'api-report.json'), JSON.stringify(report, null, 2));
console.log('\n=== RESUMO E2E API/SERVIDOR ===');
console.log(JSON.stringify(report.summary, null, 2));
if (report.summary.fail > 0) process.exitCode = 1;
