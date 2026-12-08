'use strict';

const { Client } = require('pg');

function getDatabaseUrl() {
  const raw = process.env.DATABASE_URL || '';
  if (!raw) throw new Error('DATABASE_URL ausente');
  return raw;
}

async function withDb(fn) {
  const client = new Client({
    connectionString: getDatabaseUrl(),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 12000,
    query_timeout: 15000,
  });
  await client.connect();
  try {
    await client.query("SET TIME ZONE 'America/Sao_Paulo'");
    return await fn(client);
  } finally {
    try {
      await client.end();
    } catch (_) {}
  }
}

async function withTransaction(fn) {
  return withDb(async (client) => {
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
  });
}

module.exports = {
  withDb,
  withTransaction,
};
