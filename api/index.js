'use strict';

const { withDb } = require('../lib/db');

module.exports = async (req, res) => {
  const url = new URL(req.url, 'https://faxinacalendar-backend.vercel.app');
  if (url.pathname === '/api/health') {
    const out = JSON.stringify({ ok: true, service: 'faxinacalendar-backend' }, null, 2);
    if ((req.headers.accept || '').includes('text/html') || url.searchParams.get('fmt') === 'html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).end(`<pre>${out}</pre>`);
    }
    return res.status(200).json({ ok: true, service: 'faxinacalendar-backend' });
  }
  if (url.pathname === '/api/audit-db') {
    const key = req.headers['x-maint'] || url.searchParams.get('key');
    if (!key || key !== process.env.MAINTENANCE_SECRET) {
      return res.status(403).json({ error: 'Acesso negado' });
    }
    try {
      const data = await withDb(async (client) => {
        const info = await client.query("SELECT version(), current_database(), current_user, current_setting('TIMEZONE') AS tz");
        const schemas = await client.query("SELECT schema_name FROM information_schema.schemata ORDER BY schema_name");
        const tables = await client.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name");
        const columns = await client.query("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position");
        const constraints = await client.query("SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY table_name, conname");
        const roles = await client.query("SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname");
        const rls = await client.query("SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
        const policies = await client.query("SELECT tablename, policyname, permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname");
        const grants = await client.query("SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' ORDER BY table_name, grantee, privilege_type");
        const counts = {};
        const samples = {};
        for (const t of tables.rows.filter(r => r.table_schema === 'public')) {
          const safe = '"' + t.table_name.replace(/"/g, '""') + '"';
          const c = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${safe}`);
          counts[t.table_name] = c.rows[0].cnt;
          const s = await client.query(`SELECT * FROM public.${safe} LIMIT 25`);
          samples[t.table_name] = s.rows;
        }
        return {
          info: info.rows[0],
          schemas: schemas.rows.map(r => r.schema_name),
          tables: tables.rows,
          columns: columns.rows,
          constraints: constraints.rows,
          roles: roles.rows,
          rls: rls.rows,
          policies: policies.rows,
          grants: grants.rows,
          counts,
          samples,
        };
      });
      if (url.searchParams.get('fmt') === 'html') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const escaped = JSON.stringify(data, null, 2).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return res.status(200).end(`<!doctype html><html><title>Audit DB</title><body><pre>${escaped}</pre></body></html>`);
      }
      return res.status(200).json(data);
    } catch (err) {
      if (url.searchParams.get('fmt') === 'html') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(200).end(`<!doctype html><html><title>Audit Error</title><body><pre>${String(err.stack || err.message)}</pre></body></html>`);
      }
      return res.status(500).json({ error: err.message });
    }
  }
  return res.status(404).json({ error: 'Não encontrado' });
};
