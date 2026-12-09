'use strict';

// Configuración central de la API. Todo secreto proviene del entorno
// (Vercel: proyecto faxinacalendar-backend). Nada de esto va al repositorio.

function list(value, fallback = []) {
  if (!value) return fallback;
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const ADMIN_USER = (process.env.ADMIN_USER || 'adminfaxina').trim();

const config = {
  env: process.env.NODE_ENV || 'development',
  isVercel: process.env.VERCEL === '1',
  databaseUrl: process.env.DATABASE_URL || '',
  adminUser: ADMIN_USER,
  bootstrapToken: process.env.ADMIN_BOOTSTRAP_TOKEN || '',
  bootstrapExpiresAt: process.env.ADMIN_BOOTSTRAP_EXPIRES_AT || '',
  sessionPepper: process.env.SESSION_PEPPER || '',
  maintenanceSecret: process.env.MAINTENANCE_SECRET || '',
  allowedOrigins: list(process.env.ALLOWED_ORIGINS, [
    'https://sebastisnzoth.github.io',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]),
  sessionTtlMinutes: num(process.env.SESSION_TTL_MINUTES, 480), // 8 h
  sessionRefreshBelowMinutes: num(process.env.SESSION_REFRESH_BELOW_MINUTES, 120),
  maxFailedLogins: num(process.env.MAX_FAILED_LOGINS, 5),
  lockoutMinutes: num(process.env.LOCKOUT_MINUTES, 15),
  ipWindowMinutes: num(process.env.IP_WINDOW_MINUTES, 15),
  ipMaxAttempts: num(process.env.IP_MAX_ATTEMPTS, 12),
  timezone: process.env.APP_TIMEZONE || 'America/Sao_Paulo',
  locale: process.env.APP_LOCALE || 'pt-BR',
  cookieName: 'faxina_session',
};

config.hasSecrets = Boolean(
  config.databaseUrl && config.sessionPepper,
);

config.missing = [
  ['DATABASE_URL', config.databaseUrl],
  ['SESSION_PEPPER', config.sessionPepper],
  ['ADMIN_BOOTSTRAP_TOKEN', config.bootstrapToken],
  ['MAINTENANCE_SECRET', config.maintenanceSecret],
]
  .filter(([, value]) => !value)
  .map(([key]) => key);

module.exports = config;
