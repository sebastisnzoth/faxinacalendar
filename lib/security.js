'use strict';

const crypto = require('node:crypto');
const config = require('./config');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .scryptSync(String(password), salt, SCRYPT_PARAMS.keylen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      maxmem: 256 * 1024 * 1024,
    })
    .toString('hex');
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt}$${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, expected] = parts;
  try {
    const derived = crypto.scryptSync(String(password), salt, Buffer.from(expected, 'hex').length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 256 * 1024 * 1024,
    });
    return crypto.timingSafeEqual(derived, Buffer.from(expected, 'hex'));
  } catch (_) {
    return false;
  }
}

// El token de sesión nunca se guarda en claro: se almacena HMAC(token, pepper).
function sessionTokenHash(token) {
  return crypto
    .createHmac('sha256', config.sessionPepper || 'faxina-sem-pepper')
    .update(String(token))
    .digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  if (bufA.length !== bufB.length) {
    // Comparación de longitud fija para no revelar tamaño por tiempo.
    crypto.timingSafeEqual(crypto.createHash('sha256').update(bufA).digest(), crypto.createHash('sha256').update(bufB).digest());
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashIp(ip) {
  return crypto
    .createHmac('sha256', config.sessionPepper || 'faxina-sem-pepper')
    .update(`ip:${String(ip || '')}`)
    .digest('hex')
    .slice(0, 32);
}

function passwordProblem(password) {
  const value = String(password ?? '');
  if (value.length < 10) return 'A senha deve ter pelo menos 10 caracteres.';
  if (value.length > 200) return 'A senha deve ter no máximo 200 caracteres.';
  if (!/[A-Za-z]/.test(value)) return 'A senha deve conter letras.';
  if (!/[0-9]/.test(value)) return 'A senha deve conter números.';
  if (/\s/.test(value)) return 'A senha não pode conter espaços.';
  const lower = value.toLowerCase();
  const weak = ['faxinacalendar', 'adminfaxina', 'password', '1234567890', 'qwerty'];
  if (weak.some((w) => lower === w || lower.includes(w))) return 'A senha é fraca demais; escolha outra.';
  return null;
}

module.exports = {
  randomToken,
  hashPassword,
  verifyPassword,
  sessionTokenHash,
  safeEqual,
  hashIp,
  passwordProblem,
};
