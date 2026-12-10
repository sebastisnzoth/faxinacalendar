'use strict';

/* Sesiones de la aplicación de reservas de Bertha.
 *
 * El secreto `BERTHA_RESERVATION_KEY` sólo se usa para INICIAR una sesión. La
 * sesión es un token aleatorio (cookie HttpOnly/Secure/SameSite=None) del que
 * la base guarda el HMAC con el pepper de sesión, igual que las sesiones
 * administrativas. Nada de esto reutiliza la cuenta administradora: tabla,
 * cookie y rutas propias, y el código de Bertha nunca autentica en /api/admin.
 *
 * Revocable: `revoked_at` (por id o todas) desde la administración o la CLI.
 */

const config = require('./config');
const repo = require('./repo');
const { withDb } = require('./db');
const { HttpError, clientIp } = require('./http');
const {
  randomToken,
  sessionTokenHash,
  safeEqual,
  hashIp,
} = require('./security');

const COOKIE_NAME = 'bertha_session';
const SESSION_HOURS = 12;
const MAX_FAILED = 3;
const WINDOW_MINUTES = 15;

/* La migración 008 es la fuente de verdad; este CREATE IF NOT EXISTS permite
 * que la función serverless arranque en Neon antes de que el operador aplique
 * la migración desde su entorno (el sandbox/CI no alcanzan su TLS). Idempotente
 * y sin relajar permisos: RLS activada, sin políticas, sin GRANTs. */
const ENSURE_SQL = `
CREATE TABLE IF NOT EXISTS public.bertha_sessions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT bertha_sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT bertha_sessions_expires_check CHECK (expires_at > created_at)
);
ALTER TABLE public.bertha_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_requests ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'admin';
ALTER TABLE public.service_requests ADD COLUMN IF NOT EXISTS suggested_employee_ids integer[];
CREATE INDEX IF NOT EXISTS bertha_sessions_token_hash_idx ON public.bertha_sessions (token_hash);
CREATE INDEX IF NOT EXISTS bertha_sessions_active_idx ON public.bertha_sessions (created_at DESC) WHERE revoked_at IS NULL;
`;

let ensured = false;
async function ensureSchema() {
  if (ensured) return;
  await withDb((client) => client.query(ENSURE_SQL));
  ensured = true;
}

function keyConfigured() {
  return String(process.env.BERTHA_RESERVATION_KEY || '').length >= 32;
}

function verifyKey(supplied) {
  const expected = String(process.env.BERTHA_RESERVATION_KEY || '');
  if (expected.length < 32) return false;
  return safeEqual(String(supplied ?? ''), expected);
}

function parseCookie(req) {
  const header = String(req.headers.cookie || '');
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) return part.slice(idx + 1).trim();
  }
  return null;
}

function cookieFor(token, expiresAt) {
  const maxAge = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000));
  return [
    `${COOKIE_NAME}=${token}`,
    'Path=/api/reservas',
    'HttpOnly',
    'Secure',
    'SameSite=None',
    `Max-Age=${maxAge}`,
  ].join('; ');
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/api/reservas; HttpOnly; Secure; SameSite=None; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

async function deniedAttempts(ipHash) {
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT count(*)::int AS n FROM public.login_attempts
        WHERE username = 'bertha' AND success = false AND ip_hash = $1
          AND created_at > now() - make_interval(mins => $2)`,
      [ipHash, WINDOW_MINUTES],
    );
    return res.rows[0].n;
  });
}

async function startSession(req, key) {
  await ensureSchema();
  const ipHash = hashIp(clientIp(req));
  if (!keyConfigured()) throw new HttpError(503, 'Envio direto ainda não configurado.');
  const failures = await deniedAttempts(ipHash);
  if (failures >= MAX_FAILED) {
    throw new HttpError(429, 'Muitas tentativas. Tente novamente em 15 minutos.');
  }
  if (!verifyKey(key)) {
    await withDb((client) => client.query(
      "INSERT INTO public.login_attempts (username, ip_hash, success) VALUES ('bertha', $1, false)",
      [ipHash],
    ));
    await withDb((client) => repo.logAction(client, {
      actor: 'bertha',
      action: 'bertha.session.denied',
      entity: 'bertha_session',
      entity_id: '',
      detail: { ip_hash: ipHash },
    }));
    throw new HttpError(401, 'Código de acesso inválido.');
  }
  const token = randomToken(32);
  const tokenHash = sessionTokenHash(token);
  const session = await withDb(async (client) => {
    const res = await client.query(
      `INSERT INTO public.bertha_sessions (token_hash, expires_at)
        VALUES ($1, now() + make_interval(hours => $2))
        RETURNING id, created_at, expires_at`,
      [tokenHash, SESSION_HOURS],
    );
    await client.query(
      "INSERT INTO public.login_attempts (username, ip_hash, success) VALUES ('bertha', $1, true)",
      [ipHash],
    );
    await repo.logAction(client, {
      actor: 'bertha',
      action: 'bertha.session.start',
      entity: 'bertha_session',
      entity_id: String(res.rows[0].id),
      detail: { ip_hash: ipHash, expires_at: res.rows[0].expires_at },
    });
    return res.rows[0];
  });
  return { token, cookie: cookieFor(token, session.expires_at), session };
}

async function currentSession(req) {
  await ensureSchema();
  const token = parseCookie(req);
  if (!token) return null;
  const tokenHash = sessionTokenHash(token);
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT id, created_at, expires_at, last_used_at FROM public.bertha_sessions
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [tokenHash],
    );
    if (!res.rows.length) return null;
    await client.query(
      'UPDATE public.bertha_sessions SET last_used_at = now() WHERE id = $1',
      [res.rows[0].id],
    );
    return res.rows[0];
  });
}

async function logout(req) {
  await ensureSchema();
  const token = parseCookie(req);
  if (!token) return { revoked: false };
  const tokenHash = sessionTokenHash(token);
  const revoked = await withDb(async (client) => {
    const res = await client.query(
      'UPDATE public.bertha_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING id',
      [tokenHash],
    );
    if (res.rows.length) {
      await repo.logAction(client, {
        actor: 'bertha',
        action: 'bertha.session.revoke',
        entity: 'bertha_session',
        entity_id: String(res.rows[0].id),
        detail: { by: 'owner-cookie' },
      });
    }
    return res.rows.length > 0;
  });
  return { revoked };
}

async function listSessions() {
  await ensureSchema();
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT id, created_at, expires_at, last_used_at, revoked_at,
              (revoked_at IS NULL AND expires_at > now()) AS active
        FROM public.bertha_sessions ORDER BY created_at DESC LIMIT 50`,
    );
    return res.rows;
  });
}

async function revokeSession(id, actor = 'admin') {
  await ensureSchema();
  return withDb(async (client) => {
    const res = await client.query(
      'UPDATE public.bertha_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id',
      [Number(id)],
    );
    if (res.rows.length) {
      await repo.logAction(client, {
        actor,
        action: 'bertha.session.revoke',
        entity: 'bertha_session',
        entity_id: String(res.rows[0].id),
        detail: { by: actor },
      });
    }
    return res.rows.length > 0;
  });
}

/* Autenticación de POST /api/reservas: o la claveBearer (integraciones) o una
 * sesión vigente CON la cabecera CSRF (los navegadores la envían porque la
 * página la añade; un sitio tercero no puede añadirla sin permiso CORS). */
async function authorizeReservation(req) {
  const authorization = String(req.headers.authorization || '');
  if (authorization.startsWith('Bearer ')) {
    if (!keyConfigured()) throw new HttpError(503, 'Envio direto ainda não configurado.');
    if (!verifyKey(authorization.slice('Bearer '.length))) {
      throw new HttpError(401, 'Código de acesso inválido.');
    }
    return { via: 'key' };
  }
  const session = await currentSession(req);
  if (!session) throw new HttpError(401, 'Sessão expirada. Informe o código novamente.');
  const csrf = String(req.headers['x-requested-with'] || '');
  if (csrf !== 'XMLHttpRequest') {
    throw new HttpError(403, 'Confirmação de origem ausente.');
  }
  return { via: 'session', session };
}

module.exports = {
  COOKIE_NAME,
  SESSION_HOURS,
  ensureSchema,
  keyConfigured,
  verifyKey,
  startSession,
  currentSession,
  logout,
  listSessions,
  revokeSession,
  authorizeReservation,
  cookieFor,
  clearCookie,
};
