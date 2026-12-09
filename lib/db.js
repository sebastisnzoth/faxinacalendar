'use strict';

// Capa de acceso a Neon PostgreSQL.
// Usa un pool reutilizable: en serverless cada instancia conserva sus conexiones
// entre peticiones, lo que evita un handshake TLS por consulta.
// La contraseña del banco nunca sale del entorno del servidor.

const pg = require('pg');

const { Pool } = pg;

// pg devuelve DATE (OID 1082) como un objeto Date a medianoche local, lo que
// provocaba serializaciones tipo "Tue Dec 29" y desfases de zona horaria.
// Se fuerza el texto ISO para que toda la app trabaje con 'YYYY-MM-DD'.
pg.types.setTypeParser(1082, (value) => value);

const TIMEZONE = process.env.APP_TIMEZONE || 'America/Sao_Paulo';

let pool = null;

function buildConnectionString() {
  const raw = process.env.DATABASE_URL || '';
  if (!raw) throw new Error('DATABASE_URL ausente');
  return raw;
}

/** True sólo para un PostgreSQL en el propio bucle local (contenedor efímero de pruebas). */
function isLoopbackHost(connectionString) {
  try {
    const host = new URL(connectionString).hostname.replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase());
  } catch (_) {
    return false;
  }
}

/**
 * Neon —y cualquier host remoto— exige TLS: `rejectUnauthorized: false` sólo relaja la
 * validación del certificado autofirmado, nunca el cifrado. El TLS se desactiva únicamente
 * para un PostgreSQL en el bucle local **y** sólo si el entorno lo pide de forma explícita
 * (`DATABASE_SSL=off`), que es el caso del contenedor efímero de las pruebas en CI. Con un
 * host remoto la bandera se ignora: no existe forma de servir producción sin TLS por aquí.
 */
function sslSetting(connectionString) {
  if (process.env.DATABASE_SSL === 'off' && isLoopbackHost(connectionString)) return false;
  return { rejectUnauthorized: false };
}

function getPool() {
  if (pool) return pool;
  const connectionString = buildConnectionString();
  pool = new Pool({
    connectionString,
    ssl: sslSetting(connectionString),
    max: Number(process.env.PG_POOL_MAX || 4),
    idleTimeoutMillis: 60000,
    connectionTimeoutMillis: 12000,
    query_timeout: 20000,
    allowExitOnIdle: true,
  });
  pool.on('error', (err) => {
    console.error('[db] erro em conexão ociosa:', err.message);
  });
  return pool;
}

async function withDb(fn) {
  const client = await getPool().connect();
  try {
    if (!client.__faxinaTz) {
      await client.query(`SET TIME ZONE '${TIMEZONE}'`);
      client.__faxinaTz = true;
    }
    return await fn(client);
  } finally {
    // Garante que nenhum estado de sessão (ex.: SET ROLE) volte para o pool.
    if (client.__faxinaDirty) {
      try {
        await client.query('RESET ALL');
        await client.query(`SET TIME ZONE '${TIMEZONE}'`);
      } catch (_) {}
      client.__faxinaDirty = false;
      client.__faxinaTz = true;
    }
    client.release();
  }
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    if (!client.__faxinaTz) {
      await client.query(`SET TIME ZONE '${TIMEZONE}'`);
      client.__faxinaTz = true;
    }
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
      throw err;
    }
  } finally {
    client.release();
  }
}

async function closeDb() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end().catch(() => {});
}

module.exports = {
  withDb,
  withTransaction,
  closeDb,
  TIMEZONE,
};
