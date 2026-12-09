'use strict';

// Convierte migrations/*.sql (fuente de verdad) en lib/migrations.generated.js,
// un módulo JS que el despliegue serverless puede requerir sin depender de que
// el sistema de archivos incluya los .sql.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'migrations');
const out = path.join(root, 'lib', 'migrations.generated.js');

const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
if (files.length === 0) {
  console.error('No hay archivos .sql en migrations/');
  process.exit(1);
}

const entries = files.map((file) => {
  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  return {
    version: file.replace(/\.sql$/, ''),
    file,
    checksum: crypto.createHash('sha256').update(sql).digest('hex'),
    sql,
  };
});

const body = `'use strict';

// ARCHIVO GENERADO por scripts/bundle-migrations.js — no editar a mano.
// Fuente de verdad: migrations/*.sql
// Regenerar: npm run bundle:migrations

module.exports = ${JSON.stringify(entries, null, 2)};
`;

fs.writeFileSync(out, body, 'utf8');
console.log(`Generado ${path.relative(root, out)} con ${entries.length} migración(es):`);
for (const e of entries) console.log(`  - ${e.version} (${e.checksum.slice(0, 12)}…)`);
