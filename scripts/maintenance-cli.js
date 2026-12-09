#!/usr/bin/env node
'use strict';

/*
 * CLI local de mantenimiento. Sustituye las rutas /srv/maintenance/* que se retiraron
 * de producción antes del release: las mismas operaciones, pero ejecutadas por el
 * operador desde su máquina y nunca expuestas por HTTP.
 *
 * Requiere DATABASE_URL en el entorno (nunca en el repositorio):
 *
 *   DATABASE_URL=postgres://… node scripts/maintenance-cli.js migrate
 *   npm run migrate            # idem, si DATABASE_URL está en el entorno
 *
 * Comandos:
 *   migrate                     aplica las migraciones pendientes (idempotente)
 *   status                      estado y checksums de las migraciones
 *   audit                       volcado de esquema: tablas, columnas, RLS, políticas, grants
 *   selftest <suite|all> [--base URL]   ejecuta las suítes E2E de servidor
 *   cleanup [--demo]            retira los registros de prueba ([E2E]-/[DEMO]-)
 *   seed-real-data              siembra los datos reales del proprietário (idempotente)
 *   seed-demo [--remove]        datos temporales para la verificación de publicación
 *
 * Nunca borra datos reales: sólo registros con los prefijos del arnés.
 */

const config = require('../lib/config');

const DEFAULT_BASE = 'https://faxinacalendar-backend.vercel.app';
const SUITE_ORDER = [
  's1_public', 's2_auth_a', 's2_auth_b', 's3_crud_a', 's3_crud_b', 's3_crud_c',
  's3_crud_d', 's4_security', 's4_security_b', 's6_clients', 's6_availability',
  's6_protected', 's5_cleanup',
];

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage(code) {
  process.stdout.write(
    [
      'Uso: node scripts/maintenance-cli.js <comando> [opciones]',
      '',
      '  migrate                     aplica las migraciones pendientes',
      '  status                      estado y checksums de las migraciones',
      '  audit                       volcado del esquema (tablas, RLS, políticas, grants)',
      '  selftest <suite|all> [--base URL]   suítes E2E de servidor',
      '  cleanup [--demo]            retira los registros de prueba ([E2E]-/[DEMO]-)',
      '  seed-real-data              siembra los datos reales (idempotente, sin borrado)',
      '  seed-demo [--remove]        datos temporales de verificación de publicación',
      '',
      `Suítes disponibles: ${SUITE_ORDER.join(', ')}`,
      'Requiere DATABASE_URL en el entorno.',
      '',
    ].join('\n'),
  );
  process.exitCode = code;
}

function argValue(argv, flag, fallback) {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return usage(0);

  if (!config.databaseUrl) {
    process.stderr.write('DATABASE_URL ausente en el entorno: nada que hacer.\n');
    process.exitCode = 2;
    return;
  }

  // Los módulos que hablan con Neon se cargan después de validar el entorno.
  const migrate = require('../lib/migrate');
  const selftest = require('../lib/selftest');

  switch (command) {
    case 'migrate':
      return print(await migrate.run());
    case 'status':
      return print(await migrate.status());
    case 'audit':
      return print(await migrate.audit());
    case 'cleanup':
      return print(await selftest.cleanupTestData({ includeDemo: rest.includes('--demo') }));
    case 'seed-real-data':
      return print(await selftest.seedRealData());
    case 'seed-demo':
      return print(await selftest.seedDemo({ remove: rest.includes('--remove') }));
    case 'selftest': {
      const base = argValue(rest, '--base', DEFAULT_BASE);
      const requested = rest.find((value) => !value.startsWith('--'));
      const suites = !requested || requested === 'all'
        ? SUITE_ORDER
        : [requested];
      const unknown = suites.filter((suite) => !SUITE_ORDER.includes(suite));
      if (unknown.length) {
        process.stderr.write(`Suíte desconocida: ${unknown.join(', ')}\nDisponibles: ${SUITE_ORDER.join(', ')}\n`);
        process.exitCode = 2;
        return;
      }
      let fail = 0;
      for (const suite of suites) {
        const report = await selftest.run(suite, base);
        const summary = report.summary || {};
        fail += summary.fail || 0;
        process.stdout.write(`\n▶ ${suite}: ${summary.pass || 0} PASS / ${summary.fail || 0} FAIL (${summary.duration_ms || 0} ms)\n`);
        for (const item of report.results || []) {
          const icon = item.status === 'PASS' ? '✔' : '✘';
          process.stdout.write(` ${icon} ${item.name}${item.note ? ` — ${item.note}` : ''}${item.error ? ` — ERRO: ${item.error}` : ''}\n`);
        }
      }
      process.exitCode = fail > 0 ? 1 : 0;
      return;
    }
    default:
      process.stderr.write(`Comando desconocido: ${command}\n`);
      return usage(2);
  }
}

main().catch((err) => {
  process.stderr.write(`${(err && err.stack) || err}\n`);
  process.exitCode = 1;
});
