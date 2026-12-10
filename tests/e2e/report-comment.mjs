// Convierte los informes de las pruebas locales (base de datos efímera + Chromium)
// en anotaciones de GitHub Actions, un comentario de PR y un resumen de ejecución.
// No inventa nada: sólo formatea lo que los arneses escribieron en disco.
//
//   node tests/e2e/report-comment.mjs

import fs from 'node:fs';
import path from 'node:path';

const ARTIFACTS = path.resolve('tests/e2e/artifacts');
const read = (file) => {
  const full = path.join(ARTIFACTS, file);
  if (!fs.existsSync(full)) return null;
  try {
    return JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    console.log(`::warning title=informe ${file}::no se pudo leer (${err.message})`);
    return null;
  }
};

const clean = (value, max) => String(value ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').slice(0, max);
const browser = read('local-report.json');
const api = read('api-report.json');
const domReport = read('dom-report.json');
const surface = read('surface-report.json');
const bertha = read('bertha-report.json');
const berthaDom = read('bertha-dom-report.json');

const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  : null;
const sha = String(process.env.GITHUB_SHA || '').slice(0, 7);

/* ------------------------------------------------------------- anotaciones */

if (!browser) console.log('::error title=V1.1 navegador local::sin informe tests/e2e/artifacts/local-report.json');
if (browser?.fatal) console.log(`::error title=V1.1 navegador local (fatal)::${clean(browser.fatal, 300)} ${clean(JSON.stringify(browser.health || ''), 200)}`);

for (const item of browser?.results || []) {
  const label = item.n === 'pre' ? 'preflight' : String(item.n).padStart(2, '0');
  if (item.status === 'PASS') {
    console.log(`::notice title=V1.1 ${label} ${clean(item.requirement, 90)}::${clean(item.detail || 'PASS', 300)}`);
  } else {
    console.log(`::error title=V1.1 ${label} ${clean(item.requirement, 90)}::${clean(item.error || 'FAIL', 400)}`);
  }
}

for (const item of api?.results || []) {
  if (item.status !== 'PASS') {
    console.log(`::error title=V1.1 servidor ${clean(item.suite, 20)}::${clean(item.name, 140)} → ${clean(item.error, 300)}`);
  }
}
if (api?.status === 'BLOCKED') console.log(`::warning title=V1.1 servidor::${clean(api.reason, 300)}`);

for (const item of domReport?.results || []) {
  const label = `D${String(item.n).padStart(2, '0')}`;
  if (item.status === 'PASS') {
    console.log(`::notice title=V1.1 DOM ${label} ${clean(item.requirement, 90)}::${clean(item.detail || 'PASS', 300)}`);
  } else if (item.status === 'SKIP') {
    console.log(`::warning title=V1.1 DOM ${label} ${clean(item.requirement, 90)}::OMITIDO ${clean(item.detail, 250)}`);
  } else {
    console.log(`::error title=V1.1 DOM ${label} ${clean(item.requirement, 90)}::${clean(item.error || 'FAIL', 400)}`);
  }
}

for (const item of surface?.results || []) {
  if (item.status === 'FAIL') {
    console.log(`::error title=V1.1 superficie ${clean(item.name, 110)}::${clean(item.error, 400)}`);
  } else if (item.status === 'SKIP') {
    console.log(`::warning title=V1.1 superficie ${clean(item.name, 110)}::OMITIDO ${clean(item.reason, 250)}`);
  }
}

for (const item of berthaDom?.results || []) {
  const label = `DB${String(item.n).padStart(2, '0')}`;
  if (item.status === 'PASS') {
    console.log(`::notice title=Bertha DOM ${label} ${clean(item.requirement, 90)}::${clean(item.detail || 'PASS', 300)}`);
  } else {
    console.log(`::error title=Bertha DOM ${label} ${clean(item.requirement, 90)}::${clean(item.error || 'FAIL', 400)}`);
  }
}

for (const item of bertha?.results || []) {
  const label = `B${String(item.n).padStart(2, '0')}`;
  if (item.status === 'PASS') {
    console.log(`::notice title=Bertha ${label} ${clean(item.name, 90)}::${clean(item.detail || 'PASS', 300)}`);
  } else {
    console.log(`::error title=Bertha ${label} ${clean(item.name, 90)}::${clean(item.detail || 'FAIL', 400)}`);
  }
}

/* ------------------------------------------------------------------ informe */

const lines = ['<!-- faxina-v11-local -->'];
lines.push('## V1.1 — aplicación real, base de datos efímera y Chromium');
lines.push('');
lines.push('Modo: **aplicación real servida en el runner** (`server.js`) contra un **PostgreSQL 18 efímero** con el mismo esquema, las mismas migraciones y los mismos datos reales que Neon. Navegador: **emulación Playwright + Chromium headless** (Android 14 / iPhone 17.5 / iPadOS / escritorio 1440×900), no dispositivos físicos. Producción (Neon y Vercel) no se toca.');
lines.push('');
if (runUrl) lines.push(`Run: ${runUrl}${sha ? ` · commit \`${sha}\`` : ''}`);
lines.push('');

if (browser) {
  const summary = browser.summary || {};
  lines.push(`**Puntos obligatorios del cliente:** ${summary.total ?? 0} · PASS ${summary.pass ?? 0} · FAIL ${summary.fail ?? 0}${summary.skipped ? ` · omitidos ${summary.skipped}` : ''}`);
  lines.push('');
  lines.push('| # | Requisito | Emulación | Resultado | Evidencia |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const item of browser.results || []) {
    if (item.n === 'pre') continue;
    const result = item.status === 'PASS'
      ? `PASS — ${clean(item.detail, 150)}`
      : `**FAIL** — ${clean(item.error, 260)}`;
    lines.push(`| ${item.n} | ${clean(item.requirement, 110)} | ${clean(item.mode, 60)} | ${result} | ${item.screenshot ? `\`${item.screenshot}\`` : '—'} |`);
  }
  lines.push('');
  const shots = browser.screenshots || [];
  if (shots.length) {
    lines.push('<details><summary>Capturas reales guardadas en el repositorio</summary>');
    lines.push('');
    for (const shot of shots) lines.push(`- \`${shot}\``);
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
  if (browser.counts_before) {
    lines.push('<details><summary>Estado de la base efímera antes de las pruebas</summary>');
    lines.push('');
    lines.push('```json');
    lines.push(JSON.stringify(browser.counts_before, null, 2));
    lines.push('```');
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
}

if (bertha) {
  lines.push(`**Reservas de Bertha (Chromium, base efímera):** total ${bertha.results?.length ?? 0} · PASS ${bertha.pass ?? 0} · FAIL ${bertha.fail ?? 0}`);
  lines.push('');
  lines.push('| # | Control | Resultado |');
  lines.push('| --- | --- | --- |');
  for (const item of bertha.results || []) {
    const label = `B${String(item.n).padStart(2, '0')}`;
    const result = item.status === 'PASS' ? `PASS — ${clean(item.detail, 170)}` : `**FAIL** — ${clean(item.detail, 260)}`;
    lines.push(`| ${label} | ${clean(item.name, 110)} | ${result} |`);
  }
  lines.push('');
}

if (berthaDom) {
  const summary = berthaDom.summary || {};
  lines.push(`**Reservas de Bertha en DOM (jsdom, sin Chromium):** total ${summary.total ?? 0} · PASS ${summary.pass ?? 0} · FAIL ${summary.fail ?? 0}`);
  lines.push('');
  lines.push('| # | Control | Resultado |');
  lines.push('| --- | --- | --- |');
  for (const item of berthaDom.results || []) {
    const label = `DB${String(item.n).padStart(2, '0')}`;
    const result = item.status === 'PASS' ? `PASS — ${clean(item.detail, 170)}` : `**FAIL** — ${clean(item.error, 260)}`;
    lines.push(`| ${label} | ${clean(item.requirement, 110)} | ${result} |`);
  }
  lines.push('');
}

if (domReport) {
  const summary = domReport.summary || {};
  lines.push(`**Frontend real en DOM (jsdom, sin Chromium):** total ${summary.total ?? 0} · PASS ${summary.pass ?? 0} · FAIL ${summary.fail ?? 0}${summary.skipped ? ` · omitidos ${summary.skipped}` : ''}`);
  lines.push('');
  lines.push('> Los módulos verdaderos del sitio (`app.js`, `calendar.js`, `admin.js`, `auth.js`, `api.js`) ejecutados en un DOM real contra la aplicación en marcha y la base efímera. jsdom no tiene motor de layout: el CSS aplicado, las áreas táctiles y las capturas salen de Playwright + Chromium en el paso siguiente.');
  lines.push('');
  lines.push('| # | Control | Resultado |');
  lines.push('| --- | --- | --- |');
  for (const item of domReport.results || []) {
    const label = `D${String(item.n).padStart(2, '0')}`;
    const result = item.status === 'PASS'
      ? `PASS — ${clean(item.detail, 170)}`
      : item.status === 'SKIP'
        ? `omitido — ${clean(item.detail, 170)}`
        : `**FAIL** — ${clean(item.error, 260)}`;
    lines.push(`| ${label} | ${clean(item.requirement, 110)} | ${result} |`);
  }
  lines.push('');
}

if (surface) {
  const summary = surface.summary || {};
  lines.push(`**Superficie pública (rutas retiradas, cabeceras, agenda y disponibilidad):** total ${summary.total ?? 0} · PASS ${summary.pass ?? 0} · FAIL ${summary.fail ?? 0}${summary.skipped ? ` · omitidos ${summary.skipped}` : ''}`);
  lines.push('');
  const problems = (surface.results || []).filter((r) => r.status !== 'PASS');
  if (problems.length) {
    for (const item of problems) {
      lines.push(`- ${item.status === 'SKIP' ? 'omitido' : '**FAIL**'} — ${clean(item.name, 120)}: ${clean(item.error || item.reason, 240)}`);
    }
    lines.push('');
  }
}

if (api) {
  if (api.status === 'BLOCKED') {
    lines.push(`> **Suites de servidor BLOCKED:** ${clean(api.reason, 400)}`);
  } else {
    const summary = api.summary || {};
    lines.push(`**Suites de servidor (misma base efímera):** total ${summary.total ?? 0} · PASS ${summary.pass ?? 0} · FAIL ${summary.fail ?? 0} · BLOCKED ${summary.blocked ?? 0}`);
    lines.push('');
    const suites = summary.suites || [];
    if (suites.length) {
      lines.push('| Suite | Estado |');
      lines.push('| --- | --- |');
      for (const suite of suites) {
        const fails = (api.results || []).filter((r) => r.suite === suite.suite && r.status !== 'PASS');
        lines.push(`| \`${suite.suite}\` | ${fails.length ? `**${fails.length} fallo(s)**` : 'PASS'} |`);
      }
      lines.push('');
    }
  }
  lines.push('');
}

fs.writeFileSync('/tmp/local-e2e-comment.md', `${lines.join('\n')}\n`);

const summaryLines = lines.slice(0, 90);
fs.writeFileSync('/tmp/local-e2e-summary.md', `${summaryLines.join('\n')}\n`);

const fails = (browser?.results || []).filter((r) => r.status === 'FAIL').length
  + (api?.results || []).filter((r) => r.status !== 'PASS').length
  + (domReport?.results || []).filter((r) => r.status === 'FAIL').length
  + (surface?.results || []).filter((r) => r.status === 'FAIL').length;
console.log(`informe preparado: ${(browser?.results || []).length} checks de navegador, ${(domReport?.results || []).length} de DOM, ${(surface?.results || []).length} de superficie, ${(api?.results || []).length} de servidor, ${fails} fallo(s)`);
