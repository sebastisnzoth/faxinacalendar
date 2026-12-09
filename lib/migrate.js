'use strict';

const crypto = require('node:crypto');
const { withDb } = require('./db');
const migrations = require('./migrations.generated');
const config = require('./config');
const { HttpError } = require('./http');
const { randomToken, sessionTokenHash } = require('./security');

const ENSURE_SQL = `
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now(),
  checksum text NOT NULL DEFAULT ''
);`;

async function appliedVersions(client) {
  const res = await client.query('SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC');
  return res.rows;
}

async function status() {
  return withDb(async (client) => {
    await client.query(ENSURE_SQL);
    const applied = await appliedVersions(client);
    const appliedMap = new Map(applied.map((row) => [row.version, row]));
    return {
      database: (await client.query('SELECT current_database() AS db, current_user AS usr, version() AS version')).rows[0],
      timezone: (await client.query("SELECT current_setting('TIMEZONE') AS tz")).rows[0].tz,
      migrations: migrations.map((m) => ({
        version: m.version,
        checksum: m.checksum,
        applied: appliedMap.has(m.version),
        applied_at: appliedMap.get(m.version)?.applied_at || null,
        checksum_match: appliedMap.has(m.version) ? appliedMap.get(m.version).checksum === m.checksum : null,
      })),
      pending: migrations.filter((m) => !appliedMap.has(m.version)).map((m) => m.version),
    };
  });
}

async function run() {
  const report = { started_at: new Date().toISOString(), applied: [], skipped: [], errors: [], fatal: null };
  try {
    await withDb(async (client) => {
      await client.query(ENSURE_SQL);
      const applied = await appliedVersions(client);
      const appliedMap = new Map(applied.map((row) => [row.version, row]));

      for (const migration of migrations) {
        const existing = appliedMap.get(migration.version);
        if (existing) {
          report.skipped.push({
            version: migration.version,
            reason: existing.checksum === migration.checksum ? 'já aplicada' : 'checksum diferente (arquivo alterado após aplicação)',
            checksum_ok: existing.checksum === migration.checksum,
          });
          continue;
        }
        const started = Date.now();
        try {
          // Cada arquivo .sql já contém BEGIN/COMMIT próprios.
          await client.query(migration.sql);
          await client.query(
            'INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2) ON CONFLICT (version) DO UPDATE SET checksum = EXCLUDED.checksum',
            [migration.version, migration.checksum],
          );
          report.applied.push({ version: migration.version, duration_ms: Date.now() - started });
        } catch (err) {
          // Desfaz a transação abortada para a conexão continuar utilizável.
          try {
            await client.query('ROLLBACK');
          } catch (_) {}
          report.errors.push({
            version: migration.version,
            error: err.message,
            code: err.code || null,
            detail: err.detail || null,
            hint: err.hint || null,
            where: err.where || null,
            position: err.position || null,
            statement: describeStatement(migration.sql, err.position),
            duration_ms: Date.now() - started,
          });
          break; // migrações são ordenadas e dependentes
        }
      }

      try {
        const tables = await client.query(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
        );
        report.tables = tables.rows.map((r) => r.table_name);
        const counts = {};
        for (const name of report.tables) {
          const safe = `"${name.replace(/"/g, '""')}"`;
          counts[name] = (await client.query(`SELECT COUNT(*)::int AS n FROM public.${safe}`)).rows[0].n;
        }
        report.counts = counts;
      } catch (err) {
        report.tables_error = err.message;
      }
    });
  } catch (err) {
    report.fatal = { error: err.message, code: err.code || null, stack: String(err.stack || '').split('\n').slice(0, 6).join('\n') };
  }
  report.finished_at = new Date().toISOString();
  report.ok = report.errors.length === 0 && !report.fatal;
  return report;
}

// Devolve o trecho de SQL onde o Postgres apontou o erro (posição em caracteres).
function describeStatement(sql, position) {
  if (!position) return null;
  const pos = Number(position);
  if (!Number.isFinite(pos)) return null;
  const start = Math.max(0, pos - 160);
  return sql.slice(start, pos + 80).replace(/\s+/g, ' ').trim();
}

async function audit() {
  return withDb(async (client) => {
    const q = async (sql, params = []) => (await client.query(sql, params)).rows;
    const tables = await q(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const counts = {};
    for (const t of tables) {
      const safe = `"${t.table_name.replace(/"/g, '""')}"`;
      counts[t.table_name] = (await q(`SELECT COUNT(*)::int AS n FROM public.${safe}`))[0].n;
    }
    return {
      info: (await q("SELECT current_database() AS db, current_user AS usr, current_setting('TIMEZONE') AS tz, version() AS version"))[0],
      columns: await q(
        `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position`,
      ),
      constraints: await q(
        `SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
      ),
      indexes: await q(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`),
      rls: await q(`SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`),
      policies: await q(
        `SELECT tablename, policyname, roles, cmd, qual FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2`,
      ),
      grants: await q(
        `SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
         WHERE table_schema = 'public' ORDER BY 2, 1, 3`,
      ),
      counts,
      migrations: await q('SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version'),
    };
  });
}

async function issueEphemeralToken({ ttlMinutes = 15, note = 'e2e' } = {}) {
  return withDb(async (client) => {
    const admin = await client.query('SELECT id, username FROM public.admin_users WHERE username = $1', [config.adminUser]);
    if (!admin.rows[0]) throw new HttpError(404, 'Conta administrativa não encontrada.');
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + ttlMinutes * 60000).toISOString();
    const session = await client.query(
      `INSERT INTO public.sessions (id, admin_user_id, token_hash, expires_at, user_agent, ip_hash)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5)
       RETURNING id, expires_at`,
      [Number(admin.rows[0].id), sessionTokenHash(token), expiresAt, `maintenance:${note}`.slice(0, 300), 'maintenance'],
    );
    await client.query(
      `INSERT INTO public.audit_log (actor, action, entity, entity_id, detail)
       VALUES ('maintenance', 'auth.ephemeral_token', 'session', $1, $2::jsonb)`,
      [session.rows[0].id, JSON.stringify({ note: String(note).slice(0, 60), ttl_minutes: ttlMinutes })],
    );
    return {
      token,
      session_id: session.rows[0].id,
      username: admin.rows[0].username,
      expires_at: session.rows[0].expires_at,
      ttl_minutes: ttlMinutes,
      warning: 'Token efêmero de manutenção. Revogar com /api/auth/logout ou expira sozinho.',
    };
  });
}

async function resetBootstrap({ confirm } = {}) {
  if (String(confirm || '') !== config.adminUser) {
    throw new HttpError(422, `Confirme a operação enviando confirm="${config.adminUser}".`, { field: 'confirm' });
  }
  return withDb(async (client) => {
    const res = await client.query(
      `UPDATE public.admin_users
       SET password_hash = NULL, activated_at = NULL, bootstrap_used_at = NULL,
           failed_attempts = 0, locked_until = NULL
       WHERE username = $1
       RETURNING id, username`,
      [config.adminUser],
    );
    if (!res.rows[0]) throw new HttpError(404, 'Conta administrativa não encontrada.');
    const sessions = await client.query('DELETE FROM public.sessions WHERE admin_user_id = $1', [res.rows[0].id]);
    await client.query(
      `INSERT INTO public.audit_log (actor, action, entity, entity_id, detail)
       VALUES ('maintenance', 'auth.bootstrap_reset', 'admin_user', $1, '{}'::jsonb)`,
      [String(res.rows[0].id)],
    );
    return {
      username: res.rows[0].username,
      password_cleared: true,
      sessions_revoked: sessions.rowCount,
      bootstrap_required: true,
      note: 'A conta volta ao estado inicial: o próximo acesso deve ativar a senha com ADMIN_BOOTSTRAP_TOKEN.',
    };
  });
}

function localChecksums() {
  return migrations.map((m) => ({ version: m.version, checksum: m.checksum, bytes: m.sql.length }));
}

module.exports = {
  run,
  describeStatement,
  status,
  audit,
  issueEphemeralToken,
  resetBootstrap,
  localChecksums,
  sha256: (text) => crypto.createHash('sha256').update(text).digest('hex'),
};
