// Executa as suítes E2E de servidor EM PROCESSO: casos reais contra a API HTTPS
// pública e contra o Neon. Substitui o antigo endpoint /srv/maintenance/selftest,
// retirado de produção antes do release (a superfície exposta é só /api/*).
//
// Requer DATABASE_URL no ambiente —no GitHub Actions, o segredo FAXINA_DATABASE_URL.
// Sem ela o runner reporta BLOCKED: nada se executa, nada se simula, nada se inventa.
//
// Uso:
//   node tests/e2e/api-suites.mjs [--base https://...] [--suites s1_public,s2_auth_a,…]

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
function argValue(flag, fallback) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const ALL_SUITES = [
  's1_public', 's2_auth_a', 's2_auth_b', 's3_crud_a', 's3_crud_b', 's3_crud_c',
  's3_crud_d', 's4_security', 's4_security_b', 's6_clients', 's6_availability',
  's6_protected', 's7_v11', 's8_bertha', 's5_cleanup',
];
const BASE = argValue('--base', 'https://faxinacalendar-backend.vercel.app');
const SUITES = argValue('--suites', ALL_SUITES.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// s5_cleanup faz a varredura global: sempre por último, aconteça o que acontecer.
SUITES.sort((a, b) => (a === 's5_cleanup' ? 1 : 0) - (b === 's5_cleanup' ? 1 : 0));

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
fs.mkdirSync(ARTIFACTS, { recursive: true });

const DATABASE_URL = process.env.DATABASE_URL || process.env.FAXINA_DATABASE_URL || '';

if (!DATABASE_URL) {
  const report = {
    status: 'BLOCKED',
    reason:
      'DATABASE_URL ausente no ambiente. As suítes de servidor lêem e escrevem no Neon '
      + 'para verificar persistência, RLS e auditoria; sem a cadeia de conexão nada foi '
      + 'executado nem simulado. Defina o segredo FAXINA_DATABASE_URL no repositório.',
    suites_requested: SUITES,
    base: BASE,
    finished_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ARTIFACTS, 'api-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

// lib/config lê o ambiente no require: asignar antes de carregar o módulo.
process.env.DATABASE_URL = DATABASE_URL;
const selftest = require('../../lib/selftest.js');

// Guardia contra el olvido: si lib/selftest.js añade una suite, este runner debe
// conocerla (s5_cleanup siempre al final, porque hace la limpieza global).
const missingSuites = Object.keys(selftest.SUITES).filter((name) => !ALL_SUITES.includes(name));
if (missingSuites.length) {
  console.log(`::warning title=suites desconocidas::${missingSuites.join(', ')} existen en lib/selftest.js pero no en ALL_SUITES`);
}

const all = [];
const summaries = [];

for (const suite of SUITES) {
  console.log(`\n▶ Executando ${suite} …`);
  const started = Date.now();
  let payload = null;
  try {
    payload = await selftest.run(suite, BASE);
  } catch (err) {
    console.log(` ✘ ${suite}: ${err && err.message ? err.message : err}`);
  }

  if (!payload) {
    summaries.push({ suite, status: 'BLOCKED', error: 'A suíte não devolveu resultados.', duration_ms: Date.now() - started });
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
