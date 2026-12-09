'use strict';

const config = require('./config');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const HSTS = 'max-age=31536000; includeSubDomains';
const PERMISSIONS_POLICY = 'geolocation=(), camera=(), microphone=(), payment=(), usb=()';
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://faxinacalendar-backend.vercel.app",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

function originIsAllowed(origin) {
  if (!origin) return false;
  return config.allowedOrigins.some((allowed) => {
    if (allowed === '*') return false; // nunca comodín con credenciales
    return allowed.toLowerCase() === origin.toLowerCase();
  });
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (origin && originIsAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  // Endurecimiento básico de respuestas
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  // TLS: el transporte es siempre HTTPS (Vercel redirige 80→443); HSTS evita que un
  // primer pedido pueda ser degradado por un intermediario.
  res.setHeader('Strict-Transport-Security', HSTS);
  // Sin enquadramiento (clickjacking) y sin funcionalidades de dispositivo que la app no usa.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  // La API sólo devuelve JSON (y un <pre> escapado cuando el cliente pide HTML):
  // no necesita cargar ningún recurso y no puede ser encuadrada.
  res.setHeader('Content-Security-Policy', API_CSP);
}

/**
 * Cabeceras del sitio estático (site/). Se aplican en server.js.
 *
 * La CSP permite únicamente los módulos y hojas de estilo propios. `style-src`
 * admite 'unsafe-inline' porque los colores de los funcionarios se pintan como
 * atributos `style="background:<cor>"` desde los datos guardados; no hay ningún
 * script inline, así que `script-src` queda en 'self'. `connect-src` incluye el
 * origen de la API para cuando el sitio se sirve desde GitHub Pages.
 */
function siteSecurityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': HSTS,
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': PERMISSIONS_POLICY,
    'Content-Security-Policy': SITE_CSP,
    // Sin `no-store`: el sitio es público y no contiene datos de clientes. `no-cache`
    // obliga a revalidar, de modo que una corrección llega en la siguiente visita.
    'Cache-Control': 'no-cache',
  };
}

/**
 * Lee el cuerpo JSON con un límite estricto de tamaño.
 *
 * Detalles importantes:
 * - Si `Content-Length` ya anuncia un cuerpo excesivo, se rechaza sin leer nada.
 * - Al superar el límite en streaming NO se destruye el socket: destruirlo
 *   impedía escribir la respuesta y la plataforma devolvía un 500 opaco en vez
 *   del 413 correcto. Se deja de acumular y se drena el resto.
 * - La promesa se resuelve una sola vez.
 */
function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const ok = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const declared = Number(req.headers?.['content-length'] || 0);
    if (declared > limitBytes) {
      req.resume(); // drena para no dejar la conexión colgada
      return fail(new HttpError(413, 'Corpo da requisição muito grande.', { max_bytes: limitBytes }));
    }

    let size = 0;
    let tooLarge = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (tooLarge) return; // ya rechazado: solo drenar
      size += chunk.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        fail(new HttpError(413, 'Corpo da requisição muito grande.', { max_bytes: limitBytes }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (tooLarge) return;
      if (chunks.length === 0) return ok({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        ok(raw ? JSON.parse(raw) : {});
      } catch (_) {
        fail(new HttpError(400, 'JSON inválido.'));
      }
    });

    req.on('error', (err) => fail(new HttpError(400, `Falha na leitura do corpo: ${err.message}`)));
    req.on('aborted', () => fail(new HttpError(400, 'Requisição interrompida pelo cliente.')));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function sendHtml(res, status, html) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(html);
}

/**
 * IP real del cliente. Vercel añade la IP verdadera como ÚLTIMO salto de
 * x-forwarded-for, así que se toma el último y no el primero: si se tomara el
 * primero, cualquier cliente podría falsear la cabecera y rotar el límite de
 * tentativas de login.
 */
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    const hops = fwd.split(',').map((part) => part.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return req.socket?.remoteAddress || 'desconhecido';
}

module.exports = {
  HttpError,
  applyCors,
  siteSecurityHeaders,
  HSTS,
  API_CSP,
  SITE_CSP,
  PERMISSIONS_POLICY,
  originIsAllowed,
  readBody,
  sendJson,
  sendHtml,
  clientIp,
};
