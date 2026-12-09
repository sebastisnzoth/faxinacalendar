'use strict';

const crypto = require('node:crypto');
const config = require('./config');
const repo = require('./repo');
const { HttpError, clientIp } = require('./http');
const {
  randomToken,
  hashPassword,
  verifyPassword,
  sessionTokenHash,
  safeEqual,
  hashIp,
  passwordProblem,
} = require('./security');

const TOKEN_RE = /^[A-Za-z0-9_-]{16,200}$/;

function extractToken(req) {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    if (TOKEN_RE.test(token)) return token;
  }
  const cookie = req.headers.cookie;
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const [rawKey, ...rest] = part.trim().split('=');
      if (rawKey === config.cookieName) {
        const value = decodeURIComponent(rest.join('='));
        if (TOKEN_RE.test(value)) return value;
      }
    }
  }
  return null;
}

async function currentSession(req) {
  const token = extractToken(req);
  if (!token) return null;
  if (!config.sessionPepper) throw new HttpError(500, 'SESSION_PEPPER não configurado.');
  const session = await repo.resolveSession(sessionTokenHash(token));
  if (!session) return null;
  return { ...session, token };
}

async function requireAdmin(req) {
  const session = await currentSession(req);
  if (!session) throw new HttpError(401, 'Sessão inválida ou expirada. Entre novamente.');
  return session;
}

async function login({ username, password }, req) {
  const ipHash = hashIp(clientIp(req));
  const attemptedUser = String(username || '').trim().toLowerCase();

  if (!config.databaseUrl) throw new HttpError(500, 'Banco de dados não configurado.');

  const ipFailures = await repo.countRecentIpAttempts(ipHash, config.ipWindowMinutes);
  if (ipFailures >= config.ipMaxAttempts) {
    throw new HttpError(429, 'Muitas tentativas a partir desta rede. Aguarde e tente novamente.', {
      retry_after_minutes: config.ipWindowMinutes,
    });
  }

  const admin = await repo.getAdminByUsername(attemptedUser);
  const now = Date.now();

  if (admin?.locked_until && new Date(admin.locked_until).getTime() > now) {
    const minutes = Math.ceil((new Date(admin.locked_until).getTime() - now) / 60000);
    throw new HttpError(423, `Conta temporariamente bloqueada por tentativas inválidas. Tente em ${minutes} minuto(s).`, {
      locked_until: admin.locked_until,
    });
  }

  const credentialsOk =
    Boolean(admin) &&
    Boolean(admin.password_hash) &&
    safeEqual(attemptedUser, String(admin.username).toLowerCase()) &&
    verifyPassword(password, admin.password_hash);

  if (!credentialsOk) {
    if (admin) {
      const failures = Number(admin.failed_attempts || 0) + 1;
      const lockUntil =
        failures >= config.maxFailedLogins
          ? new Date(now + config.lockoutMinutes * 60000).toISOString()
          : null;
      const updated = await repo.registerLoginFailure({ username: admin.username, ipHash, lockUntil });
      if (lockUntil) {
        throw new HttpError(423, `Conta bloqueada por ${config.lockoutMinutes} minutos após ${failures} tentativas inválidas.`, {
          locked_until: lockUntil,
          failed_attempts: updated?.failed_attempts ?? failures,
        });
      }
      throw new HttpError(401, 'Usuário ou senha incorretos.', {
        remaining_attempts: Math.max(config.maxFailedLogins - failures, 0),
      });
    }
    // Usuário inexistente: registra a tentativa sem revelar qual campo falhou.
    await repo.registerLoginFailure({ username: attemptedUser.slice(0, 64), ipHash, lockUntil: null });
    throw new HttpError(401, 'Usuário ou senha incorretos.');
  }

  if (!admin.activated_at) {
    throw new HttpError(403, 'Conta administrativa ainda não ativada.');
  }

  const token = randomToken(32);
  const expiresAt = new Date(now + config.sessionTtlMinutes * 60000).toISOString();
  const session = await repo.createSession({
    adminUserId: Number(admin.id),
    tokenHash: sessionTokenHash(token),
    expiresAt,
    userAgent: req.headers['user-agent'] || '',
    ipHash,
  });
  await repo.registerLoginSuccess({ adminUserId: Number(admin.id), username: admin.username, ipHash });

  return {
    token,
    session_id: session.id,
    username: admin.username,
    expires_at: session.expires_at,
    cookie: buildCookie(token, expiresAt),
  };
}

function buildCookie(token, expiresAt) {
  const parts = [
    `${config.cookieName}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  return parts.join('; ');
}

function clearCookie() {
  return `${config.cookieName}=; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function bootstrapExpired() {
  if (!config.bootstrapExpiresAt) return false;
  const expiry = new Date(config.bootstrapExpiresAt).getTime();
  if (!Number.isFinite(expiry)) return false;
  return expiry < Date.now();
}

async function bootstrap({ token, password }) {
  if (!config.bootstrapToken) {
    throw new HttpError(500, 'ADMIN_BOOTSTRAP_TOKEN não configurado no ambiente.');
  }
  if (bootstrapExpired()) {
    throw new HttpError(403, 'O token de ativação expirou. Solicite a emissão de um novo token ao operador do sistema.', {
      expired_at: config.bootstrapExpiresAt,
    });
  }
  if (!safeEqual(String(token || ''), config.bootstrapToken)) {
    throw new HttpError(403, 'Token de ativação inválido.');
  }
  const problem = passwordProblem(password);
  if (problem) throw new HttpError(422, problem, { field: 'password' });

  const admin = await repo.getAdminByUsername(config.adminUser);
  if (!admin) throw new HttpError(404, 'Conta administrativa não encontrada.');
  /*
   * Un token de activación NUNCA sobrescribe una contraseña ya definida.
   * `adminStatus()` anuncia `bootstrap_available: false` en cuanto existe password_hash;
   * la activación debe ser coherente con eso. Antes se exigía además `bootstrap_used_at`,
   * así que una cuenta aprovisionada por otra vía (por ejemplo la cuenta temporal de una
   * base de pruebas aislada) aceptaba el token y cambiaba su contraseña en silencio —
   * detectado por la suíte s2_auth_b sobre la base efímera el 2026-12-09.
   * El cambio de contraseña legítimo es /api/auth/password, con sesión.
   */
  if (admin.password_hash) {
    throw new HttpError(409, 'A senha já foi definida. Use a troca de senha estando autenticado.', {
      already_activated: true,
      bootstrap_used_at: admin.bootstrap_used_at || null,
    });
  }
  await repo.bootstrapAdmin({ username: config.adminUser, passwordHash: hashPassword(password) });
  return { username: config.adminUser, activated: true };
}

async function changePassword(req, { current_password, new_password }) {
  const session = await requireAdmin(req);
  const admin = await repo.getAdminByUsername(session.username);
  if (!admin) throw new HttpError(404, 'Conta administrativa não encontrada.');
  if (!verifyPassword(current_password, admin.password_hash)) {
    throw new HttpError(401, 'Senha atual incorreta.');
  }
  const problem = passwordProblem(new_password);
  if (problem) throw new HttpError(422, problem, { field: 'new_password' });
  if (String(current_password) === String(new_password)) {
    throw new HttpError(422, 'A nova senha deve ser diferente da atual.', { field: 'new_password' });
  }
  await repo.updateAdminPassword({ username: admin.username, passwordHash: hashPassword(new_password) });
  return { username: admin.username, updated: true, sessions_revoked: true };
}

async function adminStatus() {
  const admin = await repo.getAdminByUsername(config.adminUser);
  return {
    username: config.adminUser,
    activated: Boolean(admin?.password_hash),
    activated_at: admin?.activated_at || null,
    locked_until: admin?.locked_until && new Date(admin.locked_until).getTime() > Date.now() ? admin.locked_until : null,
    bootstrap_available: Boolean(config.bootstrapToken) && !admin?.password_hash && !bootstrapExpired(),
    bootstrap_expires_at: config.bootstrapExpiresAt || null,
  };
}

module.exports = {
  bootstrapExpired,
  extractToken,
  currentSession,
  requireAdmin,
  login,
  logout: async (req) => {
    const session = await currentSession(req);
    if (!session) return { logged_out: false };
    await repo.revokeSession(session.id);
    return { logged_out: true };
  },
  changePassword,
  bootstrap,
  adminStatus,
  buildCookie,
  clearCookie,
  hashPassword,
  verifyPassword,
  crypto,
};
