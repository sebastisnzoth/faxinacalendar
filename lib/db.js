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

function getPool() {
  if (pool) return pool;
  pool = new Pool({
    connectionString: buildConnectionString(),
    ssl: { rejectUnauthorized: false },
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

/**
 * Ejecuta `fn` sosteniendo un cerrojo consultivo de PostgreSQL.
 * Se usa para serializar las corridas del arnés E2E: dos ejecuciones simultáneas
 * se borraban entre sí los datos de prueba (cleanupTestData elimina todo lo que
 * lleva el prefijo [E2E] y las sesiones 'e2e:%').
 * El cerrojo vive en una conexión dedicada del pool; el resto de llamadas usa otras.
 */
async function withAdvisoryLock(lockKey, fn, onBusy) {
  const client = await getPool().connect();
  let acquired = false;
  try {
    const res = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS ok', [String(lockKey)]);
    acquired = Boolean(res.rows[0]?.ok);
    if (!acquired) {
      return typeof onBusy === 'function' ? onBusy() : { busy: true };
    }
    return await fn();
  } finally {
    if (acquired) {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [String(lockKey)]).catch(() => {});
    }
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
  withAdvisoryLock,
  closeDb,
  TIMEZONE,
};
