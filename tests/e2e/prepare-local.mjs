// Prepara una base de datos EFÍMERA (contenedor de servicio en GitHub Actions)
// con el mismo esquema, las mismas migraciones y los mismos datos reales que Neon,
// para poder ejecutar las pruebas de servidor y de navegador sin tocar producción.
//
// No usa secretos del repositorio: la contraseña de la cuenta temporal viene del
// entorno (E2E_ADMIN_PASSWORD) y nunca se imprime.
//
//   DATABASE_URL=postgres://… E2E_ADMIN_USER=e2e_owner E2E_ADMIN_PASSWORD=… \
//     node tests/e2e/prepare-local.mjs

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { withDb } = require('../../lib/db.js');
const migrate = require('../../lib/migrate.js');
const selftest = require('../../lib/selftest.js');
const { hashPassword } = require('../../lib/auth.js');

const ADMIN_USER = process.env.E2E_ADMIN_USER || 'e2e_owner_local';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || '';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL ausente: nada que preparar.');
  process.exit(2);
}
if (!ADMIN_PASSWORD) {
  console.error('E2E_ADMIN_PASSWORD ausente: la cuenta temporal no se puede crear.');
  process.exit(2);
}

/**
 * Los roles `anonymous` y `authenticated` existen en Neon por el Data API. En un
 * PostgreSQL limpio hay que crearlos antes de migrar, porque las migraciones les
 * retiran permisos sobre las tablas privadas.
 */
async function ensureRoles() {
  // Los bloques DO no aceptan parámetros de enlace, así que los dos roles del Data API
  // se crean con SQL estático (nombres fijos, sin interpolación).
  return withDb(async (client) => {
    await client.query(`
      DO $do$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anonymous') THEN
          CREATE ROLE anonymous NOLOGIN;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
      END
      $do$;
    `);
    /*
     * En Neon el rol de la aplicación (`neondb_owner`) es miembro de todos los roles del
     * proyecto, por eso las suítes pueden hacer `SET ROLE anonymous` para comprobar RLS y
     * permisos. En un PostgreSQL limpio, crear el rol (CREATEROLE) NO otorga membresía:
     * se concede explícitamente al rol que ejecuta las pruebas, que es quien las verifica.
     */
    const who = await client.query('SELECT current_user AS who');
    const operator = String(who.rows[0].who);
    // Identificador validado antes de interpolarse (no viene de ninguna entrada externa,
    // pero un GRANT con un nombre raro cambiaría permisos reales).
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(operator)) {
      throw new Error(`rol operador inesperado: ${operator}`);
    }
    for (const role of ['anonymous', 'authenticated']) {
      await client.query(`GRANT ${role} TO ${operator}`);
    }
    return operator;
  });
}

/**
 * Neon ya tenía `employees`, `tasks` y `assignments` antes de la migración 001 (que las
 * endurece, no las crea). Una base vacía no puede migrarse desde cero sin ese núcleo,
 * así que se aplica la reconstrucción documentada en tests/e2e/baseline-core.sql.
 * Sólo en la base efímera: producción nunca ejecuta este archivo.
 */
async function applyBaselineCore() {
  const file = path.resolve('tests/e2e/baseline-core.sql');
  const sql = fs.readFileSync(file, 'utf8');
  await withDb(async (client) => client.query(sql));
  return { file: path.basename(file), bytes: sql.length };
}

async function ensureTempAdmin() {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO public.admin_users (username, password_hash, activated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (username) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             activated_at = now(),
             failed_attempts = 0,
             locked_until = NULL`,
      [ADMIN_USER, hashPassword(ADMIN_PASSWORD)],
    );
  });
}

async function counts() {
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.employees) AS employees,
              (SELECT COUNT(*)::int FROM public.employees WHERE active) AS employees_active,
              (SELECT COUNT(*)::int FROM public.clients) AS clients,
              (SELECT COUNT(*)::int FROM public.tasks) AS services,
              (SELECT COUNT(*)::int FROM public.tasks WHERE protected_date) AS protected_services,
              (SELECT COUNT(*)::int FROM public.task_clients) AS client_links,
              (SELECT COUNT(*)::int FROM public.assignments) AS assignments,
              (SELECT COUNT(*)::int FROM public.service_requests) AS requests,
              (SELECT COUNT(*)::int FROM public.employee_availability) AS availability,
              (SELECT COUNT(*)::int FROM public.admin_users) AS admin_users,
              (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations`,
    );
    return res.rows[0];
  });
}

const report = { step: 'prepare-local', ok: false };

try {
  report.roles = { created: ['anonymous', 'authenticated'], granted_to: await ensureRoles() };

  report.baseline = await applyBaselineCore();

  const migration = await migrate.run();
  report.migrations = {
    applied: (migration.applied || []).map((m) => m.version),
    errors: (migration.errors || []).map((e) => ({ version: e.version, error: e.error, code: e.code })),
  };
  if ((migration.errors || []).length) {
    throw new Error(`migraciones fallidas: ${JSON.stringify(report.migrations.errors)}`);
  }

  const seed = await selftest.seedRealData();
  report.seed = {
    employees: { created: seed.employees.created.length, existing: seed.employees.existing.length },
    clients: { created: seed.clients.created.length, existing: seed.clients.existing.length },
    services: { created: seed.services.created.length, existing: seed.services.existing.length },
  };

  await ensureTempAdmin();
  report.temp_admin = ADMIN_USER; // la contraseña nunca se registra
  report.counts = await counts();
  report.ok = true;
} catch (err) {
  report.error = err?.message || String(err);
  report.stack = err?.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : null;
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
