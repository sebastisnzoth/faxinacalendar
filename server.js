'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
let apiHandler = null;
let apiLoadError = null;
try {
  apiHandler = require('./backend/index');
} catch (err) {
  apiLoadError = err && err.stack ? err.stack : String(err);
}

const { siteSecurityHeaders } = require('./lib/http');

const SITE_DIR = path.join(__dirname, 'site');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function enhanceRes(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(payload));
    return res;
  };
  res.html = (body, code = 200) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Faxina Calendar</title></head><body><pre>${String(body).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre></body></html>`);
    return res;
  };
  return res;
}

const server = http.createServer(async (req, res) => {
  enhanceRes(res);
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Requisição inválida');
  }

  try {
    // /debug/boot (diagnóstico de arranque que listaba los nombres de las variables de
    // entorno) y las rutas /srv/maintenance/* se retiraron antes de publicar: la única
    // superficie expuesta es /api/*.
    if (url.pathname.startsWith('/api/')) {
      if (typeof apiHandler !== 'function') {
        // O stack real da falha de carga é informação interna: não se expõe.
        return res.status(503).json({ error: 'API indisponível nesta instância.' });
      }
      return await apiHandler(req, res, url);
    }

    let relPath = url.pathname === '/' ? '/index.html' : url.pathname;
    if (relPath.endsWith('/')) relPath += 'index.html'; // /reservas/ → su index
    relPath = path.posix.normalize(relPath);
    if (relPath.startsWith('..')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Acesso negado');
    }

    const filePath = path.join(SITE_DIR, relPath);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        ...siteSecurityHeaders(),
      });
      return res.end(fs.readFileSync(filePath));
    }

    return res.status(404).json({ error: 'Não encontrado' });
  } catch (err) {
    // Nunca se devolve o stack ao cliente: só o servidor o regista.
    console.error('[server] erro não tratado:', err && err.stack ? err.stack : String(err));
    return res.status(500).json({ error: 'Erro interno do servidor.' });
  }
});

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`Faxina Calendar ouvindo em http://0.0.0.0:${port}`);
  });
}

module.exports = server;
