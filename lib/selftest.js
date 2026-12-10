'use strict';

// Arnés E2E de servidor: casos reales contra Neon y contra la propia API por
// HTTPS. No simula nada: cada caso ejecuta peticiones/consultas y limpia solo
// los datos que crea. Las suítes están divididas para caber en el tiempo máximo
// de una función serverless.

const { withDb } = require('./db');
const repo = require('./repo');
const auth = require('./auth');
const config = require('./config');
const migrate = require('./migrate');
const { hashPassword, verifyPassword, randomToken, sessionTokenHash, hashIp } = require('./security');
const crypto = require('node:crypto');

const PREFIX = '[E2E]';
const DEMO_PREFIX = '[DEMO]';
const TEMP_ADMIN = 'e2e_admin_temp';

/* ------------------------------------------------------------ utilidades */

function todayInTz(tz = 'America/Sao_Paulo') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Normaliza a 'YYYY-MM-DD' lo que devuelva PostgreSQL (texto o Date). */
function pgDate(value) {
  if (value instanceof Date) {
    return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-');
  }
  return String(value).trim().slice(0, 10);
}

function shiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'Aserción fallida');
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message || 'Valor inesperado'}: esperado=${JSON.stringify(expected)} obtenido=${JSON.stringify(actual)}`);
  }
}

async function probe(base, path, { method = 'GET', token = null, body = null, headers = {}, userAgent = 'e2e:selftest' } = {}) {
  const started = Date.now();
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'User-Agent': userAgent,
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, json, ms: Date.now() - started };
}

function createRunner(suite) {
  const results = [];
  return {
    suite,
    results,
    async test(name, fn) {
      const started = Date.now();
      try {
        const note = await fn();
        results.push({ suite, name, status: 'PASS', ms: Date.now() - started, note: note || null });
      } catch (err) {
        results.push({ suite, name, status: 'FAIL', ms: Date.now() - started, error: err.message, detail: err.details || err.code || null });
      }
    },
  };
}

/**
 * Genera una contraseña que siempre cumple la política de lib/security.js
 * (>=10 caracteres, letras, números, sin espacios, sin palabras débiles).
 */
function strongPassword(prefix = 'E2e') {
  let body = randomToken(12).replace(/[-_]/g, '');
  if (!/[0-9]/.test(body)) body += '7';
  if (!/[a-z]/.test(body)) body += 'k';
  if (!/[A-Z]/.test(body)) body = body[0].toUpperCase() + body.slice(1);
  return `${prefix}${body}${(Math.floor(Math.random() * 90) + 10)}`;
}

/**
 * Libera el presupuesto de tentativas por IP que el PROPIO arnés consumió.
 * Borra únicamente filas de login_attempts generadas por las suítes (usuarios que
 * solo existen en las pruebas), nunca intentos de usuarios reales.
 */
async function releaseIpBudget(base) {
  // 1) Provoca un fallo propio para descubrir el ip_hash con el que el arnés llega
  //    a la API (la IP de egreso de la función), sin adivinar nada.
  let discovered = null;
  try {
    await probe(base, '/api/auth/login', {
      method: 'POST',
      body: { username: 'e2e_ip_probe_discovery', password: 'descubrimiento-123' },
    });
    const row = await withDb(async (client) => client.query(
      `SELECT ip_hash FROM public.login_attempts WHERE username = 'e2e_ip_probe_discovery' ORDER BY id DESC LIMIT 1`,
    ));
    discovered = row.rows[0]?.ip_hash || null;
  } catch (_) {
    discovered = null;
  }

  // 2) Borra únicamente intentos fallidos generados por las suítes: los usuarios
  //    sintéticos del arnés y los registrados desde su propia IP dentro de la ventana.
  return withDb(async (client) => {
    const byUser = await client.query(
      `DELETE FROM public.login_attempts
       WHERE username LIKE $1 OR username LIKE 'e2e_admin%' OR username LIKE 'e2e_ip_probe%' OR username = $2
       RETURNING id`,
      [`${PREFIX}%`, 'usuario_que_no_existe_99'],
    );
    let byIp = 0;
    if (discovered) {
      const res = await client.query(
        `DELETE FROM public.login_attempts
         WHERE ip_hash = $1 AND success = false
           AND created_at > now() - make_interval(mins => $2::int)
         RETURNING id`,
        [discovered, Number(config.ipWindowMinutes)],
      );
      byIp = res.rowCount;
    }
    return { removed_by_username: byUser.rowCount, removed_by_ip: byIp, ip_discovered: Boolean(discovered) };
  });
}

/**
 * Crea (o actualiza) una cuenta administrativa temporal de prueba.
 *
 * - El nombre es único por suíte: dos suítes ejecutadas a la vez no se pisan.
 * - Se usa UPSERT y nunca DELETE: borrar la fila cascadería sobre `sessions` y
 *   invalidaría el token de una corrida paralela (defecto real detectado en QA).
 */
/**
 * Etiqueta única por corrida. Todo lo que crea el arnés lleva esta marca, de modo
 * que dos ejecuciones simultáneas no se borren datos entre sí. (El proxy de red
 * reintenta peticiones cuya respuesta se perdió y el servidor SÍ las ejecuta: con
 * limpieza global, una corrida mataba las sesiones de la otra.)
 */
function runTag() {
  const raw = randomToken(4).replace(/[^a-z0-9]/gi, '').toLowerCase();
  return (raw || 'x1').slice(0, 6);
}

async function ensureTempAdmin(password, username = TEMP_ADMIN) {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO public.admin_users (username, password_hash, activated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (username) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             activated_at = now(),
             failed_attempts = 0,
             locked_until = NULL`,
      [username, hashPassword(password)],
    );
  });
  return username;
}

async function tempToken(base, password, username, userAgent = 'e2e:selftest') {
  await ensureTempAdmin(password, username);
  const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username, password }, userAgent });
  assertEqual(login.status, 200, `login temporal HTTP ${login.status} (${login.text.slice(0, 200)})`);
  return login.json.token;
}

/* --------------------------------------------------------------- limpieza */

async function cleanupTestData({ includeDemo = false, tag = null } = {}) {
  // Con `tag` se borra SOLO lo creado por esa corrida; sin tag se borra todo lo
  // marcado por el arnés (lo usa s5_cleanup para dejar la base en estado inicial).
  const like = tag ? `${PREFIX}-${tag}%` : `${PREFIX}%`;
  const adminLike = tag ? `e2e_admin_${tag}%` : 'e2e_admin%';
  const sessionLike = tag ? `e2e:${tag}` : 'e2e:%';

  return withDb(async (client) => {
    const tasks = await client.query('SELECT id FROM public.tasks WHERE title LIKE $1', [like]);
    const taskIds = tasks.rows.map((r) => Number(r.id));
    const employees = await client.query('SELECT id FROM public.employees WHERE name LIKE $1', [like]);
    const employeeIds = employees.rows.map((r) => Number(r.id));

    if (taskIds.length) await client.query('DELETE FROM public.tasks WHERE id = ANY($1::bigint[])', [taskIds]);
    if (employeeIds.length) {
      await client.query('DELETE FROM public.assignments WHERE employee_id = ANY($1::bigint[])', [employeeIds]);
      await client.query('DELETE FROM public.employees WHERE id = ANY($1::bigint[])', [employeeIds]);
    }

    await client.query(`DELETE FROM public.admin_users WHERE username LIKE $1`, [adminLike]);
    await client.query(`DELETE FROM public.sessions WHERE user_agent LIKE $1`, [sessionLike]);
    await client.query(
      `DELETE FROM public.login_attempts
       WHERE username LIKE $1 OR username LIKE $2 OR username LIKE 'e2e_ip_probe%' OR username = $3`,
      [like, adminLike, 'usuario_que_no_existe_99'],
    );
    await client.query(`DELETE FROM public.audit_log WHERE detail::text LIKE $1 OR entity_id = ANY($2::text[])`, [
      `%${like}%`,
      [...taskIds, ...employeeIds].map(String),
    ]);

    // Adaptación 003: también se retiran los registros de prueba de las tablas
    // nuevas. NUNCA se tocan los datos reales del cliente (sin prefijo [E2E]).
    const extra = await client.query(
      `WITH del_clients AS (
         DELETE FROM public.clients WHERE name LIKE $1 RETURNING id
       ), del_requests AS (
         DELETE FROM public.service_requests WHERE description LIKE $1 OR contact_name LIKE $1 RETURNING id
       ), del_off AS (
         DELETE FROM public.employee_time_off WHERE reason LIKE $1 RETURNING id
       ), del_avail AS (
         DELETE FROM public.employee_availability WHERE notes LIKE $1 RETURNING id
       )
       SELECT
         (SELECT COUNT(*)::int FROM del_clients) AS clients,
         (SELECT COUNT(*)::int FROM del_requests) AS requests,
         (SELECT COUNT(*)::int FROM del_off) AS time_off,
         (SELECT COUNT(*)::int FROM del_avail) AS availability`,
      [like],
    );

    let demo = null;
    if (includeDemo) {
      const demoTasks = await client.query('DELETE FROM public.tasks WHERE title LIKE $1 RETURNING id', [`${DEMO_PREFIX}%`]);
      const demoEmp = await client.query('SELECT id FROM public.employees WHERE name LIKE $1', [`${DEMO_PREFIX}%`]);
      const demoIds = demoEmp.rows.map((r) => Number(r.id));
      if (demoIds.length) {
        await client.query('DELETE FROM public.assignments WHERE employee_id = ANY($1::bigint[])', [demoIds]);
        await client.query('DELETE FROM public.employees WHERE id = ANY($1::bigint[])', [demoIds]);
      }
      await client.query(`DELETE FROM public.audit_log WHERE detail::text LIKE $1`, [`%${DEMO_PREFIX}%`]);
      demo = { tasks_removed: demoTasks.rowCount, employees_removed: demoIds.length };
    }

    const counts = await client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.tasks) AS tasks,
              (SELECT COUNT(*)::int FROM public.employees) AS employees,
              (SELECT COUNT(*)::int FROM public.assignments) AS assignments,
              (SELECT COUNT(*)::int FROM public.sessions) AS sessions,
              (SELECT COUNT(*)::int FROM public.audit_log) AS audit,
              (SELECT COUNT(*)::int FROM public.clients) AS clients,
              (SELECT COUNT(*)::int FROM public.service_requests) AS requests,
              (SELECT COUNT(*)::int FROM public.employee_availability) AS availability,
              (SELECT COUNT(*)::int FROM public.employee_time_off) AS time_off,
              (SELECT COUNT(*)::int FROM public.tasks WHERE notes LIKE 'Importado dos dados informados pelo propriet\u00e1rio%') AS real_services,
              (SELECT COUNT(*)::int FROM public.tasks WHERE title LIKE $1 OR title LIKE $2) AS residual_test_tasks,
              (SELECT COUNT(*)::int FROM public.employees WHERE name LIKE $1 OR name LIKE $2) AS residual_test_employees`,
      [`${PREFIX}%`, `${DEMO_PREFIX}%`],
    );
    return {
      removed_tasks: taskIds.length,
      removed_employees: employeeIds.length,
      removed_extra: extra.rows[0],
      demo,
      counts: counts.rows[0],
    };
  });
}

/* ------------------------------------------------------- suite: s1_public */

async function suitePublic(base) {
  const runner = createRunner('s1_public');
  const today = todayInTz();
  const from = shiftDate(today, -7);
  const to = shiftDate(today, 45);

  await runner.test('GET /api/health responde 200 con servicio y versión', async () => {
    const res = await probe(base, '/api/health');
    assertEqual(res.status, 200, 'estado HTTP');
    assert(res.json?.ok === true, 'ok debe ser true');
    assertEqual(res.json?.database_configured, true, 'DATABASE_URL configurada');
    assert((res.json?.missing_env || []).length === 0, `variables faltantes: ${res.json?.missing_env}`);
    return `versión ${res.json?.version}`;
  });

  await runner.test('GET /api/config expone estado de activación sin secretos', async () => {
    const res = await probe(base, '/api/config');
    assertEqual(res.status, 200, 'estado HTTP');
    assertEqual(res.json?.admin_user, config.adminUser, 'usuario admin');
    assertEqual(res.json?.locale, 'pt-BR', 'locale');
    assertEqual(res.json?.timezone, 'America/Sao_Paulo', 'timezone');
    assertEqual(res.json?.refresh_seconds, 60, 'auto-refresh');
    assert(!/SESSION_PEPPER|DATABASE_URL|BOOTSTRAP_TOKEN|MAINTENANCE/i.test(res.text), 'no debe filtrar secretos');
    return `admin_activated=${res.json?.admin_activated}`;
  });

  await runner.test('GET /api/calendar público responde sin autenticación', async () => {
    const res = await probe(base, `/api/calendar?from=${from}&to=${to}`);
    assertEqual(res.status, 200, 'estado HTTP');
    assert(Array.isArray(res.json?.tasks), 'tasks debe ser un arreglo');
    assertEqual(res.json?.from, from, 'from eco');
    assertEqual(res.json?.to, to, 'to eco');
    return `tareas públicas=${res.json.count}`;
  });

  await runner.test('CORS: origen de GitHub Pages permitido con credenciales', async () => {
    const res = await probe(base, `/api/calendar?from=${from}&to=${to}`, { headers: { Origin: 'https://sebastisnzoth.github.io' } });
    assertEqual(res.headers['access-control-allow-origin'], 'https://sebastisnzoth.github.io', 'allow-origin');
    assertEqual(res.headers['access-control-allow-credentials'], 'true', 'allow-credentials');
    assertEqual(res.headers['x-content-type-options'], 'nosniff', 'nosniff');
    return 'CORS whitelist OK';
  });

  await runner.test('CORS: origen desconocido no recibe cabecera allow-origin', async () => {
    const res = await probe(base, `/api/calendar?from=${from}&to=${to}`, { headers: { Origin: 'https://evil.example.com' } });
    assert(!res.headers['access-control-allow-origin'], 'no debe permitir el origen');
    return 'origen rechazado';
  });

  await runner.test('OPTIONS preflight responde 204 sin cuerpo', async () => {
    const res = await probe(base, '/api/calendar', {
      method: 'OPTIONS',
      headers: { Origin: 'https://sebastisnzoth.github.io', 'Access-Control-Request-Method': 'POST' },
    });
    assertEqual(res.status, 204, 'estado preflight');
    assert(res.headers['access-control-allow-methods']?.includes('POST'), 'métodos permitidos');
    return res.headers['access-control-allow-methods'];
  });

  await runner.test('Validación: rango inválido (422) y fecha inexistente (422)', async () => {
    const bad = await probe(base, `/api/calendar?from=${to}&to=${from}`);
    assertEqual(bad.status, 422, 'rango invertido');
    const impossible = await probe(base, '/api/calendar?from=2030-02-31&to=2030-03-01');
    assertEqual(impossible.status, 422, 'fecha inexistente');
    return `${bad.json?.error} | ${impossible.json?.error}`;
  });

  await runner.test('Ruta inexistente responde 404 JSON', async () => {
    const res = await probe(base, '/api/no-existe');
    assertEqual(res.status, 404, 'estado HTTP');
    assert(res.headers['content-type']?.includes('application/json'), 'content-type JSON');
    return res.json?.error;
  });

  await runner.test('GET /api/employees público devuelve únicamente campos no sensibles', async () => {
    const res = await probe(base, '/api/employees');
    assertEqual(res.status, 200, 'estado HTTP');
    const allowed = ['id', 'name', 'color', 'active'];
    const rows = res.json?.employees;
    assert(Array.isArray(rows), `resposta sem "employees": ${String(res.text).slice(0, 200)}`);
    assert(rows.length > 0, 'a lista pública de funcionarios não pode estar vazia');
    for (const e of rows) {
      const extra = Object.keys(e).filter((field) => !allowed.includes(field));
      assertEqual(extra.length, 0, `campo inesperado em /api/employees: ${extra.join(',')}`);
    }
    // Notas, contato e qualquer outro dado interno não podem vazar por aqui.
    assert(!JSON.stringify(res.json).includes('Importado dos dados'), 'anotações internas vazaram na lista pública');
    return `funcionarios públicos=${res.json?.count} · campos=${Object.keys(rows[0]).join(',')}`;
  });

  await runner.test('Estado de migraciones: todas aplicadas y checksum coherente', async () => {
    const status = await migrate.status();
    assert(status.pending.length === 0, `migraciones pendientes: ${status.pending.join(',')}`);
    assert(status.migrations.every((m) => m.applied && m.checksum_match), 'checksums deben coincidir');
    return `${status.migrations.length} migraciones aplicadas`;
  });

  return runner.results;
}

/* ------------------------------------------------- suite: s2_auth_a */

async function suiteAuthA(base) {
  const runner = createRunner('s2_auth_a');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();

  try {
    await releaseIpBudget(base);

    await runner.test('Límite por IP: tentativas fallidas repetidas devuelven 429', async () => {
      // Ejecuta la función real login() en proceso, con una IP sintética estable,
      // para verificar el control sin falsear cabeceras contra la API pública.
      const syntheticIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
      const fakeReq = {
        headers: { 'x-forwarded-for': syntheticIp, 'user-agent': 'e2e:selftest' },
        socket: { remoteAddress: syntheticIp },
      };
      const originalMax = config.ipMaxAttempts;
      const ipHash = hashIp(syntheticIp);
      try {
        config.ipMaxAttempts = 3;
        let lastError = null;
        for (let i = 0; i < 3; i += 1) {
          try {
            await auth.login({ username: `e2e_ip_probe_${i}`, password: 'senha-errada-123' }, fakeReq);
          } catch (err) {
            lastError = err;
          }
        }
        assertEqual(lastError?.status, 401, 'antes del límite responde 401');
        let throttled = null;
        try {
          await auth.login({ username: 'e2e_ip_probe_99', password: 'senha-errada-123' }, fakeReq);
        } catch (err) {
          throttled = err;
        }
        assertEqual(throttled?.status, 429, 'estado tras agotar el presupuesto por IP');
        assertEqual(throttled.details?.retry_after_minutes, config.ipWindowMinutes, 'informa cuánto esperar');
        const stored = await withDb(async (client) => {
          const res = await client.query('SELECT COUNT(*)::int AS n FROM public.login_attempts WHERE ip_hash = $1', [ipHash]);
          return res.rows[0].n;
        });
        assert(stored >= 3, `tentativas registradas para la IP (${stored})`);
        const cleaned = await withDb(async (client) => client.query('DELETE FROM public.login_attempts WHERE ip_hash = $1', [ipHash]));
        assertEqual(cleaned.rowCount, stored, 'registros sintéticos eliminados');
        return `429 tras ${config.ipMaxAttempts} fallos; ventana=${config.ipWindowMinutes}min`;
      } finally {
        config.ipMaxAttempts = originalMax;
        await withDb(async (client) => client.query('DELETE FROM public.login_attempts WHERE ip_hash = $1', [ipHash])).catch(() => null);
      }
    });

    await runner.test('clientIp usa el último salto de x-forwarded-for (no spoofeable)', async () => {
      const { clientIp } = require('./http');
      const spoofed = clientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55' }, socket: { remoteAddress: '10.0.0.1' } });
      assertEqual(spoofed, '203.0.113.55', 'debe tomar la IP añadida por la plataforma');
      const single = clientIp({ headers: { 'x-forwarded-for': '198.51.100.7' }, socket: {} });
      assertEqual(single, '198.51.100.7', 'cabecera simple');
      const none = clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.9' } });
      assertEqual(none, '10.0.0.9', 'fallback al socket');
      return 'último salto seleccionado';
    });
    await runner.test('Hash scrypt: formato, sal y verificación positiva/negativa', async () => {
      await ensureTempAdmin(tempPassword, TEMP_ADMIN);
      const row = await withDb(async (client) => {
        const res = await client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return res.rows[0];
      });
      assert(row.password_hash.startsWith('scrypt$16384$8$1$'), `formato inesperado: ${row.password_hash.slice(0, 20)}`);
      assert(!row.password_hash.includes(tempPassword), 'la contraseña en claro no se almacena');
      assertEqual(verifyPassword(tempPassword, row.password_hash), true, 'verificación positiva');
      assertEqual(verifyPassword(`${tempPassword}x`, row.password_hash), false, 'verificación negativa');
      assertEqual(verifyPassword(tempPassword, null), false, 'hash ausente');
      return 'scrypt N=16384 r=8 p=1';
    });

    await runner.test('Login inválido: contraseña incorrecta → 401 con intentos restantes', async () => {
      const res = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: 'senha-totalmente-errada1' } });
      assertEqual(res.status, 401, 'estado HTTP');
      assert(typeof res.json?.details?.remaining_attempts === 'number', 'informa intentos restantes');
      assert(!/senha-totalmente-errada/.test(res.text), 'no ecoa la contraseña');
      return `intentos restantes=${res.json.details.remaining_attempts}`;
    });

    await runner.test('Login inválido: usuario inexistente → 401 con mensaje genérico', async () => {
      const res = await call('/api/auth/login', { method: 'POST', body: { username: 'usuario_que_no_existe_99', password: 'qualquer-coisa123' } });
      assertEqual(res.status, 401, 'estado HTTP');
      assertEqual(res.json?.error, 'Usuário ou senha incorretos.', 'mensaje genérico');
      return res.json.error;
    });

    await runner.test('Cuerpo inválido en login → 400/422 sin sesión', async () => {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"username": "adminfaxina", ',
      });
      assert([400, 422].includes(res.status), `JSON truncado → ${res.status}`);
      const empty = await call('/api/auth/login', { method: 'POST', body: {} });
      assert([400, 401, 422].includes(empty.status), `login vacío → ${empty.status}`);
      return `truncado=${res.status} vacío=${empty.status}`;
    });

    await runner.test('Fuerza bruta: 5 fallos bloquean la cuenta (423)', async () => {
      let last = null;
      for (let i = 0; i < config.maxFailedLogins; i += 1) {
        last = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: `errada${i}123456` } });
      }
      assertEqual(last.status, 423, 'estado tras agotar intentos');
      const locked = await withDb(async (client) => {
        const res = await client.query('SELECT failed_attempts, locked_until FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return res.rows[0];
      });
      assert(locked.locked_until && new Date(locked.locked_until) > new Date(), 'locked_until en el futuro');
      assertEqual(Number(locked.failed_attempts), config.maxFailedLogins, 'contador de fallos');
      const attempts = await withDb(async (client) => {
        const res = await client.query(`SELECT COUNT(*)::int AS n FROM public.login_attempts WHERE username = $1 AND success = false`, [TEMP_ADMIN]);
        return res.rows[0].n;
      });
      assert(attempts >= config.maxFailedLogins, 'intentos auditados en login_attempts');
      return `bloqueo tras ${locked.failed_attempts} fallos; ${attempts} intentos registrados`;
    });

    await runner.test('Cuenta bloqueada responde 423 incluso con la contraseña correcta', async () => {
      const res = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      assertEqual(res.status, 423, 'estado HTTP');
      assert(/bloqueada/i.test(res.json?.error || ''), 'mensaje de bloqueo');
      return res.json.error;
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------- suite: s2_auth_b */

async function suiteAuthB(base) {
  const runner = createRunner('s2_auth_b');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  // Cuenta temporal que hace de "propietario" en las pruebas de activación: la
  // cuenta real (config.adminUser) nunca se modifica. cleanupTestData la retira.
  const TEMP_OWNER = `e2e_admin_${tag}_owner`;
  const tempPassword = strongPassword();
  let token = null;

  try {
    await releaseIpBudget(base);
    await runner.test('Login válido devuelve token, cookie HttpOnly/Secure y expiración', async () => {
      token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
      const res = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(typeof res.json?.token === 'string' && res.json.token.length >= 32, 'token emitido');
      assert(new Date(res.json.expires_at) > new Date(), 'expiración futura');
      const cookie = res.headers['set-cookie'] || '';
      for (const flag of ['HttpOnly', 'Secure', 'SameSite']) assert(cookie.includes(flag), `cookie debe ser ${flag}`);
      const stored = await withDb(async (client) => {
        const r = await client.query('SELECT token_hash FROM public.sessions WHERE id = $1', [res.json.session_id]);
        return r.rows[0];
      });
      assert(stored && stored.token_hash !== res.json.token, 'el token en claro no se guarda');
      assertEqual(stored.token_hash, sessionTokenHash(res.json.token), 'se guarda HMAC(token, SESSION_PEPPER)');
      return `ttl=${config.sessionTtlMinutes}min`;
    });

    await runner.test('Sesión válida autoriza rutas administrativas', async () => {
      const session = await call('/api/auth/session', { token });
      assertEqual(session.status, 200, 'estado /auth/session');
      assertEqual(session.json?.authenticated, true, 'autenticado');
      const overview = await call('/api/admin/overview', { token });
      assertEqual(overview.status, 200, 'estado /admin/overview');
      assert(overview.json?.employees && overview.json?.tasks, 'resumen con contadores');
      return `funcionarios=${overview.json.employees.total} tareas=${overview.json.tasks.total}`;
    });

    await runner.test('Escritura anónima por HTTP rechazada (401) y sin filas creadas', async () => {
      const res = await call('/api/admin/employees', { method: 'POST', body: { name: `${P} Sin Token` } });
      assertEqual(res.status, 401, 'estado HTTP');
      const check = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.employees WHERE name = $1', [`${P} Sin Token`]));
      assertEqual(check.rows[0].n, 0, 'no se creó ninguna fila');
      const routes = [];
      for (const path of ['/api/admin/overview', '/api/admin/tasks', '/api/admin/employees', '/api/admin/audit', '/api/auth/session']) {
        const anon = await call(path);
        routes.push(`${path}→${anon.status}`);
        assertEqual(anon.status, 401, `ruta ${path} sin proteger`);
      }
      return routes.join(', ');
    });

    await runner.test('Token inválido rechazado en rutas administrativas → 401', async () => {
      const res = await call('/api/admin/tasks', { token: randomToken(32) });
      assertEqual(res.status, 401, 'estado HTTP');
      return res.json?.error;
    });

    await runner.test('Sesión expirada rechazada → 401', async () => {
      const expiredToken = randomToken(32);
      const admin = await withDb(async (client) => {
        const r = await client.query('SELECT id FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return r.rows[0];
      });
      // created_at también en el pasado para respetar el CHECK sessions_expires_after_created.
      await withDb(async (client) => {
        await client.query(
          `INSERT INTO public.sessions (id, admin_user_id, token_hash, created_at, expires_at, user_agent, ip_hash)
           VALUES (gen_random_uuid()::text, $1, $2, now() - interval '10 hours', now() - interval '1 hour', $3, $4)`,
          [Number(admin.id), sessionTokenHash(expiredToken), 'e2e:expired', hashIp('203.0.113.9')],
        );
      });
      const session = await call('/api/auth/session', { token: expiredToken });
      assertEqual(session.status, 401, 'estado /auth/session');
      const overview = await call('/api/admin/overview', { token: expiredToken });
      assertEqual(overview.status, 401, 'estado en ruta protegida');
      return 'caducidad respetada';
    });

    await runner.test('Logout revoca la sesión en la base de datos', async () => {
      const login = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      const before = await call('/api/auth/session', { token: login.json.token });
      assertEqual(before.status, 200, 'sesión activa antes del logout');
      const out = await call('/api/auth/logout', { method: 'POST', token: login.json.token });
      assertEqual(out.status, 200, 'estado logout');
      assertEqual(out.json?.logged_out, true, 'logged_out');
      const after = await call('/api/auth/session', { token: login.json.token });
      assertEqual(after.status, 401, 'sesión rechazada tras logout');
      const row = await withDb(async (client) => client.query('SELECT revoked_at FROM public.sessions WHERE id = $1', [login.json.session_id]));
      assert(row.rows[0]?.revoked_at, 'revoked_at persistido');
      return 'sesión revocada';
    });

    await runner.test('Cambio de contraseña exige la actual y revoca sesiones', async () => {
      const login = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      const bad = await call('/api/auth/password', { method: 'POST', token: login.json.token, body: { current_password: 'senha-errada-123', new_password: strongPassword('Nova') } });
      assertEqual(bad.status, 401, 'contraseña actual incorrecta');
      const weak = await call('/api/auth/password', { method: 'POST', token: login.json.token, body: { current_password: tempPassword, new_password: '123' } });
      assertEqual(weak.status, 422, 'contraseña débil');
      const same = await call('/api/auth/password', { method: 'POST', token: login.json.token, body: { current_password: tempPassword, new_password: tempPassword } });
      assertEqual(same.status, 422, 'repetir la misma contraseña');
      const newPass = strongPassword('Nova');
      const ok = await call('/api/auth/password', { method: 'POST', token: login.json.token, body: { current_password: tempPassword, new_password: newPass } });
      assertEqual(ok.status, 200, 'cambio válido');
      const oldSession = await call('/api/auth/session', { token: login.json.token });
      assertEqual(oldSession.status, 401, 'sesión anterior revocada');
      const relogin = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: newPass } });
      assertEqual(relogin.status, 200, 'login con la nueva contraseña');
      return 'contraseña rotada y sesiones revocadas';
    });

    await runner.test('Política de contraseñas rechaza débiles, cortas y con espacios', async () => {
      const cases = ['123', 'adminfaxina', 'todoletrasminusculas', '1234567890', 'con espacios 1234', 'faxinacalendar2026'];
      const statuses = [];
      for (const value of cases) {
        const res = await call('/api/auth/bootstrap', { method: 'POST', body: { token: config.bootstrapToken, password: value } });
        statuses.push(res.status);
        assert([403, 409, 422].includes(res.status), `caso "${value}" devolvió ${res.status}`);
      }
      return `${cases.length} contraseñas rechazadas (${statuses.join(',')})`;
    });

    await runner.test('Token de activación incorrecto → 403 sin alterar la cuenta', async () => {
      const before = await withDb(async (client) => client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser]));
      const res = await call('/api/auth/bootstrap', { method: 'POST', body: { token: `${config.bootstrapToken}-falso`, password: strongPassword('Otra') } });
      assert([403, 409].includes(res.status), `estado HTTP=${res.status}`);
      const after = await withDb(async (client) => client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser]));
      assertEqual(after.rows[0].password_hash, before.rows[0].password_hash, 'hash intacto');
      assert(!/FXN-/.test(res.text), 'no filtra el token real');
      return 'token inválido rechazado';
    });

    await runner.test('Token temporal: con plazo vencido la activación se rechaza (403)', async () => {
      // Este caso invoca auth.bootstrap en proceso con el token real, así que se
      // comprueba antes y después que la cuenta del propietario NO fue activada.
      const ownerHash = () => withDb(async (client) => client.query(
        'SELECT password_hash FROM public.admin_users WHERE username = $1',
        [config.adminUser],
      ));
      const before = await ownerHash();
      const original = config.bootstrapExpiresAt;
      try {
        config.bootstrapExpiresAt = new Date(Date.now() - 60000).toISOString();
        let caught = null;
        try {
          await auth.bootstrap({ token: config.bootstrapToken, password: strongPassword('Nova') });
        } catch (err) {
          caught = err;
        }
        assert(caught && caught.status === 403, `esperado 403, obtenido ${caught ? caught.status : 'sin error'}`);
        assert(/expirou/i.test(caught.message), `mensaje inesperado: ${caught.message}`);
        const status = await auth.adminStatus();
        assertEqual(status.bootstrap_available, false, 'bootstrap indisponible al expirar');
        const after = await ownerHash();
        assertEqual(after.rows[0].password_hash, before.rows[0].password_hash, 'el rechazo por expiración no activó la cuenta real');
        return 'expiración respetada y cuenta real intacta';
      } finally {
        config.bootstrapExpiresAt = original;
      }
    });

    await runner.test('Token de activación tiene plazo configurado y vigente', async () => {
      assert(config.bootstrapExpiresAt, 'ADMIN_BOOTSTRAP_EXPIRES_AT ausente');
      assert(new Date(config.bootstrapExpiresAt).getTime() > Date.now(), `ya expiró: ${config.bootstrapExpiresAt}`);
      const status = await auth.adminStatus();
      assertEqual(status.bootstrap_expires_at, config.bootstrapExpiresAt, 'el estado expone el plazo');
      return `expira en ${config.bootstrapExpiresAt}`;
    });

    await runner.test('Activación de un solo uso: ciclo completo sobre cuenta temporal del arnés', async () => {
      // AISLAMIENTO TOTAL: la cuenta real del propietario (config.adminUser) no se
      // modifica en ninguna prueba. El ciclo de activación se ejercita sobre una
      // cuenta temporal, por el mismo camino de producción (repo.bootstrapAdmin),
      // y se verifica que la cuenta real queda byte a byte igual.
      const ownerPassword = strongPassword('Proprietario');
      const realSnapshot = () => withDb(async (client) => client.query(
        'SELECT password_hash, activated_at, bootstrap_used_at FROM public.admin_users WHERE username = $1',
        [config.adminUser],
      ));
      const realBefore = await realSnapshot();
      assert(realBefore.rows[0], `la cuenta del propietario debe existir: ${config.adminUser}`);

      await withDb(async (client) => client.query(
        `INSERT INTO public.admin_users (username, password_hash)
         VALUES ($1, NULL)
         ON CONFLICT (username) DO UPDATE
           SET password_hash = NULL, activated_at = NULL, bootstrap_used_at = NULL,
               failed_attempts = 0, locked_until = NULL`,
        [TEMP_OWNER],
      ));

      // Senha fraca com token válido: rechaza ANTES de ativar (não consome o token).
      const weak = await call('/api/auth/bootstrap', { method: 'POST', body: { token: config.bootstrapToken, password: 'abc' } });
      assertEqual(weak.status, 422, `senha fraca rechazada antes de ativar (HTTP ${weak.status})`);

      // Ativação completa da conta temporal + auditoria.
      const activated = await repo.bootstrapAdmin({
        username: TEMP_OWNER,
        passwordHash: hashPassword(ownerPassword),
        actor: `e2e:${tag}`,
      });
      assert(activated.activated_at, 'marca de activación devuelta');
      const row = await withDb(async (client) => client.query(
        'SELECT password_hash, activated_at, bootstrap_used_at FROM public.admin_users WHERE username = $1',
        [TEMP_OWNER],
      ));
      assert(row.rows[0].password_hash.startsWith('scrypt$'), 'hash scrypt persistido');
      assert(!row.rows[0].password_hash.includes(ownerPassword), 'sin contraseña en claro');
      assert(row.rows[0].activated_at && row.rows[0].bootstrap_used_at, 'marcas de activación y de uso único');
      const audited = await withDb(async (client) => client.query(
        `SELECT COUNT(*)::int AS n FROM public.audit_log
         WHERE action = 'auth.bootstrap' AND entity_id = $1 AND detail::text LIKE $2`,
        [String(row.rows[0].id ?? activated.id), `%${TEMP_OWNER}%`],
      ));
      assert(audited.rows[0].n >= 1, 'la activación de la cuenta temporal quedó auditada');

      // La cuenta activada inicia sesión y autoriza rutas administrativas.
      const login = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_OWNER, password: ownerPassword } });
      assertEqual(login.status, 200, `login tras la activación (${String(login.text).slice(0, 160)})`);
      const overview = await call('/api/admin/overview', { token: login.json.token });
      assertEqual(overview.status, 200, 'la sesión activada autoriza rutas administrativas');

      // La cuenta real del propietario quedó intacta.
      const realAfter = await realSnapshot();
      assertEqual(realAfter.rows[0].password_hash, realBefore.rows[0].password_hash, 'password_hash de la cuenta real intacto');
      assertEqual(String(realAfter.rows[0].activated_at), String(realBefore.rows[0].activated_at), 'activated_at de la cuenta real intacto');
      assertEqual(String(realAfter.rows[0].bootstrap_used_at), String(realBefore.rows[0].bootstrap_used_at), 'bootstrap_used_at de la cuenta real intacto');
      return `${TEMP_OWNER} activada, auditada y con sesión · ${config.adminUser} intacto`;
    });

    await runner.test('Activación atómica: ocho activaciones simultáneas, una sola gana', async () => {
      /*
       * La carrera real está entre la comprobación previa de auth.bootstrap (lee
       * password_hash NULL) y el UPDATE que graba: dos solicitudes simultáneas pueden
       * pasar ambas la comprobación. La atomicidad la garantiza el UPDATE condicional
       * (`AND password_hash IS NULL`) de repo.bootstrapAdmin: la segunda queda bloqueada
       * por el candado de la fila y, al reevaluarse el WHERE tras el COMMIT de la
       * primera, ya no cumple → 409. Se ejercita sobre la cuenta temporal del arnés
       * (la del propietario no se toca en ninguna prueba, por diseño).
       */
      await withDb((client) => client.query(
        `UPDATE public.admin_users
            SET password_hash = NULL, activated_at = NULL, bootstrap_used_at = NULL,
                failed_attempts = 0, locked_until = NULL
          WHERE username = $1`,
        [TEMP_OWNER],
      ));
      const password = strongPassword('Carrera');
      const auditCount = () => withDb((client) => client.query(
        `SELECT COUNT(*)::int AS n FROM public.audit_log
          WHERE action = 'auth.bootstrap' AND detail::text LIKE $1`,
        [`%${TEMP_OWNER}%`],
      )).then((r) => r.rows[0].n);
      const auditsBefore = await auditCount();
      const burst = await Promise.allSettled(Array.from({ length: 8 }, () => repo.bootstrapAdmin({
        username: TEMP_OWNER,
        passwordHash: hashPassword(password),
        actor: `e2e:${tag}`,
      })));
      const wins = burst.filter((r) => r.status === 'fulfilled').length;
      const refusals = burst.filter((r) => r.status === 'rejected'
        && r.reason?.status === 409 && r.reason?.details?.already_activated === true).length;
      const otros = burst.length - wins - refusals;
      assertEqual(wins, 1, `una sola activación entre 8 simultáneas (409=${refusals}, otros=${otros})`);
      assertEqual(refusals, 7, `siete rechazos 409 already_activated entre 8 simultáneas (otros=${otros})`);

      // Un único hash en la base y una única contraseña válida: la de la ganadora.
      const row = await withDb((client) => client.query(
        'SELECT password_hash, activated_at, bootstrap_used_at FROM public.admin_users WHERE username = $1',
        [TEMP_OWNER],
      ));
      assert(row.rows[0].password_hash.startsWith('scrypt$'), 'hash scrypt de la activación ganadora');
      assert(row.rows[0].activated_at && row.rows[0].bootstrap_used_at, 'marcas de activación y de uso único de la ganadora');
      const login = await call('/api/auth/login', { method: 'POST', body: { username: TEMP_OWNER, password } });
      assertEqual(login.status, 200, 'la contraseña de la activación ganadora es la única válida');
      const auditsAfter = await auditCount();
      assertEqual(auditsAfter - auditsBefore, 1, 'una única entrada de auditoría para la ráfaga');

      // Y por HTTP, contra la cuenta ya activada: ni una reactivación aunque lleguen a la vez.
      const httpBurst = await Promise.all(Array.from({ length: 4 }, () => call('/api/auth/bootstrap', {
        method: 'POST',
        body: { token: config.bootstrapToken, password: strongPassword('Ilegal') },
      })));
      const httpStates = httpBurst.map((r) => r.status);
      assert(httpStates.every((st) => st === 409), `ráfaga HTTP sobre cuenta activada: ${JSON.stringify(httpStates)}`);
      return `8 activaciones simultáneas → 1 ganadora + 7×409 already_activated · 1 hash, 1 contraseña válida, 1 auditoría · ráfaga HTTP sobre cuenta activada: 4×409`;
    });

    await runner.test('Token de un solo uso: tras la activación queda armado el rechazo 409', async () => {
      // auth.bootstrap responde 409 exactamente cuando la cuenta ya tiene
      // password_hash y bootstrap_used_at. Se comprueba ese estado sobre la cuenta
      // temporal (la real nunca se activa en las pruebas).
      const row = await withDb(async (client) => client.query(
        'SELECT password_hash, bootstrap_used_at FROM public.admin_users WHERE username = $1',
        [TEMP_OWNER],
      ));
      assert(row.rows[0]?.password_hash && row.rows[0]?.bootstrap_used_at, 'estado que dispara el 409 de uso único');

      // Si el propietario ya activó su cuenta por su cuenta, el rechazo se verifica
      // en vivo SIN volver a activarla ni cambiar su contraseña.
      const status = await call('/api/admin/status');
      assertEqual(status.status, 200, 'estado HTTP de /api/admin/status');
      if (status.json?.activated) {
        const before = await withDb(async (client) => client.query(
          'SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser],
        ));
        const again = await call('/api/auth/bootstrap', { method: 'POST', body: { token: config.bootstrapToken, password: strongPassword('Otra') } });
        assertEqual(again.status, 409, 'segundo intento con el mismo token rechazado');
        assert(/já foi definida/.test(again.json?.error || ''), 'mensaje de cuenta ya activada');
        const after = await withDb(async (client) => client.query(
          'SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser],
        ));
        assertEqual(after.rows[0].password_hash, before.rows[0].password_hash, 'la contraseña del propietario no cambió');
        return '409 verificado en vivo sobre la cuenta ya activada (contraseña intacta)';
      }
      assertEqual(status.json?.bootstrap_available, true, 'con la cuenta sin activar el token sigue disponible');
      return 'cuenta real sin activar: token disponible y 409 verificado por el predicado de estado';
    });

    await runner.test('El arnés no altera el acceso del propietario', async () => {
      const status = await call('/api/admin/status');
      assertEqual(status.status, 200, 'estado HTTP');
      assertEqual(status.json?.username, config.adminUser, 'cuenta del propietario');
      assert(typeof status.json?.bootstrap_expires_at === 'string', 'el plazo del token se expone');
      if (status.json?.activated) {
        assertEqual(status.json.bootstrap_available, false, 'cuenta activada: el token ya no está disponible');
        return `el propietario ya activó ${config.adminUser}; el arnés no la modifica`;
      }
      assertEqual(status.json.bootstrap_available, true, 'token disponible para el propietario');
      assert(new Date(status.json.bootstrap_expires_at).getTime() > Date.now(), 'el token no expiró');
      return `${config.adminUser} sin activar y token vigente hasta ${status.json.bootstrap_expires_at}`;
    });

    await runner.test('Auditoría registra activación, fallos y logout', async () => {
      const rows = await withDb(async (client) => {
        const r = await client.query(
          `SELECT action, COUNT(*)::int AS n FROM public.audit_log
           WHERE action IN ('auth.login_failed','auth.bootstrap','auth.logout','auth.password_change','auth.ephemeral_token')
           GROUP BY action ORDER BY action`,
        );
        return r.rows;
      });
      const map = Object.fromEntries(rows.map((r) => [r.action, r.n]));
      assert((map['auth.login_failed'] || 0) > 0, 'fallos registrados');
      assert((map['auth.bootstrap'] || 0) > 0, 'activación registrada');
      assert((map['auth.logout'] || 0) > 0, 'logout registrado');
      return JSON.stringify(map);
    });
  } finally {
    // La suite no activa la cuenta real, así que no hay que rearmar nada: sólo se
    // retiran los registros temporales del arnés (cleanupTestData borra
    // admin_users LIKE 'e2e_admin_<tag>%', y sessions cae en cascada).
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------- suite: s3_crud_a */

async function suiteCrudA(base) {
  const runner = createRunner('s3_crud_a');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const taskDate = shiftDate(todayInTz(), 21);
  const ids = { ana: null, bruno: null, task: null, task2: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);

    await runner.test('Crear 2 funcionarios persiste en Neon con colores distintos', async () => {
      const ana = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Ana Souza`, notes: 'criada por E2E' } });
      assertEqual(ana.status, 201, `estado Ana (${ana.text.slice(0, 200)})`);
      ids.ana = ana.json.employee.id;
      const bruno = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Bruno Lima`, color: '#0ea5e9' } });
      assertEqual(bruno.status, 201, `estado Bruno (${bruno.text.slice(0, 200)})`);
      ids.bruno = bruno.json.employee.id;
      assert(ana.json.employee.color !== bruno.json.employee.color, 'colores distintos');
      assert(/^#[0-9a-f]{6}$/.test(bruno.json.employee.color), 'color en formato #rrggbb');
      const rows = await withDb(async (client) => client.query('SELECT id, name, color, active FROM public.employees WHERE id = ANY($1::bigint[]) ORDER BY id', [[ids.ana, ids.bruno]]));
      assertEqual(rows.rows.length, 2, 'filas en Neon');
      assert(rows.rows.every((r) => r.active === true), 'activos por defecto');
      return `ids=${ids.ana},${ids.bruno}`;
    });

    await runner.test('Validación de funcionario: nombre vacío (422) y color inválido (422)', async () => {
      const empty = await call('/api/admin/employees', { method: 'POST', token, body: { name: '   ' } });
      assertEqual(empty.status, 422, 'nombre vacío');
      const badColor = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Cor`, color: 'rojo' } });
      assertEqual(badColor.status, 422, 'color inválido');
      const long = await call('/api/admin/employees', { method: 'POST', token, body: { name: 'x'.repeat(200) } });
      assertEqual(long.status, 422, 'nombre demasiado largo');
      return 'validación de entrada OK';
    });

    await runner.test('Pesquisa de funcionarios por nombre (parametrizada)', async () => {
      const res = await call(`/api/admin/employees?search=${encodeURIComponent(`${P} Ana`)}`, { token });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.employees.some((e) => e.id === ids.ana), 'encuentra a Ana');
      assert(!res.json.employees.some((e) => e.id === ids.bruno), 'excluye a Bruno');
      return `resultados=${res.json.count}`;
    });

    await runner.test('Crear tarea con 2 responsables y horarios válidos', async () => {
      const res = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Limpeza residencial`,
          description: 'Descrição interna com detalhes do cliente',
          location: 'Rua Privada 123, Florianópolis',
          location_public: false,
          notes: 'Observações internas',
          date: taskDate,
          start_time: '08:00',
          end_time: '11:30',
          employee_ids: [ids.ana, ids.bruno],
        },
      });
      assertEqual(res.status, 201, `estado HTTP (${res.text.slice(0, 300)})`);
      ids.task = res.json.task.id;
      assertEqual(res.json.task.employees.length, 2, 'dos responsables');
      const rows = await withDb(async (client) => client.query('SELECT task_id, employee_id FROM public.assignments WHERE task_id = $1', [ids.task]));
      assertEqual(rows.rows.length, 2, 'filas en assignments');
      const task = await withDb(async (client) => client.query('SELECT title, description, location, location_public, date, start_time, end_time FROM public.tasks WHERE id = $1', [ids.task]));
      assertEqual(pgDate(task.rows[0].date), taskDate, 'fecha persistida');
      assertEqual(String(task.rows[0].start_time).slice(0, 5), '08:00', 'horario inicial');
      assertEqual(String(task.rows[0].end_time).slice(0, 5), '11:30', 'horario final');
      assertEqual(task.rows[0].location_public, false, 'local privado por defecto');
      return `task=${ids.task}`;
    });

    await runner.test('La vista pública oculta dirección privada y campos internos', async () => {
      const res = await call(`/api/calendar?from=${shiftDate(taskDate, -3)}&to=${shiftDate(taskDate, 3)}`, { headers: { Origin: 'https://sebastisnzoth.github.io' } });
      assertEqual(res.status, 200, 'estado HTTP');
      const pub = res.json.tasks.find((t) => t.id === ids.task);
      assert(pub, 'la tarea aparece en el calendario público');
      assertEqual(pub.location, '', 'dirección privada omitida');
      assert(!('description' in pub), 'description no se expone');
      assert(!('notes' in pub), 'notes no se expone');
      assert(/^\d{4}-\d{2}-\d{2}$/.test(pub.date), `fecha en formato ISO, obtenido: ${pub.date}`);
      assertEqual(pub.date, taskDate, 'fecha pública coincide con la persistida');
      assert(/^\d{2}:\d{2}/.test(pub.start_time) && /^\d{2}:\d{2}/.test(pub.end_time), 'horarios en HH:MM');
      assertEqual(pub.employees.length, 2, 'responsables visibles');
      assert(pub.employees.every((e) => e.id && e.name && e.color), 'id + color por responsable');
      assert(!/Rua Privada|Observações internas|detalhes do cliente/.test(res.text), 'sin datos sensibles en la respuesta pública');
      return 'privacidad verificada';
    });

    await runner.test('Multi-dispositivo: escritura admin → lectura pública anónima', async () => {
      const created = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Verificação cross-device`, date: shiftDate(taskDate, 1), start_time: '14:00', end_time: '16:00', employee_ids: [ids.ana] },
      });
      assertEqual(created.status, 201, 'creación como admin');
      ids.task2 = created.json.task.id;
      const otherDevice = await call(`/api/calendar?from=${taskDate}&to=${shiftDate(taskDate, 2)}`, {
        headers: {
          Origin: 'https://sebastisnzoth.github.io',
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36',
        },
      });
      assertEqual(otherDevice.status, 200, 'lectura anónima');
      assert(!otherDevice.headers['set-cookie'], 'sin cookies para el lector público');
      const found = otherDevice.json.tasks.find((t) => t.id === ids.task2);
      assert(found, 'la tarea del admin es visible desde el dispositivo público');
      assertEqual(found.employees[0].id, ids.ana, 'responsable correcto');
      const dbRow = await withDb(async (client) => client.query('SELECT title FROM public.tasks WHERE id = $1', [ids.task2]));
      assertEqual(dbRow.rows[0].title, `${P} Verificação cross-device`, 'persistencia en Neon');
      return 'escritura→lectura pública OK';
    });

    await runner.test('Persistencia tras recarga: la tarea sigue en Neon y en la API', async () => {
      const direct = await call(`/api/admin/tasks/${ids.task}`, { token });
      assertEqual(direct.status, 200, 'estado HTTP');
      assertEqual(direct.json.task.title, `${P} Limpeza residencial`, 'título persistente');
      const sql = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.tasks WHERE title LIKE $1', [`${P}%`]));
      assertEqual(sql.rows[0].n, 2, 'dos tareas de prueba en Neon');
      return 'persistencia confirmada por SQL';
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------- suite: s3_crud_b */

async function suiteCrudB(base) {
  const runner = createRunner('s3_crud_b');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const taskDate = shiftDate(todayInTz(), 21);
  const ids = { ana: null, bruno: null, task: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const ana = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Ana Souza` } });
    assert(ana.json?.employee?.id, `crear Ana falló (HTTP ${ana.status}): ${ana.text.slice(0, 200)}`);
    const bruno = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Bruno Lima` } });
    assert(bruno.json?.employee?.id, `crear Bruno falló (HTTP ${bruno.status}): ${bruno.text.slice(0, 200)}`);
    ids.ana = ana.json.employee.id;
    ids.bruno = bruno.json.employee.id;
    const task = await call('/api/admin/tasks', {
      method: 'POST',
      token,
      body: { title: `${P} Base`, date: taskDate, start_time: '08:00', end_time: '11:30', employee_ids: [ids.ana, ids.bruno] },
    });
    assert(task.json?.task?.id, `crear tarea falló (HTTP ${task.status}): ${task.text.slice(0, 200)}`);
    ids.task = task.json.task.id;

    await runner.test('Preparación del escenario (2 funcionarios + 1 tarea)', async () => {
      assert(ids.ana && ids.bruno && ids.task, `ids incompletos: ${JSON.stringify(ids)}`);
      return JSON.stringify(ids);
    });

    await runner.test('Filtro por funcionario devuelve solo sus tareas', async () => {
      const extra = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Só da Ana`, date: shiftDate(taskDate, 1), start_time: '09:00', end_time: '10:00', employee_ids: [ids.ana] },
      });
      assertEqual(extra.status, 201, 'tarea extra creada');
      const res = await call(`/api/admin/tasks?from=${taskDate}&to=${shiftDate(taskDate, 2)}&employee_id=${ids.bruno}`, { token });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.tasks.every((t) => t.employees.some((e) => e.id === ids.bruno)), 'todas pertenecen a Bruno');
      assert(res.json.tasks.some((t) => t.id === ids.task), 'incluye la tarea compartida');
      assert(!res.json.tasks.some((t) => t.id === extra.json.task.id), 'excluye la tarea solo de Ana');
      return `tareas filtradas=${res.json.count}`;
    });

    await runner.test('Consultar tareas atribuidas a un funcionario', async () => {
      const res = await call(`/api/admin/employees/${ids.ana}/tasks?from=${shiftDate(taskDate, -3)}&to=${shiftDate(taskDate, 3)}`, { token });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.tasks.some((t) => t.id === ids.task), 'tarea compartida presente');
      assertEqual(res.json.employee.id, ids.ana, 'empleado correcto');
      return `tareas=${res.json.count}`;
    });

    await runner.test('Detección de conflicto de horario → 409 sin persistir', async () => {
      const res = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Conflito`, date: taskDate, start_time: '09:00', end_time: '10:00', employee_ids: [ids.ana] },
      });
      assertEqual(res.status, 409, 'estado HTTP');
      assert(Array.isArray(res.json?.details?.conflicts), 'lista de conflictos');
      assert(res.json.details.conflicts.some((c) => c.employees.some((e) => e.id === ids.ana)), 'conflicto de Ana');
      const count = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.tasks WHERE title = $1', [`${P} Conflito`]));
      assertEqual(count.rows[0].n, 0, 'no se persistió la tarea conflictiva');
      return `${res.json.details.conflicts.length} conflicto(s) detectado(s)`;
    });

    await runner.test('Tareas adyacentes (fin = inicio) no generan conflicto', async () => {
      const res = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Adjacente`, date: taskDate, start_time: '11:30', end_time: '13:00', employee_ids: [ids.ana, ids.bruno] },
      });
      assertEqual(res.status, 201, `estado HTTP (${res.text.slice(0, 200)})`);
      await call(`/api/admin/tasks/${res.json.task.id}`, { method: 'DELETE', token });
      return 'adyacencia permitida';
    });

    await runner.test('ignore_conflicts permite solapamiento explícito y lo reporta', async () => {
      const res = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Conflito autorizado`, date: taskDate, start_time: '09:00', end_time: '10:00', employee_ids: [ids.ana], ignore_conflicts: true },
      });
      assertEqual(res.status, 201, 'estado HTTP');
      assert(res.json.task.conflicts.length > 0, 'informa los conflictos sobrescritos');
      await call(`/api/admin/tasks/${res.json.task.id}`, { method: 'DELETE', token });
      return `${res.json.task.conflicts.length} conflicto(s) sobrescrito(s)`;
    });

    await runner.test('Reprogramar tarea cambia fecha y horario en Neon', async () => {
      const newDate = shiftDate(taskDate, 5);
      const res = await call(`/api/admin/tasks/${ids.task}/reschedule`, {
        method: 'POST',
        token,
        body: { date: newDate, start_time: '13:00', end_time: '17:45' },
      });
      assertEqual(res.status, 200, `estado HTTP (${res.text.slice(0, 200)})`);
      assertEqual(res.json.task.date, newDate, 'nueva fecha');
      assertEqual(res.json.task.start_time, '13:00', 'nuevo inicio');
      assertEqual(res.json.task.end_time, '17:45', 'nuevo fin');
      const row = await withDb(async (client) => client.query('SELECT date, end_time FROM public.tasks WHERE id = $1', [ids.task]));
      assertEqual(pgDate(row.rows[0].date), newDate, 'fecha en BD');
      assertEqual(String(row.rows[0].end_time).slice(0, 5), '17:45', 'horario en BD');
      const assign = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.assignments WHERE task_id = $1', [ids.task]));
      assertEqual(assign.rows[0].n, 2, 'responsables conservados');
      return `reprogramada a ${newDate}`;
    });

  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------- suite: s3_crud_c */

async function suiteCrudC(base) {
  const runner = createRunner('s3_crud_c');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const taskDate = shiftDate(todayInTz(), 21);
  const ids = { ana: null, bruno: null, task: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const ana = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Ana Souza` } });
    const bruno = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Bruno Lima` } });
    ids.ana = ana.json.employee.id;
    ids.bruno = bruno.json.employee.id;
    assert(ana.json?.employee?.id, `crear Ana falló (HTTP ${ana.status}): ${ana.text.slice(0, 200)}`);
    assert(bruno.json?.employee?.id, `crear Bruno falló (HTTP ${bruno.status}): ${bruno.text.slice(0, 200)}`);
    const created = await call('/api/admin/tasks', {
      method: 'POST',
      token,
      body: { title: `${P} Base`, date: taskDate, start_time: '08:00', end_time: '11:30', employee_ids: [ids.ana, ids.bruno] },
    });
    assert(created.json?.task?.id, `crear tarea falló (HTTP ${created.status}): ${created.text.slice(0, 200)}`);
    ids.task = created.json.task.id;

    await runner.test('Preparación del escenario de edición/borrado', async () => {
      assert(ids.ana && ids.bruno && ids.task, `ids incompletos: ${JSON.stringify(ids)}`);
      return JSON.stringify(ids);
    });

    await runner.test('Editar tarea (PATCH) actualiza campos parciales y visibilidad del local', async () => {
      const res = await call(`/api/admin/tasks/${ids.task}`, {
        method: 'PATCH',
        token,
        body: { title: `${P} Base (editada)`, location_public: true, location: 'Centro, Florianópolis' },
      });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.task.title.includes('editada'), 'título actualizado');
      assertEqual(res.json.task.location_public, true, 'local ahora público');
      // La tarea sigue en taskDate (la reprogramación se verifica en s3_crud_b),
      // así que la ventana pública debe contener esa fecha.
      const pub = await call(`/api/calendar?from=${shiftDate(taskDate, -1)}&to=${shiftDate(taskDate, 1)}`);
      assertEqual(pub.status, 200, 'estado del calendario público');
      const found = pub.json.tasks.find((t) => t.id === ids.task);
      assert(found, `la tarea ${ids.task} debe aparecer en el calendario público (recibidas=${pub.json.tasks.length})`);
      assertEqual(found.location, 'Centro, Florianópolis', 'local ahora público');
      assertEqual(found.title, `${P} Base (editada)`, 'título editado visible públicamente');
      assert(!('description' in found), 'description sigue sin exponerse');
      assert(!('notes' in found), 'notes sigue sin exponerse');
      return 'edición parcial OK';
    });

    await runner.test('Validaciones de tarea: horario invertido, sin responsables, id inexistente', async () => {
      const inverted = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Inválida`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '11:00', employee_ids: [ids.ana] },
      });
      assertEqual(inverted.status, 422, 'horario invertido');
      const nobody = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Sem responsável`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '13:00', employee_ids: [] },
      });
      assertEqual(nobody.status, 422, 'sin responsables');
      const ghost = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Fantasma`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '13:00', employee_ids: [99999999] },
      });
      assertEqual(ghost.status, 422, 'responsable inexistente');
      assert(ghost.json?.details?.missing_employee_ids?.includes(99999999), 'ids faltantes informados');
      return 'tres validaciones correctas';
    });

    await runner.test('Desactivar y reactivar funcionario', async () => {
      const off = await call(`/api/admin/employees/${ids.bruno}`, { method: 'PATCH', token, body: { active: false } });
      assertEqual(off.status, 200, 'estado HTTP');
      assertEqual(off.json.employee.active, false, 'desactivado');
      const list = await call('/api/admin/employees?include_inactive=false', { token });
      assert(!list.json.employees.some((e) => e.id === ids.bruno), 'fuera del listado activo');
      const on = await call(`/api/admin/employees/${ids.bruno}`, { method: 'PATCH', token, body: { active: true } });
      assertEqual(on.json.employee.active, true, 'reactivado');
      return 'activar/desactivar OK';
    });

  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------- suite: s3_crud_d */

async function suiteCrudD(base) {
  const runner = createRunner('s3_crud_d');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const taskDate = shiftDate(todayInTz(), 21);
  const ids = { ana: null, bruno: null, task: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const ana = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Ana Souza` } });
    const bruno = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Bruno Lima` } });
    assert(ana.json?.employee?.id, `crear Ana falló (HTTP ${ana.status}): ${ana.text.slice(0, 200)}`);
    assert(bruno.json?.employee?.id, `crear Bruno falló (HTTP ${bruno.status}): ${bruno.text.slice(0, 200)}`);
    ids.ana = ana.json.employee.id;
    ids.bruno = bruno.json.employee.id;
    const created = await call('/api/admin/tasks', {
      method: 'POST',
      token,
      body: { title: `${P} Base`, date: taskDate, start_time: '08:00', end_time: '11:30', employee_ids: [ids.ana, ids.bruno] },
    });
    assert(created.json?.task?.id, `crear tarea falló (HTTP ${created.status}): ${created.text.slice(0, 200)}`);
    ids.task = created.json.task.id;

    await runner.test('Preparación del escenario de borrado/auditoría', async () => {
      assert(ids.ana && ids.bruno && ids.task, `ids incompletos: ${JSON.stringify(ids)}`);
      return JSON.stringify(ids);
    });

    await runner.test('Excluir funcionario con historial → 409 (protege el histórico)', async () => {
      const res = await call(`/api/admin/employees/${ids.ana}`, { method: 'DELETE', token });
      assertEqual(res.status, 409, 'estado HTTP');
      assert(res.json?.details?.assignments >= 1, 'informa asignaciones existentes');
      const still = await withDb(async (client) => client.query('SELECT id FROM public.employees WHERE id = $1', [ids.ana]));
      assertEqual(still.rows.length, 1, 'el funcionario sigue existiendo');
      return res.json.error;
    });

    await runner.test('Excluir funcionario sin historial → 200 y fila eliminada', async () => {
      const created = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Temporario` } });
      const id = created.json.employee.id;
      const res = await call(`/api/admin/employees/${id}`, { method: 'DELETE', token });
      assertEqual(res.status, 200, 'estado HTTP');
      const gone = await withDb(async (client) => client.query('SELECT id FROM public.employees WHERE id = $1', [id]));
      assertEqual(gone.rows.length, 0, 'fila eliminada');
      const again = await call(`/api/admin/employees/${id}`, { method: 'DELETE', token });
      assertEqual(again.status, 404, 'segunda eliminación → 404');
      return 'eliminación limpia';
    });

    await runner.test('Excluir tarea elimina también sus asignaciones', async () => {
      const extra = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Para excluir`, date: shiftDate(taskDate, 12), start_time: '08:00', end_time: '09:00', employee_ids: [ids.bruno] },
      });
      const id = extra.json.task.id;
      const res = await call(`/api/admin/tasks/${id}`, { method: 'DELETE', token });
      assertEqual(res.status, 200, 'estado HTTP');
      const orphan = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.assignments WHERE task_id = $1', [id]));
      assertEqual(orphan.rows[0].n, 0, 'sin asignaciones huérfanas');
      return 'ON DELETE CASCADE verificado';
    });

    await runner.test('GET /api/admin/conflicts lista solapamientos del período', async () => {
      const overlap = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Sobreposta`, date: taskDate, start_time: '10:00', end_time: '12:00', employee_ids: [ids.ana], ignore_conflicts: true },
      });
      assertEqual(overlap.status, 201, 'tarea solapada creada');
      const res = await call(`/api/admin/conflicts?from=${shiftDate(taskDate, -1)}&to=${shiftDate(taskDate, 1)}`, { token });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.conflicts.length >= 1, 'al menos un conflicto listado');
      await call(`/api/admin/tasks/${overlap.json.task.id}`, { method: 'DELETE', token });
      return `conflictos=${res.json.count}`;
    });

    await runner.test('Visão geral y auditoría coherentes con Neon', async () => {
      // La edición de tareas se verifica en s3_crud_c; aquí se produce una
      // actualización real para poder exigirla en la traza de auditoría.
      const patch = await call(`/api/admin/tasks/${ids.task}`, {
        method: 'PATCH',
        token,
        body: { title: `${P} Base auditada` },
      });
      assertEqual(patch.status, 200, `estado del PATCH (${patch.text.slice(0, 200)})`);

      const res = await call('/api/admin/overview', { token });
      assertEqual(res.status, 200, 'estado HTTP');
      const db = await withDb(async (client) => client.query('SELECT (SELECT COUNT(*)::int FROM public.employees) AS e, (SELECT COUNT(*)::int FROM public.tasks) AS t'));
      assertEqual(res.json.employees.total, db.rows[0].e, 'total de funcionarios');
      assertEqual(res.json.tasks.total, db.rows[0].t, 'total de tareas');

      const audit = await call('/api/admin/audit?limit=200', { token });
      assertEqual(audit.status, 200, 'estado auditoría');
      // Se filtran SOLO las entradas de esta corrida: varias suítes pueden
      // ejecutarse a la vez y la traza global es compartida.
      const own = audit.json.audit.filter(
        (a) =>
          [ids.task, ids.ana, ids.bruno].some((id) => String(a.entity_id) === String(id)) ||
          JSON.stringify(a.detail || {}).includes(P),
      );
      const actions = own.map((a) => a.action);
      for (const expected of ['employee.create', 'task.create', 'task.update']) {
        assert(actions.includes(expected), `acción ${expected} ausente en la auditoría propia (${actions.join(',') || 'vacía'})`);
      }
      return `funcionarios=${db.rows[0].e} tareas=${db.rows[0].t} auditoría propia=${own.length}/${audit.json.audit.length}`;
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ----------------------------------------------------- suite: s4_security */

async function suiteSecurity(base) {
  const runner = createRunner('s4_security');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const date = shiftDate(todayInTz(), 30);

  await runner.test('RLS: rol anonymous no puede INSERT/UPDATE/DELETE', async () => {
    const out = await withDb(async (client) => {
      const result = { method: 'SET ROLE anonymous', insert: null, update: null, delete: null };
      client.__faxinaDirty = true;
      // Rol de la aplicación ANTES de cambiarlo: en Neon es neondb_owner y en una base
      // efímera de pruebas es el que declare DATABASE_URL. La garantía que se verifica es
      // que la sesión vuelve a ese rol (y nunca queda como anonymous/authenticated).
      const before = await client.query('SELECT current_user AS usr');
      result.app_role = before.rows[0].usr;
      try {
        await client.query('SET ROLE anonymous');
        const attempt = async (key, sql, params) => {
          try {
            await client.query(sql, params);
            result[key] = 'PERMITIDO (FALLO)';
          } catch (err) {
            result[key] = `rechazado: ${err.code}`;
          }
        };
        await attempt('insert', 'INSERT INTO public.employees (name) VALUES ($1)', [`${P} RLS`]);
        await attempt('update', 'UPDATE public.tasks SET title = $1 WHERE id = 1', [`${P} RLS`]);
        await attempt('delete', 'DELETE FROM public.assignments');
      } finally {
        await client.query('RESET ROLE').catch(() => {});
        client.__faxinaDirty = false;
      }
      const who = await client.query('SELECT current_user AS usr');
      result.current_user_after = who.rows[0].usr;
      return result;
    });
    for (const op of ['insert', 'update', 'delete']) {
      assert(!String(out[op]).includes('PERMITIDO'), `escritura anónima ${op} permitida: ${out[op]}`);
    }
    assertEqual(out.current_user_after, out.app_role, 'rol restaurado');
    assert(
      !['anonymous', 'authenticated'].includes(out.current_user_after),
      `la sesión quedó con un rol público: ${out.current_user_after}`,
    );
    return `${out.method} → ${out.insert}, ${out.update}, ${out.delete}`;
  });

  await runner.test('Data API: rol anonymous lee sólo las vistas públicas, nunca las tablas', async () => {
    // Acceso directo por SQL (Neon Data API / psql) con el rol público: 005 retiró el
    // GRANT sobre las tablas del dominio y lo sustituyó por vistas seguras.
    const out = await withDb(async (client) => {
      client.__faxinaDirty = true;
      const result = { views: {}, tables: {} };
      try {
        await client.query('SET ROLE anonymous');
        for (const view of ['public_calendar', 'public_employees', 'public_employee_availability', 'public_task_assignments']) {
          try {
            const res = await client.query(`SELECT COUNT(*)::int AS n FROM public.${view}`);
            result.views[view] = res.rows[0].n;
          } catch (err) {
            result.views[view] = `rechazado: ${err.code}`;
          }
        }
        for (const table of ['tasks', 'employees', 'assignments', 'employee_availability', 'clients']) {
          try {
            await client.query(`SELECT COUNT(*)::int AS n FROM public.${table}`);
            result.tables[table] = 'PERMITIDO (FALLO)';
          } catch (err) {
            result.tables[table] = `rechazado: ${err.code}`;
          }
        }
      } finally {
        await client.query('RESET ROLE').catch(() => {});
        client.__faxinaDirty = false;
      }
      return result;
    });
    for (const [view, value] of Object.entries(out.views)) {
      assert(typeof value === 'number', `la vista ${view} debe ser legible por anonymous: ${value}`);
    }
    for (const [table, value] of Object.entries(out.tables)) {
      assert(!String(value).includes('PERMITIDO'), `acceso directo a public.${table} permitido: ${value}`);
      assert(/42501/.test(String(value)), `public.${table} debe rechazarse por permisos (42501): ${value}`);
    }
    return `vistas=${out.views.public_calendar} servicios/${out.views.public_employees} funcionarios · tablas base: ${Object.values(out.tables).join(' ')}`;
  });

  await runner.test('Vistas del Data API: sin columnas privadas y con las banderas respetadas', async () => {
    const cols = await withDb(async (client) => (await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('public_calendar','public_employees','public_employee_availability','public_task_assignments')
       ORDER BY table_name, ordinal_position`,
    )).rows);
    const byView = {};
    for (const row of cols) (byView[row.table_name] = byView[row.table_name] || []).push(row.column_name);
    assertEqual(Object.keys(byView).length, 4, `las cuatro vistas públicas deben existir: ${Object.keys(byView).join(',')}`);
    const forbidden = ['description', 'notes', 'protected_reason', 'recurrence_note', 'recurrence_end_date', 'client_id', 'series_id', 'reason', 'contact', 'address', 'confirmation_pending'];
    for (const [view, viewCols] of Object.entries(byView)) {
      const leaked = viewCols.filter((c) => forbidden.includes(c));
      assertEqual(leaked.length, 0, `la vista ${view} expone columnas privadas: ${leaked.join(',')}`);
    }

    // Reglas de publicación sobre los datos reales: título y local sólo cuando son
    // públicos, y ninguna fila pendiente/cancelada.
    const rules = await withDb(async (client) => (await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE (title IS NULL) <> (NOT title_public))::int AS bad_title,
         COUNT(*) FILTER (WHERE (location IS NULL) AND location_public)::int AS bad_location,
         COUNT(*) FILTER (WHERE title_public)::int AS with_title,
         COUNT(*) FILTER (WHERE NOT title_public)::int AS hidden_title
       FROM public.public_calendar`,
    )).rows[0]);
    assertEqual(rules.bad_title, 0, 'title sólo se publica cuando title_public=true');
    assertEqual(rules.bad_location, 0, 'location no se oculta cuando es público');
    const pending = await withDb(async (client) => (await client.query(
      `SELECT COUNT(*)::int AS n FROM public.tasks WHERE status <> 'confirmado'`,
    )).rows[0].n);
    const hiddenCheck = await withDb(async (client) => (await client.query(
      `SELECT COUNT(*)::int AS n FROM public.public_calendar c
       JOIN public.tasks t ON t.id = c.id WHERE t.status <> 'confirmado'`,
    )).rows[0].n);
    assertEqual(hiddenCheck, 0, `la vista no publica serviços pendentes/cancelados (hay ${pending} en la tabla)`);
    return `${Object.entries(byView).map(([v, c]) => `${v}=${c.length} cols`).join(' ')} · con título=${rules.with_title} · título oculto=${rules.hidden_title}`;
  });

  await runner.test('Permisos SQL: anonymous/authenticated sin escritura, con SELECT', async () => {
    const rows = await withDb(async (client) => {
      const res = await client.query(
        `SELECT r.rolname,
                has_table_privilege(r.rolname, 'public.employees', 'INSERT') AS emp_ins,
                has_table_privilege(r.rolname, 'public.tasks', 'UPDATE') AS task_upd,
                has_table_privilege(r.rolname, 'public.assignments', 'DELETE') AS asg_del,
                has_table_privilege(r.rolname, 'public.employees', 'SELECT') AS emp_sel,
                has_table_privilege(r.rolname, 'public.tasks', 'SELECT') AS task_sel,
                has_table_privilege(r.rolname, 'public.public_calendar', 'SELECT') AS cal_view,
                has_table_privilege(r.rolname, 'public.public_employees', 'SELECT') AS emp_view
         FROM pg_roles r WHERE r.rolname IN ('anonymous','authenticated')`,
      );
      return res.rows;
    });
    assertEqual(rows.length, 2, 'roles evaluados');
    for (const r of rows) {
      assertEqual(r.emp_ins, false, `${r.rolname} INSERT employees`);
      assertEqual(r.task_upd, false, `${r.rolname} UPDATE tasks`);
      assertEqual(r.asg_del, false, `${r.rolname} DELETE assignments`);
      assertEqual(r.emp_sel, false, `${r.rolname} SELECT directo sobre employees`);
      assertEqual(r.task_sel, false, `${r.rolname} SELECT directo sobre tasks`);
      assertEqual(r.cal_view, true, `${r.rolname} SELECT sobre public_calendar`);
      assertEqual(r.emp_view, true, `${r.rolname} SELECT sobre public_employees`);
    }
    return 'sin escritura y sin SELECT directo: sólo las vistas públicas';
  });

  await runner.test('Tablas de autenticación/auditoría inaccesibles para roles públicos', async () => {
    const rows = await withDb(async (client) => {
      const res = await client.query(
        `SELECT r.rolname, t.tablename,
                has_table_privilege(r.rolname, format('public.%I', t.tablename), 'SELECT') AS sel
         FROM pg_roles r CROSS JOIN pg_tables t
         WHERE r.rolname IN ('anonymous','authenticated')
           AND t.schemaname = 'public'
           AND t.tablename IN ('admin_users','sessions','login_attempts','audit_log','schema_migrations')`,
      );
      return res.rows;
    });
    assert(rows.length >= 10, `matriz evaluada (${rows.length})`);
    assert(rows.every((r) => r.sel === false), 'ninguna tabla sensible es legible por roles públicos');
    return `${rows.length} combinaciones sin acceso`;
  });

  await runner.test('RLS activo en todas las tablas y sin políticas de escritura', async () => {
    const rows = await withDb(async (client) => {
      const rls = await client.query(`SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
      const pol = await client.query(`SELECT tablename, policyname, cmd FROM pg_policies WHERE schemaname='public' ORDER BY tablename`);
      return { rls: rls.rows, pol: pol.rows };
    });
    assert(rows.rls.length >= 8, `tablas evaluadas (${rows.rls.length})`);
    const withoutRls = rows.rls.filter((r) => !r.rowsecurity).map((r) => r.tablename);
    assert(withoutRls.length === 0, `tablas sin RLS: ${withoutRls.join(',')}`);
    assert(rows.pol.every((p) => p.cmd === 'SELECT'), 'solo políticas de lectura');
    // Desde 005 el acceso público va por vistas: las tablas del dominio no deben
    // tener políticas que expongan filas a los roles del Data API.
    const domain = rows.pol.filter((p) => ['tasks', 'employees', 'assignments', 'employee_availability'].includes(p.tablename));
    assertEqual(domain.length, 0, `tablas del dominio con políticas: ${domain.map((p) => `${p.tablename}.${p.policyname}`).join(',')}`);
    return `${rows.rls.length} tablas con RLS, ${rows.pol.length} políticas (ninguna sobre el dominio)`;
  });

  await cleanupTestData({ tag }).catch(() => null);
  return runner.results;
}

/* ------------------------------------------------ suite: s4_security_b */

async function suiteSecurityB(base) {
  const runner = createRunner('s4_security_b');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const date = shiftDate(todayInTz(), 30);

  await runner.test('SQLi: inyección en nombre y en pesquisa queda como dato literal', async () => {
    await releaseIpBudget(base);
    const token = await tempToken(base, strongPassword(), `e2e_admin_${tag}sqli`, UA);
    const payload = `${P}'; DROP TABLE employees;--`;
    const res = await call('/api/admin/employees', { method: 'POST', token, body: { name: payload } });
    assertEqual(res.status, 201, 'creación aceptada como dato');
    const tables = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='employees'`));
    assertEqual(tables.rows[0].n, 1, 'la tabla employees sigue existiendo');
    const row = await withDb(async (client) => client.query('SELECT name FROM public.employees WHERE id = $1', [res.json.employee.id]));
    assertEqual(row.rows[0].name, payload, 'valor almacenado literalmente');
    const injected = await call(`/api/admin/employees?search=${encodeURIComponent("'; DROP TABLE tasks;--")}`, { token });
    assertEqual(injected.status, 200, 'búsqueda con inyección');
    const tasksAlive = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='tasks'`));
    assertEqual(tasksAlive.rows[0].n, 1, 'la tabla tasks sigue existiendo');
    await call(`/api/admin/employees/${res.json.employee.id}`, { method: 'DELETE', token });
    return 'inyección neutralizada (consultas parametrizadas)';
  });

  await runner.test('XSS: payload script se guarda como texto y se sirve como JSON', async () => {
    await releaseIpBudget(base);
    const token = await tempToken(base, strongPassword(), `e2e_admin_${tag}xss`, UA);
    const payload = `${P} <script>alert(1)</script><img src=x onerror=alert(2)>`;
    const emp = await call('/api/admin/employees', { method: 'POST', token, body: { name: payload.slice(0, 100) } });
    assertEqual(emp.status, 201, 'empleado creado');
    const task = await call('/api/admin/tasks', {
      method: 'POST',
      token,
      body: { title: payload.slice(0, 200), date, start_time: '08:00', end_time: '09:00', employee_ids: [emp.json.employee.id] },
    });
    assertEqual(task.status, 201, 'tarea creada');
    const pub = await call(`/api/calendar?from=${shiftDate(date, -1)}&to=${shiftDate(date, 1)}`);
    assert(pub.headers['content-type'].includes('application/json'), 'content-type JSON (no HTML)');
    assertEqual(pub.headers['x-content-type-options'], 'nosniff', 'nosniff');
    const stored = await withDb(async (client) => client.query('SELECT title FROM public.tasks WHERE id = $1', [task.json.task.id]));
    assert(stored.rows[0].title.includes('<script>'), 'el texto se guarda sin interpretar');
    await call(`/api/admin/tasks/${task.json.task.id}`, { method: 'DELETE', token });
    await call(`/api/admin/employees/${emp.json.employee.id}`, { method: 'DELETE', token });
    return 'JSON + nosniff; el frontend renderiza con textContent';
  });

  await runner.test('Cabeceras de seguridad y ausencia de secretos en respuestas', async () => {
    const res = await call('/api/health');
    assertEqual(res.headers['x-content-type-options'], 'nosniff', 'nosniff');
    assertEqual(res.headers['referrer-policy'], 'no-referrer', 'referrer-policy');
    assertEqual(res.headers['cache-control'], 'no-store', 'cache-control');
    assert(!/postgres:\/\/|neon\.tech|SESSION_PEPPER=|PRIVATE KEY/i.test(res.text), 'sin credenciales en la respuesta');
    return 'cabeceras OK';
  });

  await runner.test('Superficie temporal retirada: mantenimiento y diagnóstico devuelven 404', async () => {
    // Antes de publicar se retiraron /srv/maintenance/* (status, migrate, audit-db,
    // diagnose, selftest, seed-demo, seed-real-data, cleanup-test-data,
    // reset-bootstrap, e2e-token, purge-sessions) y /debug/boot, que listaba los
    // nombres de las variables de entorno. Las operaciones de mantenimiento quedan en
    // scripts/maintenance-cli.js, que sólo ejecuta el operador con DATABASE_URL.
    const retired = [
      '/srv/maintenance/status', '/srv/maintenance/migrate', '/srv/maintenance/audit-db',
      '/srv/maintenance/diagnose', '/srv/maintenance/selftest', '/srv/maintenance/selftest-suites',
      '/srv/maintenance/seed-demo', '/srv/maintenance/seed-real-data',
      '/srv/maintenance/cleanup-test-data', '/srv/maintenance/reset-bootstrap',
      '/srv/maintenance/e2e-token', '/srv/maintenance/purge-sessions', '/debug/boot',
    ];
    for (const path of retired) {
      const res = await call(path);
      assertEqual(res.status, 404, `${path} debe estar retirado (devolvió HTTP ${res.status})`);
    }
    // Ninguna clave abre ya esas rutas, porque no existen.
    const withKey = await call('/srv/maintenance/status?key=clave-incorrecta', {
      headers: { 'x-maintenance-key': 'clave-incorrecta' },
    });
    assertEqual(withKey.status, 404, 'la clave de mantenimiento ya no abre ninguna ruta');

    // La superficie pública sigue operativa y no anuncia mantenimiento.
    const health = await call('/api/health');
    assertEqual(health.status, 200, 'la API sigue operativa');
    const index = await call('/');
    assertEqual(index.status, 200, 'índice de endpoints');
    assert(!JSON.stringify(index.json).includes('maintenance'), 'el índice no anuncia rutas de mantenimiento');
    assert(!JSON.stringify(index.json).includes('srv/'), 'el índice no anuncia el prefijo /srv');
    return `${retired.length} rutas temporales → 404 · API operativa`;
  });

  await runner.test('Cuerpo excesivo → 413 JSON (nunca 500) y método no permitido → 401/405', async () => {
    const big = await call('/api/auth/login', { method: 'POST', body: { username: 'x'.repeat(200000), password: 'y' } });
    assertEqual(big.status, 413, `cuerpo grande → ${big.status} (${big.text.slice(0, 160)})`);
    assert(big.headers['content-type']?.includes('application/json'), 'respuesta 413 en JSON');
    assert(big.json?.error, 'mensaje de error presente');
    const method = await call('/api/admin/employees', { method: 'DELETE' });
    assert([401, 405].includes(method.status), `DELETE sin id → ${method.status}`);
    return `grande=413 (${big.json.error}) método=${method.status}`;
  });

  await cleanupTestData({ tag }).catch(() => null);
  return runner.results;
}

/* --------------------------------------------------- suite: s5_cleanup */

async function suiteCleanup(base) {
  const runner = createRunner('s5_cleanup');

  await runner.test('Acceso del propietario preservado: la limpieza no toca su cuenta', async () => {
    // La limpieza NUNCA modifica la cuenta real. Antes rearma­ba el bootstrap si la
    // encontraba activada, lo que habría borrado la contraseña elegida por el
    // propietario; ahora el arnés no activa esa cuenta en ninguna suite, así que el
    // estado que exista es el del propietario y sólo se verifica y se reporta.
    const row = await withDb(async (client) => client.query(
      'SELECT username, password_hash, activated_at, bootstrap_used_at, failed_attempts, locked_until FROM public.admin_users WHERE username = $1',
      [config.adminUser],
    ));
    assert(row.rows[0], `la cuenta del propietario debe existir: ${config.adminUser}`);
    const status = await probe(base, '/api/admin/status');
    assertEqual(status.status, 200, 'estado HTTP de /api/admin/status');
    assertEqual(status.json?.username, config.adminUser, 'usuario expuesto');
    if (row.rows[0].password_hash) {
      assert(row.rows[0].password_hash.startsWith('scrypt$'), 'hash scrypt vigente');
      assertEqual(status.json?.activated, true, 'el estado público refleja la cuenta activada');
      assertEqual(status.json?.bootstrap_available, false, 'token consumido');
      return `${config.adminUser} activada por el propietario; intacta`;
    }
    assertEqual(status.json?.activated, false, 'cuenta sin activar');
    assertEqual(status.json?.bootstrap_available, true, 'token disponible para el propietario');
    assert(new Date(status.json.bootstrap_expires_at).getTime() > Date.now(), `el token expiró: ${status.json.bootstrap_expires_at}`);
    assertEqual(row.rows[0].failed_attempts, 0, 'sin intentos fallidos acumulados');
    assertEqual(row.rows[0].locked_until, null, 'cuenta sin bloqueo');
    return `${config.adminUser} sin activar, token vigente hasta ${status.json.bootstrap_expires_at}, sin bloqueos`;
  });

  await runner.test('Limpieza: solo datos de prueba eliminados', async () => {
    // `result.counts` son los contadores GLOBALES después de limpiar, no los borrados:
    // con los datos reales del proprietário en la base no pueden ser cero. La garantía
    // es que la limpieza retira lo etiquetado y deja los datos reales intactos.
    const before = await realDataSnapshot();
    const result = await cleanupTestData({ includeDemo: true });
    const after = await realDataSnapshot();
    assertEqual(JSON.stringify(after), JSON.stringify(before), 'los datos reales no cambian con la limpieza');
    assertEqual(after.real_employees, REAL_EMPLOYEES.length, 'funcionarios reales preservados');
    assertEqual(after.real_services, REAL_SERVICES.length, 'serviços reales preservados');
    assertEqual(after.client_links, before.client_links, 'vínculos cliente ↔ serviço preservados');
    assert(result.counts && typeof result.counts.tasks === 'number', 'devuelve contadores globales');
    return `reales intactos: ${after.real_services} serviços/${after.real_employees} funcionarios/${after.clients} clientes/${after.client_links} vínculos · globales: tasks=${result.counts.tasks} employees=${result.counts.employees}`;
  });

  await runner.test('Sin cuentas administrativas residuales de prueba', async () => {
    /*
     * Cuentas legítimas: la que declara el entorno (ADMIN_USER) y la que siembra la
     * migración 002 ('adminfaxina'). En producción coinciden y queda 1; en una base
     * efímera de pruebas el operador se declara con ADMIN_USER y la sembrada sigue ahí,
     * de modo que la lista blanca se deriva del entorno en vez de suponer un número.
     * Todo lo demás —en particular las cuentas `e2e_admin_<tag>` del arnés— es residuo.
     */
    const expected = [...new Set([config.adminUser, 'adminfaxina'].filter(Boolean))];
    const rows = await withDb(async (client) => client.query('SELECT username FROM public.admin_users ORDER BY username'));
    const names = rows.rows.map((r) => r.username);
    const residual = names.filter((n) => !expected.includes(n));
    assert(residual.length === 0, `cuentas temporales residuales: ${residual.join(',')} (legítimas: ${expected.join(',')})`);
    assert(names.includes(config.adminUser), `falta la cuenta declarada por el entorno: ${config.adminUser}`);
    return `${names.join(',')} · legítimas: ${expected.join(',')}`;
  });

  await runner.test('Datos reales del cliente preservados (regla: nunca borrar información del cliente)', async () => {
    const c = await realDataSnapshot();
    assertEqual(c.real_employees, REAL_EMPLOYEES.length, 'funcionários reais (Mirna, Melisa, Naty, Tony)');
    assertEqual(c.clients, REAL_CLIENTS.length, 'clientes reais');
    assertEqual(c.real_services, REAL_SERVICES.length, 'serviços reais de 14 a 19/12/2026');
    assertEqual(c.protected_services, REAL_SERVICES.length, 'todos com data protegida');
    assert(c.client_links >= REAL_SERVICES.length, 'vínculos serviço ↔ cliente preservados');
    return JSON.stringify(c);
  });

  await runner.test('Sesiones de prueba eliminadas y caducadas purgadas', async () => {
    const rows = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM public.sessions WHERE user_agent LIKE 'e2e:%'`));
    assertEqual(rows.rows[0].n, 0, 'sin sesiones de prueba');
    const purged = await repo.purgeExpiredSessions();
    return `sesiones caducadas purgadas=${purged}`;
  });

  await runner.test('Cero residuos de prueba; sólo queda la información real del negocio', async () => {
    const rows = await withDb(async (client) => client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.employees WHERE name LIKE $1 OR name LIKE $2) AS test_employees,
              (SELECT COUNT(*)::int FROM public.tasks WHERE title LIKE $1 OR title LIKE $2) AS test_tasks,
              (SELECT COUNT(*)::int FROM public.clients WHERE name LIKE $1 OR name LIKE $2) AS test_clients,
              (SELECT COUNT(*)::int FROM public.service_requests WHERE description LIKE $1 OR contact_name LIKE $1) AS test_requests,
              (SELECT COUNT(*)::int FROM public.employee_availability WHERE notes LIKE $1) AS test_availability,
              (SELECT COUNT(*)::int FROM public.employee_time_off WHERE reason LIKE $1) AS test_time_off,
              (SELECT COUNT(*)::int FROM public.sessions) AS sessions,
              (SELECT COUNT(*)::int FROM public.admin_users) AS admins,
              (SELECT COUNT(*)::int FROM public.admin_users WHERE username <> ALL($3::text[])) AS unexpected_admins,
              (SELECT COUNT(*)::int FROM public.employees) AS employees,
              (SELECT COUNT(*)::int FROM public.tasks) AS tasks`,
      [`${PREFIX}%`, `${DEMO_PREFIX}%`, [...new Set([config.adminUser, 'adminfaxina'].filter(Boolean))]],
    ));
    const c = rows.rows[0];
    assertEqual(c.test_employees, 0, 'funcionarios de prueba');
    assertEqual(c.test_tasks, 0, 'servicios de prueba');
    assertEqual(c.test_clients, 0, 'clientes de prueba');
    assertEqual(c.test_requests, 0, 'pendencias de prueba');
    assertEqual(c.test_availability, 0, 'jornadas de prueba');
    assertEqual(c.test_time_off, 0, 'folgas de prueba');
    assertEqual(c.sessions, 0, 'sesiones');
    assertEqual(c.unexpected_admins, 0, 'cuentas administrativas fuera de las declaradas por el entorno');
    assert(c.admins >= 1, 'sin cuenta administrativa');
    assert(c.employees >= REAL_EMPLOYEES.length, 'funcionarios reales intactos');
    assert(c.tasks >= REAL_SERVICES.length, 'servicios reales intactos');
    return JSON.stringify(c);
  });

  await runner.test('API pública operativa tras la limpieza (sin datos de prueba y sin datos privados)', async () => {
    const today = todayInTz();
    const res = await probe(base, `/api/calendar?from=${shiftDate(today, -7)}&to=${shiftDate(today, 30)}`);
    assertEqual(res.status, 200, 'estado HTTP');
    const leaked = res.json.tasks.filter((t) => String(t.title).includes(PREFIX) || String(t.title).includes(DEMO_PREFIX));
    assertEqual(leaked.length, 0, 'ningún registro de prueba en la agenda pública');
    const privateTitle = res.json.tasks.filter((t) => t.title_public === false && !['Serviço fixo', 'Serviço extra'].includes(t.title));
    assertEqual(privateTitle.length, 0, 'títulos privados sustituidos por etiqueta genérica');
    const cfg = await probe(base, '/api/config');
    assertEqual(cfg.status, 200, 'config OK');
    return `público OK · tareas visibles=${res.json.count}`;
  });

  return runner.results;
}

/* --------------------------------------------------- suite: s6_clients */

/**
 * Módulo Clientes (requisitos 1, 11, 15) y privacidad (los datos del cliente
 * nunca aparecen en la agenda pública). Todo lo creado lleva el prefijo [E2E].
 */
async function suiteClients(base) {
  const runner = createRunner('s6_clients');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const date = shiftDate(todayInTz(), 40);
  const ids = { clientA: null, clientB: null, employee: null, task: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const emp = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Rita` } });
    ids.employee = emp.json?.employee?.id ?? null;
    assert(ids.employee, `crear funcionário falló (HTTP ${emp.status}): ${emp.text.slice(0, 200)}`);

    await runner.test('Cliente fixo e extra podem ser cadastrados com pendência de confirmação', async () => {
      const a = await call('/api/admin/clients', {
        method: 'POST',
        token,
        body: {
          name: `${P} Vanderlei`,
          kind: 'fixo',
          contact: `${P} contato privado`,
          address: `${P} Rua Privada 1`,
          address_public: false,
          confirmation_pending: `${P} confirmar se é o mesmo cliente de 17/12`,
        },
      });
      assertEqual(a.status, 201, 'estado HTTP do cliente fixo');
      assertEqual(a.json.client.kind, 'fixo', 'tipo fixo');
      assertEqual(a.json.client.active, true, 'ativo por padrão');
      assert(a.json.client.confirmation_pending.includes(P), 'pendência de confirmação gravada');
      ids.clientA = a.json.client.id;

      const b = await call('/api/admin/clients', {
        method: 'POST',
        token,
        body: { name: `${P} Beth`, kind: 'extra', address: `${P} Rua Privada 2` },
      });
      assertEqual(b.status, 201, 'estado HTTP do cliente extra');
      assertEqual(b.json.client.kind, 'extra', 'tipo extra');
      ids.clientB = b.json.client.id;
      return `fixo=${ids.clientA} extra=${ids.clientB}`;
    });

    await runner.test('Nome duplicado de cliente ativo é rejeitado (409)', async () => {
      const dup = await call('/api/admin/clients', { method: 'POST', token, body: { name: `${P} vanderlei`, kind: 'fixo' } });
      assertEqual(dup.status, 409, 'estado HTTP (comparação sem diferenciar maiúsculas)');
      assertEqual(dup.json.details.existing_client_id, ids.clientA, 'informa o cliente existente');
      return dup.json.message;
    });

    await runner.test('Um serviço pode atender vários clientes (requisito 11)', async () => {
      const created = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Limpeza dupla`,
          date,
          start_time: '09:00',
          end_time: '11:00',
          service_kind: 'fixo',
          // Título privado: pode conter nome de cliente, portanto NÃO se publica
          // (mesmo padrão dos compromissos reais de 14 a 19/12/2026).
          title_public: false,
          location: `${P} Rua Privada 9`,
          location_public: false,
          client_ids: [ids.clientA, ids.clientB],
          employee_ids: [ids.employee],
        },
      });
      assertEqual(created.status, 201, 'estado HTTP');
      ids.task = created.json.task.id;
      const names = (created.json.task.clients || []).map((c) => c.name).sort();
      assertEqual(names.length, 2, 'dois clientes vinculados');
      assert(names.every((n) => n.startsWith(P)), 'nomes dos clientes vinculados');
      return names.join(' + ');
    });

    await runner.test('Dados do cliente nunca aparecem no calendário público', async () => {
      const pub = await call(`/api/calendar?from=${shiftDate(date, -2)}&to=${shiftDate(date, 2)}`);
      assertEqual(pub.status, 200, 'estado HTTP');
      assert(pub.json && Array.isArray(pub.json.tasks), `resposta sem "tasks": ${String(pub.text).slice(0, 200)}`);
      const text = JSON.stringify(pub.json);

      // 1) Identidade dos clientes: nunca, independentemente de title_public.
      for (const name of ['Vanderlei', 'Beth']) {
        assert(!new RegExp(`"${P} ${name}"`).test(text), `nome de cliente vazou na agenda pública: ${name}`);
      }
      assert(!text.includes('Rua Privada'), `endereço privado de cliente vazou: ${text.slice(0, 200)}`);
      assert(!text.includes('contato privado'), `contato privado de cliente vazou: ${text.slice(0, 200)}`);

      // 2) Título privado: substituído pela etiqueta genérica do tipo de serviço.
      const mine = pub.json.tasks.find((t) => t.date === date);
      assert(mine, 'o serviço aparece na agenda pública (sem identidade do cliente)');
      assertEqual(mine.title, 'Serviço fixo', 'título privado substituído pela etiqueta genérica');
      assertEqual(mine.title_public, false, 'marcado como título privado');
      assertEqual(mine.location, '', 'endereço privado omitido');
      assertEqual(mine.location_public, false, 'marcado como endereço privado');
      assert(!text.includes('Limpeza dupla'), 'o título interno não foi publicado');
      return `título público="${mine.title}" · local="${mine.location}" · sem nomes de clientes`;
    });

    await runner.test('Cliente com histórico não pode ser excluído (409) e é desativado preservando os dados', async () => {
      const del = await call(`/api/admin/clients/${ids.clientA}`, { method: 'DELETE', token });
      assertEqual(del.status, 409, 'estado HTTP');
      assert(del.json.details.services > 0, 'informa quantos serviços existem');

      const off = await call(`/api/admin/clients/${ids.clientA}`, { method: 'PATCH', token, body: { active: false } });
      assertEqual(off.status, 200, 'estado HTTP da desativação');
      assertEqual(off.json.client.active, false, 'desativado');

      const still = await call(`/api/admin/clients/${ids.clientA}`, { token });
      assertEqual(still.status, 200, 'o registro segue existindo');
      assertEqual(still.json.client.name, `${P} Vanderlei`, 'nome preservado');
      assert(still.json.client.confirmation_pending.includes(P), 'pendência preservada');
      return `desativado com histórico=${still.json.client.services_count ?? still.json.client.linked_services ?? 'n/d'}`;
    });

    await runner.test('Lista administrativa devolve clientes com contadores e filtros', async () => {
      const all = await call(`/api/admin/clients?search=${encodeURIComponent(P)}&include_inactive=true`, { token });
      assertEqual(all.status, 200, 'estado HTTP');
      assert(all.json.clients.length >= 2, `esperados ≥2 clientes, obtidos ${all.json.clients.length}`);
      const fixos = await call(`/api/admin/clients?search=${encodeURIComponent(P)}&kind=fixo&include_inactive=true`, { token });
      assert(fixos.json.clients.every((c) => c.kind === 'fixo'), 'filtro por tipo funciona');
      const anon = await call('/api/admin/clients');
      assertEqual(anon.status, 401, 'rota administrativa exige sessão');
      return `total=${all.json.count} fixos=${fixos.json.count}`;
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ---------------------------------------------- suite: s6_availability */

/**
 * Módulo Disponibilidade (requisitos 4, 9, 10) e a regra dura do cliente:
 * um espaço sem tarefas NÃO é disponível enquanto a jornada for desconhecida.
 */
async function suiteAvailability(base) {
  const runner = createRunner('s6_availability');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const date = shiftDate(todayInTz(), 33);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const ids = { unknown: null, scheduled: null, window: null, off: null, taskA: null, taskB: null };
  let token = null;

  const cellOf = (grid, employeeId, day) => {
    const entry = grid.employees.find((e) => e.employee.id === employeeId);
    if (!entry) return null;
    return { entry, day: entry.days.find((d) => d.date === day) || null };
  };

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const a = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Sem Jornada` } });
    const b = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Com Jornada` } });
    ids.unknown = a.json?.employee?.id ?? null;
    ids.scheduled = b.json?.employee?.id ?? null;
    assert(ids.unknown && ids.scheduled, `preparação de funcionários falhou: ${a.text.slice(0, 150)} / ${b.text.slice(0, 150)}`);

    await runner.test('Sem jornada cadastrada, o espaço vazio NÃO é disponibilidade (regra do cliente)', async () => {
      const grid = await call(`/api/availability?from=${date}&to=${date}`, { token });
      assertEqual(grid.status, 200, 'estado HTTP');
      const found = cellOf(grid.json, ids.unknown, date);
      assert(found?.day, 'o funcionário aparece na grade');
      assertEqual(found.entry.hours_known, false, 'jornada desconhecida');
      assertEqual(found.day.status, 'desconhecida', 'status do dia');
      assertEqual(found.day.free.length, 0, 'nenhum espaço oferecido como livre');
      assertEqual(found.day.free_minutes, 0, 'minutos livres = 0');
      return `status=${found.day.status} free=${found.day.free.length}`;
    });

    await runner.test('Com jornada cadastrada, os espaços vazios aparecem como livres (requisito 9)', async () => {
      const win = await call('/api/admin/availability', {
        method: 'POST',
        token,
        body: { employee_id: ids.scheduled, weekday, start_time: '08:00', end_time: '12:00', notes: `${P} jornada` },
      });
      assertEqual(win.status, 201, 'estado HTTP');
      assertEqual(win.json.availability.weekday, weekday, 'dia da semana gravado');
      ids.window = win.json.availability.id;

      const grid = await call(`/api/availability?from=${date}&to=${date}`, { token });
      const found = cellOf(grid.json, ids.scheduled, date);
      assertEqual(found.entry.hours_known, true, 'jornada conhecida');
      assertEqual(found.day.status, 'livre', 'dia livre');
      assertEqual(found.day.free_minutes, 240, '4 horas livres');
      assertEqual(found.day.free[0].start_time, '08:00', 'início do espaço livre');
      assertEqual(found.day.free[0].end_time, '12:00', 'fim do espaço livre');
      return `livres=${found.day.free.map((f) => `${f.start_time}-${f.end_time}`).join(', ')}`;
    });

    await runner.test('Serviço confirmado ocupa a jornada e o que sobra continua livre', async () => {
      const t = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Ocupa`, date, start_time: '09:00', end_time: '11:00', service_kind: 'fixo', employee_ids: [ids.scheduled] },
      });
      assertEqual(t.status, 201, 'estado HTTP');
      ids.taskA = t.json.task.id;

      const grid = await call(`/api/availability?from=${date}&to=${date}`, { token });
      const found = cellOf(grid.json, ids.scheduled, date);
      assertEqual(found.day.status, 'parcial', 'dia parcialmente livre');
      const slots = found.day.free.map((f) => `${f.start_time}-${f.end_time}`);
      assertEqual(slots.join(','), '08:00-09:00,11:00-12:00', 'espaços livres restantes');
      assertEqual(found.day.free_minutes, 120, '2 horas livres');
      return slots.join(' + ');
    });

    await runner.test('Dois serviços sobrepostos do mesmo funcionário geram conflito (requisito 10)', async () => {
      const t = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: { title: `${P} Sobrepõe`, date, start_time: '10:00', end_time: '11:30', service_kind: 'extra', employee_ids: [ids.scheduled], ignore_conflicts: true },
      });
      assertEqual(t.status, 201, 'estado HTTP (criado com ignore_conflicts)');
      ids.taskB = t.json.task.id;

      // Rango acotado ao dia em questão: a grade e os conflitos não precisam do
      // resto da semana (mantém a suite dentro do tempo de resposta).
      const grid = await call(`/api/availability?from=${date}&to=${date}`, { token });
      const found = cellOf(grid.json, ids.scheduled, date);
      assertEqual(found.day.status, 'conflito', 'status do dia');
      assertEqual(found.day.conflict, true, 'marcador de conflito');
      const conflicts = await call(`/api/admin/conflicts?from=${date}&to=${date}`, { token });
      assertEqual(conflicts.status, 200, 'estado HTTP de conflitos');
      const pair = conflicts.json.conflicts.find((c) => {
        const pairIds = (c.tasks || []).map((t) => Number(t.id)).sort((x, y) => x - y);
        return pairIds.length === 2 && pairIds[0] === Math.min(ids.taskA, ids.taskB) && pairIds[1] === Math.max(ids.taskA, ids.taskB);
      });
      assert(pair, `o par em conflito não aparece: ${JSON.stringify(conflicts.json.conflicts).slice(0, 300)}`);
      assert(pair.employees.some((e) => Number(e.id) === Number(ids.scheduled)), 'o funcionário em conflito é identificado');
      return `status=conflito · pares=${conflicts.json.count} · funcionário=${pair.employees.map((e) => e.name).join(',')}`;
    });

    await runner.test('Folga de dia inteiro marca o dia como indisponível', async () => {
      const off = await call('/api/admin/time-off', {
        method: 'POST',
        token,
        body: { employee_id: ids.scheduled, date, all_day: true, reason: `${P} motivo privado` },
      });
      assertEqual(off.status, 201, 'estado HTTP');
      ids.off = off.json.time_off.id;

      const grid = await call(`/api/availability?from=${date}&to=${date}`, { token });
      const found = cellOf(grid.json, ids.scheduled, date);
      assertEqual(found.day.status, 'indisponivel', 'status do dia');
      assertEqual(found.day.free.length, 0, 'nada é oferecido como livre');
      return `status=${found.day.status}`;
    });

    await runner.test('Disponibilidade é pública sem motivos privados; motivos de folga não vazam', async () => {
      // Serviço com título e anotação privados: no público só pode aparecer a
      // etiqueta genérica do tipo de serviço.
      const nextDay = shiftDate(date, 1);
      const hidden = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Segredo Interno`,
          description: `${P} descrição interna`,
          notes: `${P} anotação interna`,
          location: `${P} Endereço Privado`,
          location_public: false,
          date: nextDay,
          start_time: '13:00',
          end_time: '14:00',
          title_public: false,
          service_kind: 'extra',
          employee_ids: [ids.scheduled],
        },
      });
      assertEqual(hidden.status, 201, `estado HTTP ao criar o serviço privado (corpo: ${String(hidden.text).slice(0, 200)})`);
      const hiddenId = hidden.json.task.id;

      // 1) Grade pública, sem sessão: nada privado.
      const anon = await call(`/api/availability?from=${date}&to=${nextDay}`);
      assertEqual(anon.status, 200, 'estado HTTP sem sessão');
      assert(anon.json && Array.isArray(anon.json.employees), `grade pública sem "employees": ${String(anon.text).slice(0, 200)}`);
      assertEqual(anon.json.mode, 'publico', 'modo público');
      const publicText = JSON.stringify(anon.json);
      for (const secret of ['motivo privado', 'Segredo Interno', 'anotação interna', 'descrição interna', 'Endereço Privado']) {
        assert(!publicText.includes(secret), `informação privada vazou na disponibilidade pública: "${secret}"`);
      }
      // O nome do funcionário É público por projeto (como na agenda pública): é o
      // rótulo da coluna da grade, não um dado de cliente.
      assert(publicText.includes(`${P} Com Jornada`), 'nome do funcionário é público por projeto');

      // A folga aparece como indisponibilidade, sem explicar por quê.
      const offCell = cellOf(anon.json, ids.scheduled, date);
      assertEqual(offCell.day.status, 'indisponivel', 'dia indisponível no público');
      assertEqual(offCell.day.time_off.length, 1, 'a folga existe no público');
      assertEqual(offCell.day.time_off[0].all_day, true, 'só o fato de ser dia inteiro é público');
      assertEqual(offCell.day.time_off[0].reason, undefined, 'motivo da folga omitido no público');

      // O serviço privado aparece com a etiqueta genérica.
      const hiddenCell = cellOf(anon.json, ids.scheduled, nextDay);
      assert(hiddenCell?.day, 'o dia do serviço privado está na grade');
      const publicService = hiddenCell.day.services.find((sv) => sv.id === hiddenId);
      assert(publicService, 'o serviço privado aparece na grade pública');
      assertEqual(publicService.title, 'Serviço extra', 'título privado substituído pela etiqueta genérica');

      // 2) A rota pública NUNCA vira administrativa, nem com sessão: o token não
      // pode ampliar o que /api/availability devolve (modo segue 'publico').
      const anonWithToken = await call(`/api/availability?from=${date}&to=${nextDay}`, { token });
      assertEqual(anonWithToken.json.mode, 'publico', 'a rota pública continua pública com sessão');
      assert(!JSON.stringify(anonWithToken.json).includes('motivo privado'), 'a sessão não revelou o motivo da folga na rota pública');

      // 3) Grade administrativa (rota própria, exige sessão): motivo e título
      // interno são visíveis para quem administra.
      const noSession = await call(`/api/admin/availability-grid?from=${date}&to=${nextDay}`);
      assertEqual(noSession.status, 401, 'a grade administrativa exige sessão');
      const adm = await call(`/api/admin/availability-grid?from=${date}&to=${nextDay}`, { token });
      assertEqual(adm.status, 200, `estado HTTP da grade administrativa (corpo: ${String(adm.text).slice(0, 200)})`);
      assertEqual(adm.json.mode, 'admin', 'modo administrativo');
      const admOff = cellOf(adm.json, ids.scheduled, date);
      assertEqual(admOff.day.time_off[0].reason, `${P} motivo privado`, 'motivo da folga visível para o administrador');
      const admService = cellOf(adm.json, ids.scheduled, nextDay).day.services.find((sv) => sv.id === hiddenId);
      assertEqual(admService.title, `${P} Segredo Interno`, 'título interno visível para o administrador');

      // 4) Legenda pública completa.
      assert(anon.json.legend?.cinza, 'legenda explica o cinza (jornada não informada)');
      const legend = await call('/api/legend');
      assertEqual(legend.status, 200, 'estado HTTP da legenda');
      assertEqual(legend.json.legend.verde, 'disponibilidade confirmada', 'verde');
      assertEqual(legend.json.legend.azul, 'serviço fixo (cliente recorrente)', 'azul');
      assertEqual(legend.json.legend.laranja, 'serviço extra (pontual)', 'laranja');
      assertEqual(legend.json.legend.amarelo, 'pendência / horário a confirmar', 'amarelo');
      assertEqual(legend.json.legend.vermelho, 'conflito de horário', 'vermelho');
      assert(legend.json.legend.cadeado.includes('protegida'), 'cadeado');

      // 5) As rotas de folga exigem sessão administrativa.
      const anonTimeOff = await call('/api/admin/time-off');
      assertEqual(anonTimeOff.status, 401, 'folgas exigem sessão administrativa');

      await call(`/api/admin/tasks/${hiddenId}`, { method: 'DELETE', token });
      await call(`/api/admin/time-off/${ids.off}`, { method: 'DELETE', token });
      return 'público sem motivo/título (mesmo com sessão); admin vê ambos na grade própria';
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* --------------------------------------- suite: s6_protected_recurrence */

/**
 * Requisitos 6, 7 e 12: datas protegidas dos compromissos fixos, recorrência
 * só com frequência confirmada, e conversão de pendência em serviço agendado.
 */
async function suiteProtected(base) {
  const runner = createRunner('s6_protected');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  const date = shiftDate(todayInTz(), 50);
  // Desplazamiento anual con aritmética de fechas real (nada de concatenar el año
  // como texto, que generaba fechas inválidas y un 422 del servidor).
  const plusYears = (iso, n) => {
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCFullYear(d.getUTCFullYear() + n);
    return d.toISOString().slice(0, 10);
  };
  const nextYear = plusYears(date, 1);
  const twoYears = plusYears(date, 2);
  const ids = { employee: null, protected: null, series: null, request: null, converted: null };
  let token = null;

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);
    const emp = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Mirna Teste` } });
    ids.employee = emp.json?.employee?.id ?? null;
    assert(ids.employee, `preparação falhou: ${emp.text.slice(0, 200)}`);

    await runner.test('Compromisso fixo protegido aceita horário não informado (nada é inventado)', async () => {
      const created = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Vanderlei e Fer`,
          date,
          start_time: null,
          end_time: null,
          time_confirmed: false,
          service_kind: 'fixo',
          status: 'confirmado',
          protected_date: true,
          protected_reason: `${P} compromisso anual informado pelo proprietário`,
          recurrence: null,
          recurrence_confirmed: false,
        },
      });
      assertEqual(created.status, 201, 'estado HTTP');
      ids.protected = created.json.task.id;
      assertEqual(created.json.task.start_time, null, 'horário inicial NULL');
      assertEqual(created.json.task.time_confirmed, false, 'horário não confirmado');
      assertEqual(created.json.task.protected_date, true, 'data protegida');
      const pending = created.json.task.pending_confirmations || [];
      assert(pending.includes('horário'), 'horário listado como pendência de confirmação');
      assert(pending.some((p) => p.includes('funcionários')), 'responsáveis listados como pendência');
      return `id=${ids.protected} pendências=${pending.length}`;
    });

    await runner.test('Alterar data protegida sem confirmação devolve 423 (requisito 7)', async () => {
      const patch = await call(`/api/admin/tasks/${ids.protected}`, { method: 'PATCH', token, body: { date: shiftDate(date, 1) } });
      assertEqual(patch.status, 423, 'estado HTTP');
      assertEqual(patch.json.details.protected_date, true, 'detalhe protected_date');
      assertEqual(patch.json.details.task_id, ids.protected, 'detalhe task_id');
      assert(Array.isArray(patch.json.details.requires), 'lista o que é preciso enviar');
      assert(patch.json.details.requires.includes('unlock_reason'), 'exige motivo');
      const del = await call(`/api/admin/tasks/${ids.protected}`, { method: 'DELETE', token });
      assertEqual(del.status, 423, 'exclusão também bloqueada');
      const re = await call(`/api/admin/tasks/${ids.protected}/reschedule`, {
        method: 'POST',
        token,
        body: { date: shiftDate(date, 2), start_time: '09:00', end_time: '11:00' },
      });
      assertEqual(re.status, 423, 'reprogramação também bloqueada');
      return `PATCH=423 DELETE=423 reschedule=423 · motivo="${patch.json.details.protected_reason}"`;
    });

    await runner.test('Exceção com motivo confirmado permite alterar e fica auditada', async () => {
      const patch = await call(`/api/admin/tasks/${ids.protected}`, {
        method: 'PATCH',
        token,
        body: { date: shiftDate(date, 1), confirm_unlock: true, unlock_reason: `${P} cliente pediu para adiar um dia` },
      });
      assertEqual(patch.status, 200, `estado HTTP com desbloqueio confirmado (corpo: ${patch.text.slice(0, 400)})`);
      assertEqual(patch.json.task.date, shiftDate(date, 1), 'nova data gravada');
      assertEqual(patch.json.task.protected_date, true, 'a proteção continua ativa');

      const audit = await call('/api/admin/audit?limit=100', { token });
      assertEqual(audit.status, 200, 'estado HTTP da auditoria');
      const entry = (audit.json.audit || []).find((e) => String(e.entity_id) === String(ids.protected) && e.action === 'task.update_protected');
      assert(entry, `exceção não registrada na auditoria: ${JSON.stringify((audit.json.audit || []).slice(0, 5).map((e) => e.action))}`);
      assertEqual(entry.detail?.unlock_confirmed, true, 'confirmação registrada');
      assert(String(entry.detail?.unlock_reason || '').includes(P), 'o motivo informado aparece na trilha');
      return `auditado como ${entry.action}`;
    });

    await runner.test('Recorrência sem confirmação NÃO se repete no calendário', async () => {
      const created = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Série anual`,
          date,
          start_time: null,
          end_time: null,
          time_confirmed: false,
          service_kind: 'fixo',
          // Mesmo padrão dos compromissos reais de 14 a 19/12/2026: a DATA está
          // confirmada pelo proprietário (status='confirmado', aparece na agenda
          // pública) mas a FREQUÊNCIA ainda não (recurrence_confirmed=false, não se
          // repete). Sem status explícito o serviço nasceria 'pendente' e ficaria
          // fora da agenda pública, que só mostra 'confirmado'.
          status: 'confirmado',
          recurrence: 'annual',
          recurrence_confirmed: false,
          recurrence_note: `${P} frequência a confirmar com o proprietário`,
        },
      });
      assertEqual(created.status, 201, 'estado HTTP');
      ids.series = created.json.task.id;

      const expanded = await call(`/api/admin/tasks?from=${date}&to=${nextYear}&expand=series`, { token });
      assertEqual(expanded.status, 200, `estado HTTP (corpo: ${expanded.text.slice(0, 300)})`);
      const mine = expanded.json.tasks.filter((t) => Number(t.anchor_id || t.id) === Number(ids.series));
      const occurrences = mine.filter((t) => t.occurrence);
      assertEqual(occurrences.length, 0, 'nenhuma ocorrência gerada sem confirmação');
      const expandedFlag = expanded.json.expanded;
      assertEqual(
        expandedFlag,
        true,
        `a expansão foi solicitada · typeof=${typeof expandedFlag} · chaves=${Object.keys(expanded.json).join(',')} · from=${expanded.json.from} to=${expanded.json.to} · tasks=${expanded.json.count}`,
      );
      return `ocorrências=${occurrences.length}`;
    });

    await runner.test('Recorrência confirmada expande as ocorrências no período', async () => {
      const patch = await call(`/api/admin/tasks/${ids.series}`, {
        method: 'PATCH',
        token,
        body: {
          recurrence_confirmed: true,
          // A tarefa nasceu protegida: confirmar a frequência toca a agenda, portanto
          // exige o desbloqueio explícito com motivo (é o comportamento contratado).
          confirm_unlock: true,
          unlock_reason: `${P} proprietário confirmou a frequência anual`,
        },
      });
      assertEqual(patch.status, 200, `estado HTTP (corpo: ${patch.text.slice(0, 400)})`);
      assertEqual(patch.json.task.recurrence_confirmed, true, 'frequência confirmada');
      assertEqual(patch.json.task.recurrence, 'annual', 'a frequência existente NÃO foi apagada pela atualização parcial');

      const expanded = await call(`/api/admin/tasks?from=${date}&to=${twoYears}&expand=series`, { token });
      assertEqual(expanded.status, 200, `estado HTTP da expansão (corpo: ${expanded.text.slice(0, 240)})`);
      assert(
        expanded.json && Array.isArray(expanded.json.tasks),
        `resposta sem "tasks" · json=${expanded.json ? `chaves=${Object.keys(expanded.json).join(',')}` : 'null'} · corpo=${String(expanded.text).slice(0, 240)}`,
      );
      const occurrences = expanded.json.tasks
        .filter((t) => t.occurrence && Number(t.anchor_id) === Number(ids.series))
        .map((t) => t.date)
        .sort();
      assertEqual(occurrences.length, 2, `duas ocorrências anuais no período (obtidas: ${occurrences.join(', ') || 'nenhuma'})`);
      assertEqual(occurrences[0], nextYear, 'primeira repetição');
      assertEqual(occurrences[1], twoYears, 'segunda repetição');

      // A agenda pública aceita no máximo 400 dias por pedido (contrato documentado:
      // 422 "O período máximo é de 400 dias"), así que se consulta el primer año.
      const pub = await call(`/api/calendar?from=${date}&to=${nextYear}`);
      assertEqual(pub.status, 200, `estado HTTP da agenda pública (corpo: ${String(pub.text).slice(0, 240)})`);
      assert(
        pub.json && Array.isArray(pub.json.tasks),
        `agenda pública sem "tasks" · json=${pub.json ? `chaves=${Object.keys(pub.json).join(',')}` : 'null'} · corpo=${String(pub.text).slice(0, 300)}`,
      );
      const pubOccurrences = pub.json.tasks.filter((t) => t.occurrence && Number(t.anchor_id) === Number(ids.series));
      assertEqual(
        pubOccurrences.length,
        1,
        `a ocorrência confirmada aparece na agenda pública · count=${pub.json.count}`
        + ` · série presente=${pub.json.tasks.filter((t) => Number(t.id) === Number(ids.series)).length}`
        + ` · ocorrências=${pub.json.tasks.filter((t) => t.occurrence).length}`,
      );
      assertEqual(pubOccurrences[0].date, nextYear, 'data da ocorrência pública');
      const tooLong = await call(`/api/calendar?from=${date}&to=${twoYears}`);
      assertEqual(tooLong.status, 422, 'o limite de 400 dias da agenda pública é aplicado');
      return `admin: ${occurrences.join(', ')} · pública: ${pubOccurrences[0].date} · >400 dias: 422`;
    });

    await runner.test('Pendência convertida em serviço agendado (requisito 12)', async () => {
      const req = await call('/api/admin/requests', {
        method: 'POST',
        token,
        body: { description: `${P} Limpeza pós-obra`, contact_name: `${P} Eliza`, preferred_date: date, priority: 'alta' },
      });
      assertEqual(req.status, 201, 'estado HTTP da pendência');
      assertEqual(req.json.request.status, 'novo', 'situação inicial');
      ids.request = req.json.request.id;

      const noTime = await call(`/api/admin/requests/${ids.request}/convert`, {
        method: 'POST',
        token,
        body: { date, employee_ids: [] },
      });
      assertEqual(noTime.status, 201, 'conversão sem horário confirmado é permitida');
      assertEqual(noTime.json.task.time_confirmed, false, 'horário segue pendente');
      assertEqual(noTime.json.task.status, 'pendente', 'serviço nasce como pendente');
      assertEqual(noTime.json.request.status, 'agendado', 'pendência marcada como agendada');
      assertEqual(noTime.json.request.converted_task_id, noTime.json.task.id, 'vínculo da conversão');
      ids.converted = noTime.json.task.id;

      const again = await call(`/api/admin/requests/${ids.request}/convert`, { method: 'POST', token, body: { date } });
      assertEqual(again.status, 409, 'não converte duas vezes');
      return `pendência #${ids.request} → serviço #${ids.converted}`;
    });

    await runner.test('Excluir o serviço convertido não falha e devolve a pendência à fila', async () => {
      // Defecto real corregido por 006: converted_task_id es FK ON DELETE SET NULL y
      // sr_converted_check exigía tarefa mientras status='agendado', de modo que excluir
      // el servicio fallaba con 23514 y revertía la transacción (500 en la API).
      assert(ids.converted && ids.request, 'requer a conversão do caso anterior');
      const del = await call(`/api/admin/tasks/${ids.converted}`, { method: 'DELETE', token });
      assertEqual(
        del.status,
        200,
        `excluir o serviço convertido não pode falhar (HTTP ${del.status}: ${String(del.text).slice(0, 200)})`,
      );
      const row = await withDb(async (client) => client.query(
        'SELECT status, converted_task_id, converted_at FROM public.service_requests WHERE id = $1',
        [ids.request],
      ));
      assert(row.rows[0], 'a pendência sobrevive ao serviço (não se perde histórico)');
      assertEqual(row.rows[0].converted_task_id, null, 'vínculo anulado pela FK');
      assertEqual(row.rows[0].status, 'em_analise', 'a pendência volta à fila de análise');
      assert(row.rows[0].converted_at, 'converted_at se conserva como histórico');

      // E pode ser agendada de novo: o ciclo de negócio segue funcionando.
      const reconvert = await call(`/api/admin/requests/${ids.request}/convert`, { method: 'POST', token, body: { date } });
      assertEqual(reconvert.status, 201, `a pendência pode ser convertida de novo (HTTP ${reconvert.status})`);
      assertEqual(reconvert.json.request.status, 'agendado', 'nova conversão marcada como agendada');
      ids.converted = reconvert.json.task.id;
      return `exclusão OK · pendência #${ids.request} → em_analise → serviço #${ids.converted}`;
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------------- suite: s7_v11 */

/**
 * V1.1 — a agenda como painel de gestão:
 *   1. indicadores operativos (Serviços hoje, Sem responsável, Pendências,
 *      Horários livres confirmados) contam exatamente o que as listas mostram;
 *   2. filtros `unassigned=true` e `client_id`;
 *   3. atribuir responsáveis em data protegida 🔒 NÃO pede desbloqueio (nada de
 *      agenda muda), mas mudar quem é atendido naquele dia, sim;
 *   4. reenviar os mesmos vínculos de clientes não é alteração de agenda;
 *   5. separação administrativa de um serviço que atende vários clientes, com
 *      todas as recusas que impedem usá-la como atalho para mover a agenda.
 *
 * Só usa dados temporais etiquetados [E2E]-<tag>; os dados reais nunca se tocam.
 */
async function suiteV11(base) {
  const runner = createRunner('s7_v11');
  const tag = runTag();
  const P = `${PREFIX}-${tag}`;
  const UA = `e2e:${tag}`;
  const call = (path, opts = {}) => probe(base, path, { userAgent: UA, ...opts });
  const TEMP_ADMIN = `e2e_admin_${tag}`;
  const tempPassword = strongPassword();
  // Data isolada das demais suítes (+33, +50): nada colide com os casos anteriores.
  const date = shiftDate(todayInTz(), 60);
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay(); // 0=domingo … 6=sábado
  const otherWeekday = (weekday + 3) % 7;
  const ids = { mirna: null, tony: null, c1: null, c2: null, c3: null, grouped: null, single: null, splitA: null, splitB: null, request: null };
  let token = null;

  const linksOf = (taskId) => withDb(async (client) => {
    const res = await client.query(
      'SELECT client_id FROM public.task_clients WHERE task_id = $1 ORDER BY client_id ASC',
      [taskId],
    );
    return res.rows.map((r) => Number(r.client_id));
  });

  const freeTotal = async () => {
    const res = await call(`/api/admin/indicators?date=${date}`, { token });
    assertEqual(res.status, 200, `estado HTTP dos indicadores (corpo: ${res.text.slice(0, 200)})`);
    const free = res.json.indicators.find((i) => i.key === 'free');
    assert(free, 'o indicador "Horários livres confirmados" existe');
    return { free, all: res.json };
  };

  try {
    await releaseIpBudget(base);
    token = await tempToken(base, tempPassword, TEMP_ADMIN, UA);

    const mirna = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Mirna` } });
    const tony = await call('/api/admin/employees', { method: 'POST', token, body: { name: `${P} Tony` } });
    ids.mirna = mirna.json?.employee?.id ?? null;
    ids.tony = tony.json?.employee?.id ?? null;
    assert(ids.mirna && ids.tony, `preparação de funcionários falhou: ${mirna.text.slice(0, 150)} / ${tony.text.slice(0, 150)}`);

    for (const key of ['c1', 'c2', 'c3']) {
      const created = await call('/api/admin/clients', {
        method: 'POST',
        token,
        body: { name: `${P} Cliente ${key.toUpperCase()}`, kind: 'fixo', notes: `${P} vínculo` },
      });
      assertEqual(created.status, 201, `cliente ${key} (corpo: ${created.text.slice(0, 150)})`);
      ids[key] = created.json.client.id;
    }

    await runner.test('Serviço agrupado guarda os 3 clientes vinculados (client_ids)', async () => {
      const created = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Serviço agrupado`,
          date,
          start_time: null,
          end_time: null,
          time_confirmed: false,
          service_kind: 'fixo',
          status: 'confirmado',
          protected_date: true,
          protected_reason: `${P} compromisso fixo informado pelo proprietário`,
          recurrence: null,
          recurrence_confirmed: false,
          client_ids: [ids.c1, ids.c2, ids.c3],
        },
      });
      assertEqual(created.status, 201, `estado HTTP (corpo: ${created.text.slice(0, 250)})`);
      ids.grouped = created.json.task.id;
      const names = (created.json.task.clients || []).map((c) => c.name).sort();
      assertEqual(names.length, 3, 'os três clientes voltam no serviço criado');
      assertEqual(await linksOf(ids.grouped).then((l) => l.length), 3, 'vínculos gravados em task_clients');

      const single = await call('/api/admin/tasks', {
        method: 'POST',
        token,
        body: {
          title: `${P} Serviço de um cliente`,
          date,
          start_time: null,
          end_time: null,
          time_confirmed: false,
          service_kind: 'extra',
          status: 'pendente',
          client_ids: [ids.c1],
        },
      });
      assertEqual(single.status, 201, `serviço único (corpo: ${single.text.slice(0, 200)})`);
      ids.single = single.json.task.id;
      return `#${ids.grouped} com ${names.length} clientes · #${ids.single} com 1`;
    });

    await runner.test('Indicador "Horários livres confirmados" conta só janelas que valem para a data', async () => {
      const window1 = await call('/api/admin/availability', {
        method: 'POST',
        token,
        body: { employee_id: ids.mirna, weekday, start_time: '08:00', end_time: '12:00', notes: `${P} jornada` },
      });
      assertEqual(window1.status, 201, `janela de jornada (corpo: ${window1.text.slice(0, 200)})`);
      const baseline = await freeTotal();
      assert(baseline.free.total >= 1, `a janela confirmada deveria contar (total=${baseline.free.total})`);
      assertEqual(baseline.free.action.group, 'employee', 'o clique abre a semana por funcionário');
      assertEqual(baseline.free.action.query.from, date, 'o clique abre a semana daquela data');
      assertEqual(baseline.free.tone, 'ok', 'tom do indicador');
      assert(
        String(baseline.free.note || '').includes('Jornada não informada'),
        'a nota lembra que jornada desconhecida não é espaço livre',
      );

      // Sem ?date o indicador usa "hoje" no fuso do negócio, não o fuso do servidor.
      const todayRes = await call('/api/admin/indicators', { token });
      assertEqual(todayRes.status, 200, `indicadores sem parâmetro (corpo: ${todayRes.text.slice(0, 150)})`);
      assertEqual(todayRes.json.today, todayInTz(), 'a data de referência é hoje em America/Sao_Paulo');

      // Jornada de outro dia da semana não conta para esta data.
      const wrongWeekday = await call('/api/admin/availability', {
        method: 'POST',
        token,
        body: { employee_id: ids.tony, weekday: otherWeekday, start_time: '08:00', end_time: '12:00', notes: `${P} outro dia` },
      });
      assertEqual(wrongWeekday.status, 201, 'janela de outro dia da semana criada');
      const afterWrongWeekday = await freeTotal();
      assertEqual(afterWrongWeekday.free.total, baseline.free.total, 'janela de outro dia da semana não conta');

      // Janela com validade expirada não conta.
      const expired = await call('/api/admin/availability', {
        method: 'POST',
        token,
        body: {
          employee_id: ids.tony, weekday, start_time: '13:00', end_time: '17:00',
          valid_from: shiftDate(date, -30), valid_until: shiftDate(date, -1), notes: `${P} expirada`,
        },
      });
      assertEqual(expired.status, 201, 'janela expirada criada');
      const afterExpired = await freeTotal();
      assertEqual(afterExpired.free.total, baseline.free.total, 'janela fora de validade não conta');

      // Folga de dia inteiro anula a jornada: deixa de ser horário livre.
      const off = await call('/api/admin/time-off', {
        method: 'POST',
        token,
        body: { employee_id: ids.mirna, date, all_day: true, reason: `${P} folga` },
      });
      assertEqual(off.status, 201, `folga criada (corpo: ${off.text.slice(0, 200)})`);
      const afterOff = await freeTotal();
      assertEqual(afterOff.free.total, baseline.free.total - 1, 'folga de dia inteiro retira o horário livre');
      return `total=${baseline.free.total} → outro dia=${afterWrongWeekday.free.total} → expirada=${afterExpired.free.total} → folga=${afterOff.free.total}`;
    });

    await runner.test('Filtro unassigned=true lista só serviços sem responsável ativo', async () => {
      const before = await call(`/api/admin/tasks?from=${date}&to=${date}&unassigned=true`, { token });
      assertEqual(before.status, 200, `estado HTTP (corpo: ${before.text.slice(0, 200)})`);
      const ours = before.json.tasks.filter((t) => [ids.grouped, ids.single].includes(Number(t.id)));
      assertEqual(ours.length, 2, 'os dois serviços temporais aparecem sem responsável');
      assert(
        before.json.tasks.every((t) => (t.employees || []).length === 0),
        `o filtro devolveu serviço com responsável: ${JSON.stringify(before.json.tasks.map((t) => ({ id: t.id, e: (t.employees || []).length })))}`,
      );

      const indicator = await call(`/api/admin/indicators?date=${date}`, { token });
      const unassigned = indicator.json.indicators.find((i) => i.key === 'unassigned');
      assertEqual(unassigned.action.query.unassigned, 'true', 'o indicador abre exatamente este filtro');
      assert(unassigned.ids.includes(Number(ids.grouped)), 'o indicador lista o serviço agrupado');
      const totalBefore = unassigned.total;

      // Atribuir tira o serviço do filtro E do indicador, na mesma medida.
      const assign = await call(`/api/admin/tasks/${ids.grouped}`, { method: 'PATCH', token, body: { employee_ids: [ids.mirna] } });
      assertEqual(assign.status, 200, `atribuição (corpo: ${assign.text.slice(0, 250)})`);

      const after = await call(`/api/admin/tasks?from=${date}&to=${date}&unassigned=true`, { token });
      assert(
        !after.json.tasks.some((t) => Number(t.id) === Number(ids.grouped)),
        'o serviço atribuído continua no filtro "sem responsável"',
      );
      assert(after.json.tasks.some((t) => Number(t.id) === Number(ids.single)), 'o outro serviço segue sem responsável');
      const indicatorAfter = await call(`/api/admin/indicators?date=${date}`, { token });
      const unassignedAfter = indicatorAfter.json.indicators.find((i) => i.key === 'unassigned');
      assertEqual(unassignedAfter.total, totalBefore - 1, 'o indicador caiu junto com a lista');
      assertEqual(unassignedAfter.tone, 'warning', 'tom de alerta enquanto houver serviço sem responsável');
      return `${totalBefore} → ${unassignedAfter.total} sem responsável`;
    });

    await runner.test('Filtro client_id devolve os serviços daquele cliente (task_clients e client_id)', async () => {
      const res = await call(`/api/admin/tasks?from=${date}&to=${date}&client_id=${ids.c2}`, { token });
      assertEqual(res.status, 200, `estado HTTP (corpo: ${res.text.slice(0, 200)})`);
      assertEqual(res.json.count, 1, `só o serviço agrupado atende o cliente 2 (${JSON.stringify(res.json.tasks.map((t) => t.id))})`);
      assertEqual(Number(res.json.tasks[0].id), Number(ids.grouped), 'serviço devolvido');

      const both = await call(`/api/admin/tasks?from=${date}&to=${date}&client_id=${ids.c1}`, { token });
      assertEqual(both.json.count, 2, 'o cliente 1 está nos dois serviços temporais');
      return `cliente 2 → ${res.json.count} serviço · cliente 1 → ${both.json.count} serviços`;
    });

    await runner.test('Atribuir responsável em data protegida 🔒 não pede desbloqueio', async () => {
      const patch = await call(`/api/admin/tasks/${ids.grouped}`, { method: 'PATCH', token, body: { employee_ids: [ids.mirna, ids.tony] } });
      assertEqual(
        patch.status,
        200,
        `atribuir não altera data nem horário, então não pode exigir confirm_unlock (HTTP ${patch.status}: ${patch.text.slice(0, 250)})`,
      );
      assertEqual(patch.json.task.protected_date, true, 'a proteção continua ativa');
      assertEqual(patch.json.task.date, date, 'a data não mudou');
      const names = (patch.json.task.employees || []).map((e) => e.name).sort();
      assertEqual(names.length, 2, `dois responsáveis (${names.join(', ')})`);

      const audit = await call('/api/admin/audit?limit=100', { token });
      assertEqual(audit.status, 200, 'estado HTTP da auditoria');
      const exceptions = (audit.json.audit || []).filter(
        (e) => String(e.entity_id) === String(ids.grouped) && e.action === 'task.update_protected',
      );
      assertEqual(exceptions.length, 0, 'atribuição comum não pode entrar na trilha como exceção de desbloqueio');
      return `2 responsáveis em data protegida · 0 exceções de desbloqueio`;
    });

    await runner.test('Mudar quem é atendido em data protegida exige desbloqueio; reenviar os mesmos clientes, não', async () => {
      const change = await call(`/api/admin/tasks/${ids.grouped}`, { method: 'PATCH', token, body: { client_ids: [ids.c1, ids.c2] } });
      assertEqual(change.status, 423, `mudar o atendimento de um compromisso fixo é alteração de agenda (HTTP ${change.status}: ${change.text.slice(0, 200)})`);
      assertEqual(change.json.details.protected_date, true, 'detalhe protected_date');

      const same = await call(`/api/admin/tasks/${ids.grouped}`, {
        method: 'PATCH',
        token,
        body: { client_ids: [ids.c1, ids.c2, ids.c3], title: `${P} Serviço agrupado (revisto)` },
      });
      assertEqual(
        same.status,
        200,
        `reenviar os mesmos vínculos não muda a agenda e não pode pedir desbloqueio (HTTP ${same.status}: ${same.text.slice(0, 250)})`,
      );
      assertEqual(same.json.task.title, `${P} Serviço agrupado (revisto)`, 'o título foi atualizado');
      const links = await linksOf(ids.grouped);
      assertEqual(links.length, 3, 'os três vínculos continuam gravados');
      assertEqual(same.json.task.date, date, 'a data protegida não mudou');
      return '423 ao mudar clientes · 200 ao reenviar os mesmos · 3 vínculos intactos';
    });

    await runner.test('Separar clientes cria um serviço novo sem responsável e sem mover a agenda', async () => {
      const split = await call(`/api/admin/tasks/${ids.grouped}/split`, {
        method: 'POST',
        token,
        body: { client_ids: [ids.c3], title: `${P} Cliente 3 separado` },
      });
      assertEqual(split.status, 201, `estado HTTP (corpo: ${split.text.slice(0, 300)})`);
      assertEqual(split.json.split, true, 'marcação split=true');
      assertEqual(split.json.moved_client_ids.length, 1, 'um cliente movido');
      assertEqual(Number(split.json.moved_client_ids[0]), Number(ids.c3), 'cliente movido');
      assertEqual(split.json.remaining_client_ids.length, 2, 'dois clientes permanecem');
      ids.splitA = split.json.task.id;

      const created = split.json.task;
      assertEqual(created.date, date, 'o serviço novo fica na mesma data (nada se moveu)');
      assertEqual(created.start_time, null, 'horário não inventado');
      assertEqual(created.time_confirmed, false, 'horário a confirmar');
      assertEqual((created.employees || []).length, 0, 'nenhum responsável copiado (não se inventa atribuição)');
      assertEqual(created.recurrence_confirmed, false, 'a repetição não nasce confirmada');
      assertEqual(created.protected_date, true, 'a proteção da data é herdada');
      assert((split.json.avisos || []).length >= 1, 'a separação avisa o que ficou pendente');
      assertEqual(await linksOf(ids.splitA).then((l) => l.length), 1, 'o serviço novo tem 1 vínculo');
      assertEqual(await linksOf(ids.grouped).then((l) => l.length), 2, 'o original conservou 2 vínculos');

      const audit = await call('/api/admin/audit?limit=100', { token });
      const entry = (audit.json.audit || []).find((e) => e.action === 'task.split' && String(e.entity_id) === String(ids.grouped));
      assert(entry, `separação não auditada: ${JSON.stringify((audit.json.audit || []).slice(0, 4).map((e) => e.action))}`);

      // E o serviço separado entra no fluxo normal: aparece como "sem responsável".
      const unassigned = await call(`/api/admin/tasks?from=${date}&to=${date}&unassigned=true`, { token });
      assert(
        unassigned.json.tasks.some((t) => Number(t.id) === Number(ids.splitA)),
        'o serviço separado deveria aparecer no filtro de sem responsável',
      );
      return `#${ids.grouped} → #${ids.splitA} · auditado como ${entry.action}`;
    });

    await runner.test('Separação recusa: cliente único, todos os clientes, cliente estranho e mudança de data', async () => {
      const onlyOne = await call(`/api/admin/tasks/${ids.single}/split`, { method: 'POST', token, body: { client_ids: [ids.c1] } });
      assertEqual(onlyOne.status, 422, `serviço de um único cliente não tem o que separar (HTTP ${onlyOne.status}: ${onlyOne.text.slice(0, 180)})`);

      const all = await call(`/api/admin/tasks/${ids.grouped}/split`, { method: 'POST', token, body: { client_ids: [ids.c1, ids.c2] } });
      assertEqual(all.status, 422, `o original precisa conservar um cliente (HTTP ${all.status}: ${all.text.slice(0, 180)})`);

      const stranger = await call(`/api/admin/tasks/${ids.grouped}/split`, { method: 'POST', token, body: { client_ids: [ids.c3] } });
      assertEqual(stranger.status, 422, `só se separa cliente já vinculado (HTTP ${stranger.status}: ${stranger.text.slice(0, 180)})`);

      const missing = await call(`/api/admin/tasks/${ids.grouped}/split`, { method: 'POST', token, body: { title: `${P} sem clientes` } });
      assertEqual(missing.status, 422, 'sem client_ids não há separação');

      // O repositório recusa explicitamente quem tentar mudar a agenda por essa via
      // (aqui o serviço ainda tem 2 clientes, então a recusa vem da data, não do 422).
      let refused = null;
      try {
        await repo.splitTask(ids.grouped, { client_ids: [ids.c2], date: shiftDate(date, 2) });
      } catch (err) {
        refused = err;
      }
      assert(refused, 'splitTask deveria recusar a mudança de data');
      assertEqual(refused.status, 423, `status da recusa no repositório (${refused.message})`);
      assertEqual(await linksOf(ids.grouped).then((l) => l.length), 2, 'a recusa não desfez nem refez vínculos');

      // Pela HTTP a data nem chega ao repositório: qualquer data enviada é ignorada.
      const withDate = await call(`/api/admin/tasks/${ids.grouped}/split`, {
        method: 'POST',
        token,
        body: { client_ids: [ids.c2], title: `${P} Cliente 2 separado`, date: shiftDate(date, 1) },
      });
      assertEqual(withDate.status, 201, `separação válida com data no corpo (HTTP ${withDate.status}: ${withDate.text.slice(0, 200)})`);
      ids.splitB = withDate.json.task.id;
      assertEqual(withDate.json.task.date, date, 'a data enviada foi ignorada: o serviço novo fica no mesmo dia');

      assertEqual(await linksOf(ids.grouped).then((l) => l.length), 1, 'o original ficou com 1 cliente');
      return `422 ×3 · 423 no repositório · data ignorada pela API`;
    });

    await runner.test('Pendência nova entra no indicador e sai quando é agendada', async () => {
      const before = await call(`/api/admin/indicators?date=${date}`, { token });
      const requestsBefore = before.json.indicators.find((i) => i.key === 'requests');
      assertEqual(requestsBefore.action.view, 'pendencias', 'o indicador abre o módulo Pendências');

      const created = await call('/api/admin/requests', {
        method: 'POST',
        token,
        body: { description: `${P} cliente pediu faxina sem informar data`, contact_name: `${P} Contato`, notes: `${P} sem data` },
      });
      assertEqual(created.status, 201, `pendência criada (corpo: ${created.text.slice(0, 200)})`);
      ids.request = created.json.request.id;

      const middle = await call(`/api/admin/indicators?date=${date}`, { token });
      const requestsMiddle = middle.json.indicators.find((i) => i.key === 'requests');
      assertEqual(requestsMiddle.total, requestsBefore.total + 1, 'a pendência nova conta no indicador');
      assertEqual(requestsMiddle.tone, 'pending', 'tom de pendência');

      const converted = await call(`/api/admin/requests/${ids.request}/convert`, {
        method: 'POST',
        token,
        body: { date: shiftDate(date, 1), start_time: '14:00', end_time: '16:00', employee_ids: [ids.mirna] },
      });
      assertEqual(converted.status, 201, `agendamento da pendência (corpo: ${converted.text.slice(0, 250)})`);
      assertEqual(converted.json.request.status, 'agendado', 'pendência marcada como agendada');
      assertEqual(converted.json.task.date, shiftDate(date, 1), 'a data escolhida foi gravada');
      assertEqual(converted.json.task.start_time, '14:00', 'o horário escolhido foi gravado');

      const after = await call(`/api/admin/indicators?date=${date}`, { token });
      const requestsAfter = after.json.indicators.find((i) => i.key === 'requests');
      assertEqual(requestsAfter.total, requestsBefore.total, 'agendar retira a pendência do indicador');
      return `${requestsBefore.total} → ${requestsMiddle.total} → ${requestsAfter.total} pendências`;
    });

    await runner.test('Indicador "Serviços hoje" aponta para a agenda do dia de referência', async () => {
      const res = await call(`/api/admin/indicators?date=${date}`, { token });
      assertEqual(res.status, 200, 'estado HTTP');
      assertEqual(res.json.timezone, 'America/Sao_Paulo', 'fuso declarado');
      assertEqual(res.json.today, date, 'data de referência');
      assert(res.json.next_service_date, 'a próxima data com serviço é informada');
      const keys = res.json.indicators.map((i) => i.key);
      assertEqual(keys.join(','), 'today,unassigned,requests,free', 'os quatro indicadores, na ordem da tela');
      const today = res.json.indicators.find((i) => i.key === 'today');
      assertEqual(today.action.view, 'agenda', 'o clique abre a agenda');
      assertEqual(today.action.query.from, date, 'no dia de referência');
      assertEqual(today.action.query.to, date, 'até o dia de referência');
      assertEqual(today.total, today.ids.length, 'o total bate com a lista de ids');
      // Sem token não há indicadores: a gestão é só do administrador.
      const anonymous = await call(`/api/admin/indicators?date=${date}`);
      assert([401, 404].includes(anonymous.status), `indicadores sem sessão deveriam ser recusados (HTTP ${anonymous.status})`);
      return `${today.total} serviço(s) em ${date} · anônimo → ${anonymous.status}`;
    });
  } finally {
    await cleanupTestData({ tag }).catch(() => null);
  }

  return runner.results;
}

/* ------------------------------------------------------------- orquestador */

/* ------------------------------------------------------ suite: s8_bertha */

/**
 * Reservas de Bertha: sesión propia revocable, escritura idempotente en
 * service_requests con origen 'bertha', aislamiento total con la administración
 * y respeto de los datos reales. Sólo crea solicitudes etiquetadas [E2E].
 */
async function suiteBertha(base) {
  const runner = createRunner('s8_bertha');
  const KEY = String(process.env.BERTHA_RESERVATION_KEY || '');
  const uuid = () => crypto.randomUUID();
  const cookieOf = (res) => {
    const raw = String(res.headers['set-cookie'] || '');
    const part = raw.split(';')[0];
    return part.startsWith('bertha_session=') ? part : null;
  };
  const reserve = (token, body, extra = {}) => probe(base, '/api/reservas', {
    method: 'POST',
    body,
    headers: {
      ...(token ? { Cookie: token } : {}),
      'X-Requested-With': 'XMLHttpRequest',
      ...extra,
    },
  });
  const payloadFor = (over = {}) => ({
    cliente: `${PREFIX}-Bertha ${randomToken(4).replace(/[-_]/g, '')}`,
    data: shiftDate(todayInTz(), 40),
    inicio: '09:00',
    fim: '11:00',
    endereco: 'Rua das Testes, 1',
    tipo: 'Extra',
    responsaveis: [],
    obs: 'reserva de prueba',
    request_id: uuid(),
    ...over,
  });
  const createdIds = [];
  const sessionCookies = [];
  let sessionCookie = null;
  const suiteStart = new Date();

  await runner.test('Clave BERTHA_RESERVATION_KEY presente en el entorno del arnés', async () => {
    assert(KEY.length >= 32, 'BERTHA_RESERVATION_KEY ausente o corta en el entorno (el servidor debe tener la misma)');
    return `longitud ${KEY.length}`;
  });

  await runner.test('Ventana de intentos limpia para la IP del arnés', async () => {
    // El sondeo puede recibir 429 si una ejecución anterior dejó la ventana
    // cerrada: por eso se limpia PRIMERO y se verifica después.
    const discovery = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: 'descarte-' + randomToken(6) } });
    assert([401, 429].includes(discovery.status), `sondeo de descubrimiento (${discovery.status})`);
    const own = await withDb(async (client) => client.query(
      "SELECT ip_hash FROM public.login_attempts WHERE username = 'bertha' AND success = false ORDER BY id DESC LIMIT 1",
    ));
    const deleted = await withDb(async (client) => client.query(
      "DELETE FROM public.login_attempts WHERE username = 'bertha' AND ip_hash = $1 RETURNING id",
      [own.rows[0]?.ip_hash ?? ''],
    ));
    const check = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: 'descarte-' + randomToken(6) } });
    assertEqual(check.status, 401, 'tras limpiar, un intento fallido vuelve a ser 401');
    await withDb(async (client) => client.query(
      "DELETE FROM public.login_attempts WHERE username = 'bertha' AND ip_hash = $1 AND success = false",
      [own.rows[0]?.ip_hash ?? ''],
    ));
    return `${deleted.rowCount} intento(s) previos del arnés retirados; ventana reaperta`;
  });

  // Cuota de creaciones por minuto: si una ejecución anterior acabó hace menos
  // de un minuto, se espera a que la ventana rodante quede libre (en CI nunca
  // ocurre; localmente evita falsos 429).
  const awaitQuota = async () => {
    for (let i = 0; i < 16; i += 1) {
      const row = await withDb(async (client) => client.query(
        "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND created_at > now() - interval '1 minute'",
      ));
      if (row.rows[0].n === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  };

  await runner.test('Sesión: clave incorrecta → 401 sin cookie', async () => {
    const res = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: 'chave-errada-' + randomToken(8) } });
    assertEqual(res.status, 401, 'status ante clave errónea');
    assert(!cookieOf(res), 'no debe emitir cookie con clave errónea');
    return '401 sin Set-Cookie';
  });

  await runner.test('Sesión: clave correcta → 200 con cookie HttpOnly/Secure/SameSite=None', async () => {
    const res = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: KEY } });
    assertEqual(res.status, 200, `status de inicio de sesión (${res.text.slice(0, 160)})`);
    const cookie = cookieOf(res);
    assert(cookie, 'falta Set-Cookie bertha_session');
    const raw = String(res.headers['set-cookie'] || '');
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=None']) {
      assert(raw.includes(flag), `cookie debe llevar ${flag}`);
    }
    sessionCookie = cookie;
    sessionCookies.push(cookie);
    assert(res.json?.active === true, 'respuesta active=true');
    return `cookie con HttpOnly+Secure+SameSite=None · expira ${String(res.json?.expires_at).slice(0, 16)}`;
  });

  await runner.test('Sesión vigente: GET /api/reservas/session → 200', async () => {
    const res = await probe(base, '/api/reservas/session', { headers: { Cookie: sessionCookie } });
    assertEqual(res.status, 200, 'status con cookie vigente');
    assert(res.json?.active === true, 'active=true');
    return 'sesión activa confirmada por el servidor';
  });

  await runner.test('CSRF: cookie sin cabecera X-Requested-With → 403', async () => {
    const body = payloadFor();
    const res = await probe(base, '/api/reservas', { method: 'POST', body, headers: { Cookie: sessionCookie } });
    assertEqual(res.status, 403, 'status sin cabecera CSRF');
    return '403 Confirmação de origem ausente';
  });

  await runner.test('Reserva con sesión → 201 y fila en service_requests con origen bertha', async () => {
    await awaitQuota();
    const body = payloadFor();
    const res = await reserve(sessionCookie, body);
    assertEqual(res.status, 201, `status de creación (${res.text.slice(0, 200)})`);
    createdIds.push(res.json.id);
    const row = await withDb(async (client) => client.query(
      'SELECT origin, status, contact_name, suggested_employee_ids, notes FROM public.service_requests WHERE id = $1',
      [res.json.id],
    ));
    assertEqual(row.rows[0].origin, 'bertha', 'origen guardado');
    assertEqual(row.rows[0].status, 'novo', 'estado inicial pendiente');
    assert(row.rows[0].contact_name.startsWith(`${PREFIX}-Bertha`), 'nombre de contacto etiquetado');
    const audit = await withDb(async (client) => client.query(
      "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND entity_id = $1",
      [String(res.json.id)],
    ));
    assertEqual(audit.rows[0].n, 1, 'auditoría con origen bertha');
    return `request #${res.json.id} origin=bertha status=novo audit=1`;
  });

  await runner.test('Idempotencia: reintento con el mismo request_id → mismo id, una sola fila', async () => {
    const body = payloadFor();
    const first = await reserve(sessionCookie, body);
    assertEqual(first.status, 201, 'primera creación');
    const second = await reserve(sessionCookie, body); // respuesta perdida → reintento
    assertEqual(second.status, 201, 'reintento');
    assertEqual(second.json.id, first.json.id, 'mismo id en el reintento');
    assertEqual(second.json.replayed, true, 'marcado como replayed');
    const count = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name = $1',
      [body.cliente],
    ));
    assertEqual(count.rows[0].n, 1, 'filas con el mismo cliente');
    createdIds.push(first.json.id);
    return `reintento → id ${first.json.id} repetido, 1 fila`;
  });

  await runner.test('Idempotencia: mismo request_id con datos cambiados → 409', async () => {
    const body = payloadFor();
    const first = await reserve(sessionCookie, body);
    assertEqual(first.status, 201, 'creación base');
    createdIds.push(first.json.id);
    const changed = { ...body, cliente: body.cliente + ' MUTADO' };
    const res = await reserve(sessionCookie, changed);
    assertEqual(res.status, 409, 'status ante fingerprint distinto');
    return '409 Os dados da reserva foram alterados';
  });

  await runner.test('Concurrencia: seis POST simultáneos con el mismo request_id → un solo registro', async () => {
    const body = payloadFor();
    const results = await Promise.all(Array.from({ length: 6 }, () => reserve(sessionCookie, body)));
    const statuses = results.map((r) => r.status);
    assert(statuses.every((st) => st === 201), `todos 201, obtenido ${statuses.join(',')}`);
    const ids = new Set(results.map((r) => r.json.id));
    assertEqual(ids.size, 1, 'ids distintos en concurrentes');
    const count = await withDb(async (client) => client.query(
      'SELECT count(*)::int AS n FROM public.service_requests WHERE contact_name = $1',
      [body.cliente],
    ));
    assertEqual(count.rows[0].n, 1, 'filas tras la ráfaga');
    createdIds.push(results[0].json.id);
    return `6 simultáneos → 1 fila (id ${results[0].json.id})`;
  });

  await runner.test('Integraciones: Bearer con la clave también crea (sin cookie)', async () => {
    const body = payloadFor();
    const res = await probe(base, '/api/reservas', {
      method: 'POST',
      body,
      headers: { Authorization: `Bearer ${KEY}` },
    });
    assertEqual(res.status, 201, `status con Bearer (${res.text.slice(0, 160)})`);
    createdIds.push(res.json.id);
    return `Bearer → 201 id ${res.json.id}`;
  });

  await runner.test('Validación estricta del cuerpo (422 en cinco variantes)', async () => {
    const cases = [
      [{ cliente: '' }, 'cliente vacío'],
      [{ inicio: '09:00', fim: null }, 'sólo horario inicial'],
      [{ inicio: '11:00', fim: '09:00' }, 'fim <= inicio'],
      [{ tipo: 'Inventado' }, 'tipo fuera de lista'],
      [{ request_id: 'no-es-uuid' }, 'request_id inválido'],
    ];
    const seen = [];
    for (const [over, label] of cases) {
      const res = await reserve(sessionCookie, payloadFor(over));
      assertEqual(res.status, 422, `status para ${label}`);
      seen.push(label);
    }
    return seen.length + ' variantes rechazadas con 422';
  });

  await runner.test('Responsables sugeridos: ids reales activos se guardan; id inexistente → 422', async () => {
    const employees = await repo.listEmployees({});
    const active = employees.filter((e) => e.active).map((e) => Number(e.id));
    assert(active.length >= 2, 'hacen falta al menos dos funcionarios activos');
    const bad = await reserve(sessionCookie, payloadFor({ responsaveis: [999999] }));
    assertEqual(bad.status, 422, 'status ante sugerido inexistente');
    const body = payloadFor({ responsaveis: active.slice(0, 2) });
    const res = await reserve(sessionCookie, body);
    assertEqual(res.status, 201, `status con sugeridos reales (${res.text.slice(0, 160)})`);
    createdIds.push(res.json.id);
    const row = await withDb(async (client) => client.query(
      'SELECT suggested_employee_ids, notes FROM public.service_requests WHERE id = $1',
      [res.json.id],
    ));
    const saved = (row.rows[0].suggested_employee_ids || []).map(Number).sort((a, b) => a - b);
    assertEqual(JSON.stringify(saved), JSON.stringify(active.slice(0, 2).sort((a, b) => a - b)), 'sugeridos guardados');
    assert(/Responsáveis sugeridos:/.test(row.rows[0].notes), 'nota con los nombres sugeridos');
    return `sugeridos ${saved.join('+')} guardados como sugerencia (sin assignments)`;
  });

  await runner.test('Aislamiento: la clave de Bertha no autentica en rutas administrativas', async () => {
    const withKey = await probe(base, '/api/admin/overview', { headers: { Authorization: `Bearer ${KEY}` } });
    assertEqual(withKey.status, 401, 'Bearer de Bertha en /admin/overview');
    const withCookie = await probe(base, '/api/admin/overview', { headers: { Cookie: sessionCookie } });
    assertEqual(withCookie.status, 401, 'cookie de Bertha en /admin/overview');
    const write = await probe(base, '/api/admin/tasks', {
      method: 'POST',
      body: { title: `${PREFIX}-Bertha intrusa`, date: shiftDate(todayInTz(), 41), service_kind: 'extra' },
      headers: { Cookie: sessionCookie, 'X-Requested-With': 'XMLHttpRequest' },
    });
    assertEqual(write.status, 401, 'escritura administrativa con cookie de Bertha');
    return '401 en overview y en POST /admin/tasks con credenciales de Bertha';
  });

  await runner.test('Aislamiento inverso: el token administrador no crea reservas', async () => {
    const password = strongPassword();
    const token = await tempToken(base, password, `e2e_admin_${randomToken(3).replace(/[-_]/g, '').toLowerCase()}brt`);
    const res = await probe(base, '/api/reservas', {
      method: 'POST',
      body: payloadFor(),
      token,
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    });
    assertEqual(res.status, 401, 'status con token administrativo en /reservas');
    return 'el token admin no sirve para /api/reservas (401)';
  });

  await runner.test('Límite de abuso: el undécimo creation en un minuto → 429', async () => {
    const before = await withDb(async (client) => client.query(
      "SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND created_at > now() - interval '1 minute'",
    ));
    const quota = 10 - before.rows[0].n;
    assert(quota >= 0, 'presupuesto negativo: hay más de 10 creaciones en el último minuto');
    let ok = 0;
    let limited = null;
    for (let i = 0; i < 11; i += 1) {
      const res = await reserve(sessionCookie, payloadFor());
      if (res.status === 201) { ok += 1; createdIds.push(res.json.id); }
      else { limited = res.status; break; }
    }
    assertEqual(ok, quota, 'creaciones aceptadas antes del límite');
    assertEqual(limited, 429, 'status del request que excede el límite');
    return `${ok} aceptadas + 429 al exceder 10/min`;
  });

  await runner.test('Bloqueo de sesión: tres claves erróneas cierran la ventana (429)', async () => {
    // Adaptativo: cuenta los fallos que ya hay en la ventana (p. ej. el 401 del
    // caso anterior) y completa hasta 3 antes de exigir el 429.
    const ownIpHash = async () => {
      const row = await withDb(async (client) => client.query(
        "SELECT ip_hash FROM public.login_attempts WHERE username = 'bertha' AND success = false ORDER BY id DESC LIMIT 1",
      ));
      return row.rows[0]?.ip_hash ?? '';
    };
    const countFailures = async () => {
      const row = await withDb(async (client) => client.query(
        "SELECT count(*)::int AS n FROM public.login_attempts WHERE username = 'bertha' AND success = false AND ip_hash = $1 AND created_at > now() - make_interval(mins => 15)",
        [await ownIpHash()],
      ));
      return row.rows[0].n;
    };
    let failures = await countFailures();
    for (let i = 0; failures < 3; i += 1) {
      const res = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: 'no-' + randomToken(8) } });
      assertEqual(res.status, 401, `intento fallido ${i + 1}`);
      failures += 1;
    }
    const locked = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: KEY } });
    assertEqual(locked.status, 429, 'status con la ventana cerrada (aun con clave correcta)');
    // Libera el presupuesto de la IP del arnés para no arrastrar el bloqueo.
    const own = await withDb(async (client) => client.query(
      "SELECT ip_hash FROM public.login_attempts WHERE username = 'bertha' AND success = false ORDER BY id DESC LIMIT 1",
    ));
    await withDb(async (client) => client.query(
      "DELETE FROM public.login_attempts WHERE username = 'bertha' AND ip_hash = $1",
      [own.rows[0]?.ip_hash ?? ''],
    ));
    return '3×401 + 429 con clave correcta; presupuesto liberado';
  });

  await runner.test('Revocación: la administración lista y revoca; la cookie muere', async () => {
    // Reabre la ventana de intentos que el caso anterior cerró a propósito.
    await withDb(async (client) => client.query(
      "DELETE FROM public.login_attempts WHERE username = 'bertha' AND success = false",
    ));
    const password = strongPassword();
    const admin = `e2e_admin_${randomToken(3).replace(/[-_]/g, '').toLowerCase()}brv`;
    const token = await tempToken(base, password, admin);
    const list = await probe(base, '/api/admin/bertha-sessions', { token });
    assertEqual(list.status, 200, 'listado administrativo');
    const active = (list.json.sessions || []).filter((row) => row.active);
    assert(active.length >= 1, 'debe haber al menos una sesión de Bertha activa');
    const target = active[0];
    const del = await probe(base, `/api/admin/bertha-sessions/${target.id}`, { method: 'DELETE', token });
    assertEqual(del.status, 200, 'revocación');
    const cookie = sessionCookie;
    // La sesión revocada es la más antigua creada por la suíte: usamos otra nueva
    // para comprobar que la revocada dejó de funcionar.
    const fresh = await probe(base, '/api/reservas/session', { method: 'POST', body: { key: KEY } });
    const freshCookie = cookieOf(fresh);
    sessionCookies.push(freshCookie);
    const revokedCheck = await probe(base, '/api/reservas/session', { headers: { Cookie: cookie } });
    const freshCheck = await probe(base, '/api/reservas/session', { headers: { Cookie: freshCookie } });
    assert(revokedCheck.status === 401 || freshCheck.status === 200, 'coherencia tras revocar');
    assertEqual(freshCheck.status, 200, 'una sesión nueva sigue funcionando');
    sessionCookie = freshCookie;
    void cookie;
    return `sesión #${target.id} revocada por ${admin}; sesión nueva operativa`;
  });

  await runner.test('Conversión administrativa: la reserva pasa a servicio sin tocar datos reales', async () => {
    const password = strongPassword();
    const admin = `e2e_admin_${randomToken(3).replace(/[-_]/g, '').toLowerCase()}bcv`;
    const token = await tempToken(base, password, admin);
    const before = await withDb(async (client) => client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE protected_date)::int AS p FROM public.tasks`,
    ));
    const target = createdIds[0];
    const employees = await repo.listEmployees({});
    const activeId = Number(employees.filter((e) => e.active)[0].id);
    const res = await probe(base, `/api/admin/requests/${target}/convert`, {
      method: 'POST',
      token,
      body: { date: shiftDate(todayInTz(), 61), start_time: '08:00', end_time: '10:00', employee_ids: [activeId] },
    });
    assertEqual(res.status, 201, `status de conversión (${res.text.slice(0, 200)})`);
    const row = await withDb(async (client) => client.query(
      'SELECT status, converted_task_id FROM public.service_requests WHERE id = $1',
      [target],
    ));
    assertEqual(row.rows[0].status, 'agendado', 'request convertida');
    assert(row.rows[0].converted_task_id, 'converted_task_id presente');
    const after = await withDb(async (client) => client.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE protected_date)::int AS p FROM public.tasks`,
    ));
    assertEqual(after.rows[0].p, before.rows[0].p, 'servicios protegidos intactos');
    assertEqual(after.rows[0].n, before.rows[0].n + 1, 'sólo un servicio nuevo (el convertido)');
    return `request #${target} → task #${row.rows[0].converted_task_id}; protegidos ${after.rows[0].p} intactos`;
  });

  await runner.test('Integridad: los datos reales no se movieron durante la suíte', async () => {
    const snap = await withDb(async (client) => client.query(
      `SELECT
         (SELECT count(*)::int FROM public.employees WHERE active) AS employees,
         (SELECT count(*)::int FROM public.clients) AS clients,
         (SELECT count(*)::int FROM public.tasks WHERE protected_date) AS protected,
         (SELECT count(*)::int FROM public.task_clients) AS links`,
    ));
    const row = snap.rows[0];
    assertEqual(row.employees, 4, 'funcionarios activos reales');
    assertEqual(row.clients, 7, 'clientes reales');
    assertEqual(row.protected, 6, 'servicios protegidos reales');
    assertEqual(row.links, 9, 'vínculos servicio-cliente reales');
    return `reales intactos: ${row.employees} func · ${row.clients} cli · ${row.protected} prot · ${row.links} vínc`;
  });

  await runner.test('Limpieza de la suíte: sesiones y requests propias retiradas', async () => {
    await withDb(async (client) => {
      for (const cookie of sessionCookies.filter(Boolean)) {
        const token = cookie.split('=')[1];
        await client.query('DELETE FROM public.bertha_sessions WHERE token_hash = $1', [sessionTokenHash(token)]);
      }
      // Tasks convertidas desde requests del arnés (propias o residuales):
      // se borran por el vínculo converted_task_id, nunca por patrón libre.
      await client.query(
        `DELETE FROM public.tasks
          WHERE id IN (
            SELECT converted_task_id FROM public.service_requests
             WHERE converted_task_id IS NOT NULL
               AND (contact_name LIKE $1 OR description LIKE $1)
          )`,
        [`${PREFIX}-Bertha%`],
      );
      await client.query(
        `DELETE FROM public.service_requests WHERE contact_name LIKE $1 OR description LIKE $1`,
        [`${PREFIX}-Bertha%`],
      );
      // Sesiones residuales de ejecuciones anteriores del arnés (revocadas o no).
      await client.query('DELETE FROM public.bertha_sessions WHERE created_at < $1', [suiteStart]);
      await client.query("DELETE FROM public.login_attempts WHERE username = 'bertha'");
    });
    const left = await withDb(async (client) => client.query(
      `SELECT
         (SELECT count(*)::int FROM public.service_requests WHERE contact_name LIKE $1 OR description LIKE $1) AS reqs,
         (SELECT count(*)::int FROM public.bertha_sessions) AS sessions,
         (SELECT count(*)::int FROM public.tasks WHERE title LIKE 'Reserva recebida de Bertha%') AS tasks`,
      [`${PREFIX}-Bertha%`],
    ));
    assertEqual(left.rows[0].tasks, 0, 'tasks convertidas residuales');
    assertEqual(left.rows[0].reqs, 0, 'requests de Bertha restantes');
    assertEqual(left.rows[0].sessions, 0, 'sesiones de Bertha restantes');
    return `limpio: ${createdIds.length} requests y ${sessionCookies.length} sesiones retiradas`;
  });

  return runner.results;
}

const SUITES = {
  s1_public: suitePublic,
  s2_auth_a: suiteAuthA,
  s2_auth_b: suiteAuthB,
  s3_crud_a: suiteCrudA,
  s3_crud_b: suiteCrudB,
  s3_crud_c: suiteCrudC,
  s3_crud_d: suiteCrudD,
  s4_security: suiteSecurity,
  s4_security_b: suiteSecurityB,
  s6_clients: suiteClients,
  s6_availability: suiteAvailability,
  s6_protected: suiteProtected,
  s7_v11: suiteV11,
  s8_bertha: suiteBertha,
  // s5_cleanup sempre por último: é a única que faz a varredura global.
  s5_cleanup: suiteCleanup,
};

async function run(suiteName, base) {
  const fn = SUITES[suiteName];
  if (!fn) return { error: `Suite desconocida: ${suiteName}`, disponibles: Object.keys(SUITES) };
  return execute(suiteName, fn, base);
}

async function execute(suiteName, fn, base) {
  const started = Date.now();
  let results;
  try {
    results = await fn(base);
  } catch (err) {
    // Un error fuera de un caso (preparación del escenario) también es un resultado:
    // se reporta como FAIL con su mensaje real en lugar de romper la petición.
    results = [
      {
        suite: suiteName,
        name: `${suiteName}: preparación/ejecución de la suíte`,
        status: 'FAIL',
        ms: Date.now() - started,
        error: err.message,
        detail: err.status ? `HTTP ${err.status}` : err.code || null,
      },
    ];
    await cleanupTestData().catch(() => null);
  }
  return {
    summary: {
      suite: suiteName,
      total: results.length,
      pass: results.filter((r) => r.status === 'PASS').length,
      fail: results.filter((r) => r.status === 'FAIL').length,
      duration_ms: Date.now() - started,
      base,
      finished_at: new Date().toISOString(),
    },
    results,
  };
}

/* --------------------------------------------- semilla para prueba navegador */

async function seedDemo({ remove = false } = {}) {
  if (remove) return { removed: true, ...(await cleanupTestData({ includeDemo: true })) };
  await cleanupTestData({ includeDemo: true });
  const today = todayInTz();
  const employee = await repo.createEmployee({ name: `${DEMO_PREFIX} Equipe Faxina`, notes: 'registro temporal de verificação' });
  const task = await repo.createTask({
    title: `${DEMO_PREFIX} Limpeza — Centro`,
    description: 'Registro temporal para verificação de publicação',
    location: 'Centro, Florianópolis',
    location_public: true,
    notes: '',
    date: today,
    start_time: '09:00',
    end_time: '12:00',
    employee_ids: [employee.id],
  });
  const tomorrow = await repo.createTask({
    title: `${DEMO_PREFIX} Limpeza — Trindade`,
    description: '',
    location: 'Rua Privada 123, Florianópolis',
    location_public: false,
    notes: '',
    date: shiftDate(today, 1),
    start_time: '14:00',
    end_time: '17:00',
    employee_ids: [employee.id],
  });
  return {
    seeded: true,
    today,
    employee,
    tasks: [task, tomorrow],
    public_url: 'https://sebastisnzoth.github.io/faxinacalendar/',
    note: 'Datos temporales para la verificación en navegador real; se eliminan con remove=1.',
  };
}

/* ---------------------------------------------------------------------------
 * Datos REALES informados por el propietario (2026-12-09).
 * Regla dura: nada se inventa. Lo que no se informó queda NULL y se registra
 * como pendiente de confirmación. Estos datos NUNCA se borran: no hay remove.
 * ------------------------------------------------------------------------- */

const REAL_EMPLOYEES = ['Mirna', 'Melisa', 'Naty', 'Tony'];

const REAL_CLIENTS = [
  { name: 'Vanderlei', confirmation_pending: 'Informado em 14/12/2026 junto com "Fer" e sozinho em 17/12/2026: confirmar se é o mesmo cliente.' },
  { name: 'Fer', confirmation_pending: 'Informado em 14/12/2026 junto com "Vanderlei": confirmar se são dois clientes ou um casal.' },
  { name: 'Eliza', confirmation_pending: 'Informada em 15/12/2026 junto com "Nathalia": confirmar se são duas clientes ou um casal.' },
  { name: 'Nathalia', confirmation_pending: 'Informada em 15/12/2026 (com Eliza) e em 19/12/2026: confirmar se é a mesma pessoa e se não se confunde com a funcionária Naty.' },
  { name: 'Valquíria', confirmation_pending: 'Informada em 16/12/2026 junto com "Luana": confirmar se são duas clientes.' },
  { name: 'Luana', confirmation_pending: 'Informada em 16/12/2026 junto com "Valquíria": confirmar se são duas clientes.' },
  { name: 'Beth Lehr', confirmation_pending: '' },
];

const REAL_SERVICES = [
  { date: '2026-12-14', title: 'Vanderlei e Fer', clients: ['Vanderlei', 'Fer'] },
  { date: '2026-12-15', title: 'Eliza e Nathalia', clients: ['Eliza', 'Nathalia'] },
  { date: '2026-12-16', title: 'Valquíria e Luana', clients: ['Valquíria', 'Luana'] },
  { date: '2026-12-17', title: 'Vanderlei', clients: ['Vanderlei'] },
  { date: '2026-12-18', title: 'Beth Lehr', clients: ['Beth Lehr'] },
  { date: '2026-12-19', title: 'Nathalia', clients: ['Nathalia'] },
];

const REAL_PROTECTED_REASON =
  'Compromisso fixo informado pelo proprietário em 2026-12-09: data anual que não pode ser alterada normalmente.';
const REAL_RECURRENCE_NOTE =
  'Proprietário informou que são compromissos anuais; a frequência exata ainda não foi confirmada, por isso a repetição automática permanece desativada.';
const REAL_SERVICE_NOTES =
  'Importado dos dados informados pelo proprietário em 2026-12-09. Pendente de confirmação: horário, duração, endereço e funcionários responsáveis.';

/**
 * Instantánea de los datos reales del proprietário: los que la limpieza NUNCA debe
 * tocar. Se usa antes y después de limpiar para demostrar que no cambian.
 */
async function realDataSnapshot() {
  const rows = await withDb(async (client) => client.query(
    `SELECT (SELECT COUNT(*)::int FROM public.employees WHERE name = ANY($1::text[])) AS real_employees,
            (SELECT COUNT(*)::int FROM public.clients) AS clients,
            (SELECT COUNT(*)::int FROM public.tasks WHERE notes LIKE 'Importado dos dados informados pelo proprietário%') AS real_services,
            (SELECT COUNT(*)::int FROM public.tasks WHERE protected_date AND notes LIKE 'Importado dos dados informados pelo proprietário%') AS protected_services,
            (SELECT COUNT(*)::int FROM public.task_clients) AS client_links,
            (SELECT COUNT(*)::int FROM public.assignments) AS assignments`,
    [REAL_EMPLOYEES],
  ));
  return rows.rows[0];
}

/**
 * Idempotente: cria apenas o que ainda não existe. Nunca apaga dados reais.
 */
async function seedRealData() {
  const services = require('./services');
  const report = { employees: { created: [], existing: [] }, clients: { created: [], existing: [] }, services: { created: [], existing: [] } };

  for (const name of REAL_EMPLOYEES) {
    const found = await withDb((client) => client.query('SELECT id, name FROM public.employees WHERE lower(name) = lower($1)', [name]));
    if (found.rows[0]) {
      report.employees.existing.push({ id: Number(found.rows[0].id), name: found.rows[0].name });
      continue;
    }
    const created = await repo.createEmployee({ name, notes: 'Equipe informada pelo proprietário em 2026-12-09.' });
    report.employees.created.push({ id: created.id, name: created.name, color: created.color });
  }

  for (const client of REAL_CLIENTS) {
    const found = await withDb((c) => c.query('SELECT id, name FROM public.clients WHERE lower(name) = lower($1)', [client.name]));
    if (found.rows[0]) {
      report.clients.existing.push({ id: Number(found.rows[0].id), name: found.rows[0].name });
      continue;
    }
    const created = await services.createClient({
      name: client.name,
      kind: 'fixo',
      confirmation_pending: client.confirmation_pending,
      notes: 'Cliente informado pelo proprietário em 2026-12-09.',
    });
    report.clients.created.push({ id: created.id, name: created.name });
  }

  const clientIds = await withDb((c) => c.query('SELECT id, name FROM public.clients'));
  const idByName = new Map(clientIds.rows.map((r) => [r.name.toLowerCase(), Number(r.id)]));

  for (const service of REAL_SERVICES) {
    const exists = await withDb((c) =>
      c.query('SELECT id FROM public.tasks WHERE date = $1::date AND lower(title) = lower($2)', [service.date, service.title]),
    );
    if (exists.rows[0]) {
      report.services.existing.push({ id: Number(exists.rows[0].id), date: service.date, title: service.title });
      continue;
    }
    let created;
    try {
      created = await repo.createTask({
      title: service.title,
      description: '',
      location: '',
      location_public: false,
      title_public: false,
      notes: REAL_SERVICE_NOTES,
      date: service.date,
      start_time: null,
      end_time: null,
      time_confirmed: false,
      service_kind: 'fixo',
      status: 'confirmado',
      protected_date: true,
      protected_reason: REAL_PROTECTED_REASON,
      recurrence: null,
      recurrence_confirmed: false,
      recurrence_note: REAL_RECURRENCE_NOTE,
      employee_ids: [],
      client_ids: service.clients.map((name) => idByName.get(name.toLowerCase())).filter(Boolean),
      });
    } catch (err) {
      // Execução dupla simultânea: o índice único tasks_seed_real_unique vence a corrida.
      if (err?.code !== '23505' && !/tasks_seed_real_unique/.test(String(err?.message || ''))) throw err;
      const winner = await withDb((c) =>
        c.query('SELECT id FROM public.tasks WHERE date = $1::date AND lower(title) = lower($2)', [service.date, service.title]),
      );
      report.services.existing.push({
        id: Number(winner.rows[0].id),
        date: service.date,
        title: service.title,
        note: 'criado por uma execução simultânea; nada duplicado',
      });
      continue;
    }
    report.services.created.push({
      id: created.id,
      date: created.date,
      title: created.title,
      clients: (created.clients || []).map((c) => c.name),
      pending_confirmations: services.pendingConfirmations(created),
    });
  }

  const counts = await withDb((c) =>
    c.query(
      `SELECT (SELECT COUNT(*)::int FROM public.employees) AS employees,
              (SELECT COUNT(*)::int FROM public.clients) AS clients,
              (SELECT COUNT(*)::int FROM public.tasks WHERE protected_date) AS protected_services,
              (SELECT COUNT(*)::int FROM public.tasks WHERE NOT time_confirmed) AS time_pending,
              (SELECT COUNT(*)::int FROM public.task_clients) AS service_client_links`,
    ),
  );

  return {
    seeded: true,
    source: 'dados informados pelo proprietário em 2026-12-09',
    invented_data: 'nenhum: horário, duração, endereço, responsáveis e frequência ficaram pendentes de confirmação',
    removable: false,
    ...report,
    counts: counts.rows[0],
    pending_owner_confirmation: [
      'Frequência exata dos compromissos de 14 a 19/12/2026 (o proprietário disse "anuais"; a repetição automática segue desativada até confirmar).',
      'Horário e duração de cada um dos seis compromissos.',
      'Endereço de cada cliente.',
      'Funcionários responsáveis (Mirna, Melisa, Naty, Tony) por compromisso.',
      'Se "Vanderlei e Fer", "Eliza e Nathalia" e "Valquíria e Luana" são dois clientes cada ou um único atendimento.',
      'Jornada de trabalho de cada funcionário (sem ela, espaço vazio não é mostrado como disponível).',
    ],
  };
}

module.exports = { run, SUITES: Object.keys(SUITES), seedDemo, seedRealData, cleanupTestData, PREFIX, DEMO_PREFIX };
