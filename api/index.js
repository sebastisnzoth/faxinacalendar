'use strict';

const { withDb } = require('../lib/db');

function routeOf(pathname) {
  return pathname.replace(/^\/(api|srv)\//, '/');
}

module.exports = async (req, res, parsedUrl) => {
  const url = parsedUrl || new URL(req.url, 'http://localhost');
  const route = routeOf(url.pathname);

  if (route === '/health') {
    const body = { ok: true, service: 'faxinacalendar-backend', route, now: new Date().toISOString() };
    if ((req.headers.accept || '').includes('text/html') || url.searchParams.get('fmt') === 'html') {
      return res.html(JSON.stringify(body, null, 2));
    }
    return res.status(200).json(body);
  }

  if (route === '/audit-db') {
    const key = req.headers['x-maint'] || url.searchParams.get('key');
    const html = url.searchParams.get('fmt') === 'html';
    if (!key || key !== process.env.MAINTENANCE_SECRET) {
      return html ? res.html('Acesso negado', 403) : res.status(403).json({ error: 'Acesso negado' });
    }
    try {
      const data = await withDb(async (client) => {
        const q = async (sql) => (await client.query(sql)).rows;
        const info = await q("SELECT version(), current_database(), current_user, current_setting('TIMEZONE') AS tz");
        const schemas = await q("SELECT schema_name FROM information_schema.schemata ORDER BY schema_name");
        const tables = await q("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name");
        const columns = await q("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name, ordinal_position");
        const constraints = await q("SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2");
        const roles = await q("SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname NOT LIKE 'pg_%' ORDER BY rolname");
        const rls = await q("SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
        const policies = await q("SELECT tablename, policyname, permissive, roles, cmd, qual, with_check FROM pg_policies WHERE schemaname='public' ORDER BY 1,2");
        const grants = await q("SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants WHERE table_schema='public' ORDER BY 2,1,3");
        const indexes = await q("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2");
        const counts = {};
        const samples = {};
        for (const t of tables.filter((r) => r.table_schema === 'public')) {
          const safe = '"' + t.table_name.replace(/"/g, '""') + '"';
          counts[t.table_name] = (await q(`SELECT COUNT(*)::int AS cnt FROM public.${safe}`))[0].cnt;
          samples[t.table_name] = await q(`SELECT * FROM public.${safe} LIMIT 25`);
        }
        return { info: info[0], schemas: schemas.map((r) => r.schema_name), tables, columns, constraints, roles, rls, policies, grants, indexes, counts, samples };
      });
      return html ? res.html(JSON.stringify(data, null, 2)) : res.status(200).json(data);
    } catch (err) {
      return html ? res.html(`FALHA NA CONEXÃO: ${err.stack || err.message}`, 200) : res.status(500).json({ error: err.message });
    }
  }

  return res.status(404).json({ error: 'Não encontrado', route });
};
