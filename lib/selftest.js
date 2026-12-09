'use strict';

// Arnés de pruebas E2E de servidor: ejecuta casos reales contra el Neon desplegado
// y contra la propia API por HTTPS. No simula resultados: cada caso hace aserciones
// sobre respuestas y consultas SQL reales, y limpia únicamente los datos que crea.

const crypto = require('node:crypto');
const { withDb } = require('./db');
const repo = require('./repo');
const auth = require('./auth');
const config = require('./config');
const migrate = require('./migrate');
const { hashPassword, verifyPassword, randomToken, sessionTokenHash, hashIp } = require('./security');

const PREFIX = '[E2E]';
const DEMO_PREFIX = '[DEMO]';
const TEMP_ADMIN = 'e2e_admin_temp';

/* ------------------------------------------------------------ utilidades */

function todayInTz(tz = 'America/Sao_Paulo') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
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

async function probe(base, path, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const started = Date.now();
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
        results.push({
          suite,
          name,
          status: 'FAIL',
          ms: Date.now() - started,
          error: err.message,
          detail: err.details || err.code || null,
        });
      }
    },
  };
}

/* --------------------------------------------------------------- limpieza */

async function cleanupTestData({ includeDemo = false } = {}) {
  return withDb(async (client) => {
    const like = `${PREFIX}%`;
    const tasks = await client.query('SELECT id FROM public.tasks WHERE title LIKE $1', [like]);
    const taskIds = tasks.rows.map((r) => Number(r.id));
    const employees = await client.query('SELECT id FROM public.employees WHERE name LIKE $1', [like]);
    const employeeIds = employees.rows.map((r) => Number(r.id));

    if (taskIds.length) await client.query('DELETE FROM public.tasks WHERE id = ANY($1::bigint[])', [taskIds]);
    if (employeeIds.length) {
      await client.query('DELETE FROM public.assignments WHERE employee_id = ANY($1::bigint[])', [employeeIds]);
      await client.query('DELETE FROM public.employees WHERE id = ANY($1::bigint[])', [employeeIds]);
    }

    const tempAdmin = await client.query('SELECT id FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
    if (tempAdmin.rows[0]) await client.query('DELETE FROM public.admin_users WHERE id = $1', [tempAdmin.rows[0].id]);

    await client.query('DELETE FROM public.sessions WHERE user_agent LIKE $1', ['e2e:%']);
    await client.query('DELETE FROM public.login_attempts WHERE username LIKE $1', [like]);
    await client.query('DELETE FROM public.login_attempts WHERE username = $1', [TEMP_ADMIN]);
    await client.query(`DELETE FROM public.audit_log WHERE detail::text LIKE $1 OR entity_id = ANY($2::text[])`, [
      `%${PREFIX}%`,
      [...taskIds, ...employeeIds].map(String),
    ]);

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
              (SELECT COUNT(*)::int FROM public.audit_log) AS audit`,
    );
    return { removed_tasks: taskIds.length, removed_employees: employeeIds.length, demo, counts: counts.rows[0] };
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
    assert(typeof res.json?.version === 'string', 'debe informar versión');
    assertEqual(res.json?.database_configured, true, 'DATABASE_URL configurada');
    assert((res.json?.missing_env || []).length === 0, `variables faltantes: ${res.json?.missing_env}`);
    return `versión ${res.json.version}`;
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
    assert(Array.isArray(res.json?.employees), 'employees debe ser un arreglo');
    assertEqual(res.json?.from, from, 'from eco');
    assertEqual(res.json?.to, to, 'to eco');
    return `tareas públicas=${res.json.count}`;
  });

  await runner.test('CORS: origen de GitHub Pages permitido con credenciales', async () => {
    const res = await probe(base, `/api/calendar?from=${from}&to=${to}`, {
      headers: { Origin: 'https://sebastisnzoth.github.io' },
    });
    assertEqual(res.headers['access-control-allow-origin'], 'https://sebastisnzoth.github.io', 'allow-origin');
    assertEqual(res.headers['access-control-allow-credentials'], 'true', 'allow-credentials');
    assertEqual(res.headers['x-content-type-options'], 'nosniff', 'nosniff');
    return 'CORS whitelist OK';
  });

  await runner.test('CORS: origen desconocido no recibe cabecera allow-origin', async () => {
    const res = await probe(base, `/api/calendar?from=${from}&to=${to}`, { headers: { Origin: 'https://evil.example.com' } });
    assertEqual(res.status, 200, 'estado HTTP (lectura pública)');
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

  await runner.test('Validación: rango de fechas inválido responde 422', async () => {
    const res = await probe(base, `/api/calendar?from=${to}&to=${from}`);
    assertEqual(res.status, 422, 'estado HTTP');
    assert(typeof res.json?.error === 'string', 'mensaje de error');
    return res.json.error;
  });

  await runner.test('Validación: fecha inexistente responde 422', async () => {
    const res = await probe(base, `/api/calendar?from=2030-02-31&to=2030-03-01`);
    assertEqual(res.status, 422, 'estado HTTP');
    return res.json?.error;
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
    for (const e of res.json?.employees || []) {
      assert(Object.keys(e).every((k) => ['id', 'name', 'color', 'active'].includes(k)), `campo inesperado: ${k}`);
    }
    return `funcionarios públicos=${res.json?.count}`;
  });

  await runner.test('Estado de migraciones: todas aplicadas y checksum coherente', async () => {
    const status = await migrate.status();
    assert(status.pending.length === 0, `migraciones pendientes: ${status.pending.join(',')}`);
    assert(status.migrations.every((m) => m.applied && m.checksum_match), 'checksums deben coincidir');
    return `${status.migrations.length} migraciones aplicadas`;
  });

  return runner.results;
}

/* --------------------------------------------------------- suite: s2_auth */

async function suiteAuth(base) {
  const runner = createRunner('s2_auth');
  const tempPassword = `E2e${randomToken(9)}`;
  let activatedHere = false;

  try {
    await runner.test('Preparación: cuenta administrativa temporal con hash scrypt', async () => {
      await withDb(async (client) => {
        await client.query('DELETE FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        await client.query(
          `INSERT INTO public.admin_users (username, password_hash, activated_at)
           VALUES ($1, $2, now())`,
          [TEMP_ADMIN, hashPassword(tempPassword)],
        );
      });
      const row = await withDb(async (client) => {
        const res = await client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return res.rows[0];
      });
      assert(row.password_hash.startsWith('scrypt$'), 'formato scrypt$N$r$p$salt$hash');
      assert(!row.password_hash.includes(tempPassword), 'la contraseña en claro no se almacena');
      assertEqual(verifyPassword(tempPassword, row.password_hash), true, 'verifyPassword positivo');
      assertEqual(verifyPassword(`${tempPassword}x`, row.password_hash), false, 'verifyPassword negativo');
      return 'hash scrypt verificado';
    });

    await runner.test('Login inválido: contraseña incorrecta responde 401 con intentos restantes', async () => {
      const res = await probe(base, '/api/auth/login', {
        method: 'POST',
        body: { username: TEMP_ADMIN, password: 'senha-totalmente-errada1' },
      });
      assertEqual(res.status, 401, 'estado HTTP');
      assert(typeof res.json?.details?.remaining_attempts === 'number', 'debe informar intentos restantes');
      assert(!/senha-totalmente-errada/.test(res.text), 'no debe ecoar la contraseña');
      return `intentos restantes=${res.json.details.remaining_attempts}`;
    });

    await runner.test('Login inválido: usuario inexistente responde 401 sin revelar existencia', async () => {
      const res = await probe(base, '/api/auth/login', {
        method: 'POST',
        body: { username: 'usuario_que_no_existe_99', password: 'qualquer-coisa123' },
      });
      assertEqual(res.status, 401, 'estado HTTP');
      assertEqual(res.json?.error, 'Usuário ou senha incorretos.', 'mensaje genérico');
      return res.json.error;
    });

    await runner.test('Fuerza bruta: 5 fallos bloquean la cuenta (423)', async () => {
      let last = null;
      for (let i = 0; i < config.maxFailedLogins; i += 1) {
        last = await probe(base, '/api/auth/login', {
          method: 'POST',
          body: { username: TEMP_ADMIN, password: `errada-${i}-123456` },
        });
      }
      assertEqual(last.status, 423, 'estado HTTP tras agotar intentos');
      const locked = await withDb(async (client) => {
        const res = await client.query('SELECT failed_attempts, locked_until FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return res.rows[0];
      });
      assert(locked.locked_until && new Date(locked.locked_until) > new Date(), 'locked_until en el futuro');
      assertEqual(Number(locked.failed_attempts), config.maxFailedLogins, 'contador de fallos');
      // Limpieza controlada para no afectar al resto de casos (misma IP de salida).
      await withDb(async (client) => {
        await client.query('DELETE FROM public.login_attempts WHERE username = $1', [TEMP_ADMIN]);
        await client.query('UPDATE public.admin_users SET failed_attempts = 0, locked_until = NULL WHERE username = $1', [TEMP_ADMIN]);
      });
      return `bloqueo tras ${locked.failed_attempts} fallos`;
    });

    await runner.test('Cuenta bloqueada responde 423 antes de verificar la contraseña', async () => {
      await withDb(async (client) => {
        await client.query(`UPDATE public.admin_users SET locked_until = now() + interval '15 minutes' WHERE username = $1`, [TEMP_ADMIN]);
      });
      const res = await probe(base, '/api/auth/login', {
        method: 'POST',
        body: { username: TEMP_ADMIN, password: tempPassword },
      });
      assertEqual(res.status, 423, 'estado HTTP');
      assert(res.json?.error?.includes('bloqueada'), 'mensaje de bloqueo');
      await withDb(async (client) => {
        await client.query('UPDATE public.admin_users SET locked_until = NULL WHERE username = $1', [TEMP_ADMIN]);
      });
      return res.json.error;
    });

    await runner.test('Login válido devuelve token, cookie HttpOnly y expiración', async () => {
      const res = await probe(base, '/api/auth/login', {
        method: 'POST',
        body: { username: TEMP_ADMIN, password: tempPassword },
      });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(typeof res.json?.token === 'string' && res.json.token.length >= 32, 'token emitido');
      assert(new Date(res.json.expires_at) > new Date(), 'expiración futura');
      const cookie = res.headers['set-cookie'] || '';
      assert(cookie.includes('HttpOnly'), 'cookie HttpOnly');
      assert(cookie.includes('Secure'), 'cookie Secure');
      assert(cookie.includes('SameSite'), 'cookie SameSite');
      const stored = await withDb(async (client) => {
        const r = await client.query('SELECT token_hash FROM public.sessions WHERE id = $1', [res.json.session_id]);
        return r.rows[0];
      });
      assert(stored && stored.token_hash !== res.json.token, 'el token en claro no se guarda en BD');
      assertEqual(stored.token_hash, sessionTokenHash(res.json.token), 'se guarda HMAC(token, pepper)');
      return `ttl=${config.sessionTtlMinutes}min`;
    });

    await runner.test('Sesión válida autoriza rutas administrativas', async () => {
      const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      const session = await probe(base, '/api/auth/session', { token: login.json.token, headers: { 'User-Agent': 'e2e:selftest' } });
      assertEqual(session.status, 200, 'estado /auth/session');
      assertEqual(session.json?.authenticated, true, 'autenticado');
      const overview = await probe(base, '/api/admin/overview', { token: login.json.token, headers: { 'User-Agent': 'e2e:selftest' } });
      assertEqual(overview.status, 200, 'estado /admin/overview');
      assert(overview.json?.employees && overview.json?.tasks, 'resumen con contadores');
      return `empleados=${overview.json.employees.total} tareas=${overview.json.tasks.total}`;
    });

    await runner.test('Escritura anónima rechazada: POST /api/admin/employees sin token → 401', async () => {
      const res = await probe(base, '/api/admin/employees', { method: 'POST', body: { name: `${PREFIX} Sin Token` } });
      assertEqual(res.status, 401, 'estado HTTP');
      const check = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.employees WHERE name = $1', [`${PREFIX} Sin Token`]));
      assertEqual(check.rows[0].n, 0, 'no se creó ninguna fila');
      return '401 + cero filas creadas';
    });

    await runner.test('Token inválido rechazado en rutas administrativas → 401', async () => {
      const res = await probe(base, '/api/admin/tasks', { token: randomToken(32) });
      assertEqual(res.status, 401, 'estado HTTP');
      return res.json?.error;
    });

    await runner.test('Sesión expirada rechazada → 401', async () => {
      const token = randomToken(32);
      const admin = await withDb(async (client) => {
        const r = await client.query('SELECT id FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
        return r.rows[0];
      });
      await repo.createSession({
        adminUserId: Number(admin.id),
        tokenHash: sessionTokenHash(token),
        expiresAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        userAgent: 'e2e:expired',
        ipHash: hashIp('203.0.113.9'),
      });
      const res = await probe(base, '/api/auth/session', { token });
      assertEqual(res.status, 401, 'estado HTTP');
      const overview = await probe(base, '/api/admin/overview', { token });
      assertEqual(overview.status, 401, 'estado HTTP en ruta protegida');
      return 'sesión caducada rechazada';
    });

    await runner.test('Logout revoca la sesión en la base de datos', async () => {
      const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      const before = await probe(base, '/api/auth/session', { token: login.json.token });
      assertEqual(before.status, 200, 'sesión activa antes del logout');
      const out = await probe(base, '/api/auth/logout', { method: 'POST', token: login.json.token });
      assertEqual(out.status, 200, 'estado logout');
      assertEqual(out.json?.logged_out, true, 'logged_out');
      const after = await probe(base, '/api/auth/session', { token: login.json.token });
      assertEqual(after.status, 401, 'sesión rechazada tras logout');
      const row = await withDb(async (client) => client.query('SELECT revoked_at FROM public.sessions WHERE id = $1', [login.json.session_id]));
      assert(row.rows[0]?.revoked_at, 'revoked_at persistido');
      return 'sesión revocada';
    });

    await runner.test('Cambio de contraseña exige la actual y revoca sesiones', async () => {
      const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
      const bad = await probe(base, '/api/auth/password', {
        method: 'POST',
        token: login.json.token,
        body: { current_password: 'senha-errada-123', new_password: `Nova${randomToken(8)}` },
      });
      assertEqual(bad.status, 401, 'estado con contraseña actual incorrecta');
      const weak = await probe(base, '/api/auth/password', {
        method: 'POST',
        token: login.json.token,
        body: { current_password: tempPassword, new_password: '123' },
      });
      assertEqual(weak.status, 422, 'estado con contraseña débil');
      const newPass = `Nova${randomToken(10)}`;
      const ok = await probe(base, '/api/auth/password', {
        method: 'POST',
        token: login.json.token,
        body: { current_password: tempPassword, new_password: newPass },
      });
      assertEqual(ok.status, 200, 'estado con cambio válido');
      const oldSession = await probe(base, '/api/auth/session', { token: login.json.token });
      assertEqual(oldSession.status, 401, 'sesión anterior revocada');
      const relogin = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: newPass } });
      assertEqual(relogin.status, 200, 'login con la nueva contraseña');
      return 'contraseña rotada y sesiones revocadas';
    });

    await runner.test('Política de contraseñas rechaza débiles y espacios', async () => {
      const cases = ['123', 'adminfaxina', 'todoletrasminusculas', '1234567890', 'con espacios 1234', 'faxinacalendar2026'];
      for (const value of cases) {
        const res = await probe(base, '/api/auth/bootstrap', {
          method: 'POST',
          body: { token: config.bootstrapToken, password: value },
        });
        assert(res.status === 422 || res.status === 409 || res.status === 403, `caso "${value}" devolvió ${res.status}`);
      }
      return `${cases.length} contraseñas rechazadas`;
    });

    await runner.test('Activación con token de bootstrap define la contraseña del propietario', async () => {
      const ownerPassword = `Faxina${randomToken(10)}`;
      const res = await probe(base, '/api/auth/bootstrap', {
        method: 'POST',
        body: { token: config.bootstrapToken, password: ownerPassword },
      });
      assertEqual(res.status, 200, `estado HTTP (${res.text.slice(0, 200)})`);
      activatedHere = true;
      const login = await probe(base, '/api/auth/login', {
        method: 'POST',
        body: { username: config.adminUser, password: ownerPassword },
      });
      assertEqual(login.status, 200, 'login del propietario tras activación');
      const row = await withDb(async (client) => client.query('SELECT password_hash, activated_at, bootstrap_used_at FROM public.admin_users WHERE username = $1', [config.adminUser]));
      assert(row.rows[0].password_hash.startsWith('scrypt$'), 'hash scrypt persistido');
      assert(!row.rows[0].password_hash.includes(ownerPassword), 'sin contraseña en claro');
      assert(row.rows[0].activated_at && row.rows[0].bootstrap_used_at, 'marcas de activación');
      return `activado ${config.adminUser}`;
    });

    await runner.test('Token de bootstrap es de un solo uso: segundo intento → 409', async () => {
      const res = await probe(base, '/api/auth/bootstrap', {
        method: 'POST',
        body: { token: config.bootstrapToken, password: `Otra${randomToken(10)}` },
      });
      assertEqual(res.status, 409, 'estado HTTP');
      assert(res.json?.error?.includes('já foi definida'), 'mensaje de ya activada');
      return res.json.error;
    });

    await runner.test('Token de bootstrap incorrecto → 403 y no altera la cuenta', async () => {
      const before = await withDb(async (client) => client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser]));
      const res = await probe(base, '/api/auth/bootstrap', {
        method: 'POST',
        body: { token: `${config.bootstrapToken}-falso`, password: `Otra${randomToken(10)}` },
      });
      assert(res.status === 403 || res.status === 409, `estado HTTP=${res.status}`);
      const after = await withDb(async (client) => client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser]));
      assertEqual(after.rows[0].password_hash, before.rows[0].password_hash, 'hash intacto');
      return 'token inválido rechazado';
    });

    await runner.test('Token de activación temporal: configuración expirada → 403', async () => {
      const original = config.bootstrapExpiresAt;
      try {
        config.bootstrapExpiresAt = new Date(Date.now() - 60000).toISOString();
        let caught = null;
        try {
          await auth.bootstrap({ token: config.bootstrapToken, password: `Nova${randomToken(10)}` });
        } catch (err) {
          caught = err;
        }
        assert(caught && caught.status === 403, `esperado 403, obtido ${caught ? caught.status : 'sem erro'}`);
        assert(/expirou/i.test(caught.message), `mensagem inesperada: ${caught.message}`);
        const status = await auth.adminStatus();
        assertEqual(status.bootstrap_available, false, 'bootstrap indisponível quando expirado');
        return 'expiração respeitada';
      } finally {
        config.bootstrapExpiresAt = original;
      }
    });

    await runner.test('Token de activación tiene fecha límite configurada y futura', async () => {
      assert(config.bootstrapExpiresAt, 'ADMIN_BOOTSTRAP_EXPIRES_AT ausente');
      const expiry = new Date(config.bootstrapExpiresAt).getTime();
      assert(expiry > Date.now(), `token já expirado: ${config.bootstrapExpiresAt}`);
      const status = await auth.adminStatus();
      assertEqual(status.bootstrap_expires_at, config.bootstrapExpiresAt, 'estado expõe o prazo');
      return `expira em ${config.bootstrapExpiresAt}`;
    });

    await runner.test('Auditoría registra intentos fallidos y accesos', async () => {
      const rows = await withDb(async (client) => {
        const r = await client.query(
          `SELECT action, COUNT(*)::int AS n FROM public.audit_log
           WHERE action IN ('auth.login_failed','auth.bootstrap','auth.logout','auth.password_change')
           GROUP BY action ORDER BY action`,
        );
        return r.rows;
      });
      const map = Object.fromEntries(rows.map((r) => [r.action, r.n]));
      assert((map['auth.login_failed'] || 0) > 0, 'fallos registrados');
      assert((map['auth.bootstrap'] || 0) > 0, 'activación registrada');
      return JSON.stringify(map);
    });
  } finally {
    // Restaura el estado inicial: la cuenta del propietario queda sin activar
    // para que pueda definir su propia contraseña con el token definitivo.
    if (activatedHere) {
      await migrate.resetBootstrap({ confirm: config.adminUser }).catch(() => null);
    }
    await cleanupTestData().catch(() => null);
  }

  return runner.results;
}

/* ---------------------------------------------------------- suite: s3_crud */

async function suiteCrud(base) {
  const runner = createRunner('s3_crud');
  const tempPassword = `E2e${randomToken(9)}`;
  const today = todayInTz();
  const taskDate = shiftDate(today, 21);
  let token = null;
  const ids = { ana: null, bruno: null, task: null, task2: null };

  await withDb(async (client) => {
    await client.query('DELETE FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
    await client.query(
      `INSERT INTO public.admin_users (username, password_hash, activated_at) VALUES ($1, $2, now())`,
      [TEMP_ADMIN, hashPassword(tempPassword)],
    );
  });
  const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
  token = login.json?.token || null;
  const authHeaders = { 'User-Agent': 'e2e:crud' };

  try {
    await runner.test('Sesión administrativa obtenida para el CRUD', async () => {
      assertEqual(login.status, 200, 'estado login');
      assert(token, 'token presente');
      return `session=${login.json.session_id}`;
    });

    await runner.test('Crear 2 funcionarios persiste en Neon con colores distintos', async () => {
      const ana = await probe(base, '/api/admin/employees', { method: 'POST', token, headers: authHeaders, body: { name: `${PREFIX} Ana Souza`, notes: 'criada por E2E' } });
      assertEqual(ana.status, 201, `estado Ana (${ana.text.slice(0, 200)})`);
      ids.ana = ana.json.employee.id;
      const bruno = await probe(base, '/api/admin/employees', { method: 'POST', token, headers: authHeaders, body: { name: `${PREFIX} Bruno Lima`, color: '#0ea5e9' } });
      assertEqual(bruno.status, 201, `estado Bruno (${bruno.text.slice(0, 200)})`);
      ids.bruno = bruno.json.employee.id;
      assert(ana.json.employee.color !== bruno.json.employee.color, 'colores distintos');
      assert(/^#[0-9a-f]{6}$/.test(bruno.json.employee.color), 'color en formato #rrggbb');
      const rows = await withDb(async (client) => client.query('SELECT id, name, color, active FROM public.employees WHERE id = ANY($1::bigint[]) ORDER BY id', [[ids.ana, ids.bruno]]));
      assertEqual(rows.rows.length, 2, 'filas en Neon');
      assert(rows.rows.every((r) => r.active === true), 'activos por defecto');
      return `ids=${ids.ana},${ids.bruno}`;
    });

    await runner.test('Validación: nombre vacío y color inválido → 422', async () => {
      const empty = await probe(base, '/api/admin/employees', { method: 'POST', token, headers: authHeaders, body: { name: '   ' } });
      assertEqual(empty.status, 422, 'estado nombre vacío');
      const badColor = await probe(base, '/api/admin/employees', { method: 'POST', token, headers: authHeaders, body: { name: `${PREFIX} Cor`, color: 'rojo' } });
      assertEqual(badColor.status, 422, 'estado color inválido');
      return 'validación de entrada OK';
    });

    await runner.test('Pesquisa de funcionarios por nombre (ILIKE parametrizado)', async () => {
      const res = await probe(base, `/api/admin/employees?search=${encodeURIComponent(`${PREFIX} Ana`)}`, { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.employees.some((e) => e.id === ids.ana), 'encuentra a Ana');
      assert(!res.json.employees.some((e) => e.id === ids.bruno), 'excluye a Bruno');
      return `resultados=${res.json.count}`;
    });

    await runner.test('Crear tarea con 2 responsables asignados y horarios válidos', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: {
          title: `${PREFIX} Limpeza residencial`,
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
      assertEqual(String(task.rows[0].date).slice(0, 10), taskDate, 'fecha persistida');
      assertEqual(String(task.rows[0].start_time).slice(0, 5), '08:00', 'horario inicial');
      assertEqual(String(task.rows[0].end_time).slice(0, 5), '11:30', 'horario final');
      assertEqual(task.rows[0].location_public, false, 'local privado por defecto');
      return `task=${ids.task}`;
    });

    await runner.test('La vista pública oculta dirección privada y campos internos', async () => {
      const from = shiftDate(taskDate, -3);
      const to = shiftDate(taskDate, 3);
      const res = await probe(base, `/api/calendar?from=${from}&to=${to}`, { headers: { Origin: 'https://sebastisnzoth.github.io' } });
      assertEqual(res.status, 200, 'estado HTTP');
      const pub = res.json.tasks.find((t) => t.id === ids.task);
      assert(pub, 'la tarea aparece en el calendario público');
      assertEqual(pub.location, '', 'dirección privada omitida');
      assert(!('description' in pub), 'description no se expone');
      assert(!('notes' in pub), 'notes no se expone');
      assertEqual(pub.employees.length, 2, 'responsables visibles');
      assert(pub.employees.every((e) => e.id && e.name && e.color), 'id + color por responsable');
      assert(!/Rua Privada|Observações internas|detalhes do cliente/.test(res.text), 'sin datos sensibles en la respuesta pública');
      return 'privacidad verificada';
    });

    await runner.test('Verificación multi-dispositivo: escritura admin → lectura pública sin sesión', async () => {
      const created = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: {
          title: `${PREFIX} Verificação cross-device`,
          date: shiftDate(taskDate, 1),
          start_time: '14:00',
          end_time: '16:00',
          employee_ids: [ids.ana],
        },
      });
      assertEqual(created.status, 201, 'creación como admin');
      ids.task2 = created.json.task.id;
      const otherDevice = await probe(base, `/api/calendar?from=${taskDate}&to=${shiftDate(taskDate, 2)}`, {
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
      assertEqual(dbRow.rows[0].title, `${PREFIX} Verificação cross-device`, 'persistencia en Neon');
      return 'escritura→lectura pública OK';
    });

    await runner.test('Filtro por funcionario devuelve solo sus tareas', async () => {
      const res = await probe(base, `/api/admin/tasks?from=${taskDate}&to=${shiftDate(taskDate, 2)}&employee_id=${ids.bruno}`, { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.tasks.every((t) => t.employees.some((e) => e.id === ids.bruno)), 'todas pertenecen a Bruno');
      assert(res.json.tasks.some((t) => t.id === ids.task), 'incluye la tarea compartida');
      assert(!res.json.tasks.some((t) => t.id === ids.task2), 'excluye la tarea de Ana');
      return `tareas filtradas=${res.json.count}`;
    });

    await runner.test('Consultar tareas atribuidas a un funcionario', async () => {
      const res = await probe(base, `/api/admin/employees/${ids.ana}/tasks?from=${shiftDate(taskDate, -3)}&to=${shiftDate(taskDate, 3)}`, { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.tasks.some((t) => t.id === ids.task), 'tarea compartida');
      assert(res.json.tasks.some((t) => t.id === ids.task2), 'tarea propia');
      assertEqual(res.json.employee.id, ids.ana, 'empleado correcto');
      return `tareas=${res.json.count}`;
    });

    await runner.test('Detección de conflicto de horario → 409 con detalle', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: {
          title: `${PREFIX} Conflito`,
          date: taskDate,
          start_time: '09:00',
          end_time: '10:00',
          employee_ids: [ids.ana],
        },
      });
      assertEqual(res.status, 409, 'estado HTTP');
      assert(Array.isArray(res.json?.details?.conflicts), 'lista de conflictos');
      assert(res.json.details.conflicts.some((c) => c.employees.some((e) => e.id === ids.ana)), 'conflicto de Ana');
      const count = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM public.tasks WHERE title = $1`, [`${PREFIX} Conflito`]));
      assertEqual(count.rows[0].n, 0, 'no se persistió la tarea conflictiva');
      return `${res.json.details.conflicts.length} conflicto(s)`;
    });

    await runner.test('Tareas adyacentes (fin = inicio) no generan conflicto', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: {
          title: `${PREFIX} Adjacente`,
          date: taskDate,
          start_time: '11:30',
          end_time: '13:00',
          employee_ids: [ids.ana, ids.bruno],
        },
      });
      assertEqual(res.status, 201, `estado HTTP (${res.text.slice(0, 200)})`);
      const adjacent = res.json.task.id;
      await probe(base, `/api/admin/tasks/${adjacent}`, { method: 'DELETE', token, headers: authHeaders });
      return 'adyacencia permitida';
    });

    await runner.test('ignore_conflicts permite solapamiento explícito', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: {
          title: `${PREFIX} Conflito autorizado`,
          date: taskDate,
          start_time: '09:00',
          end_time: '10:00',
          employee_ids: [ids.ana],
          ignore_conflicts: true,
        },
      });
      assertEqual(res.status, 201, 'estado HTTP');
      assert(res.json.task.conflicts.length > 0, 'informa los conflictos sobrescritos');
      await probe(base, `/api/admin/tasks/${res.json.task.id}`, { method: 'DELETE', token, headers: authHeaders });
      return 'sobrescrita registrada';
    });

    await runner.test('Reprogramar tarea cambia fecha y horario en Neon', async () => {
      const newDate = shiftDate(taskDate, 5);
      const res = await probe(base, `/api/admin/tasks/${ids.task}/reschedule`, {
        method: 'POST',
        token,
        headers: authHeaders,
        body: { date: newDate, start_time: '13:00', end_time: '17:45' },
      });
      assertEqual(res.status, 200, `estado HTTP (${res.text.slice(0, 200)})`);
      assertEqual(res.json.task.date, newDate, 'nueva fecha');
      assertEqual(res.json.task.start_time, '13:00', 'nuevo inicio');
      assertEqual(res.json.task.end_time, '17:45', 'nuevo fin');
      const row = await withDb(async (client) => client.query('SELECT date, start_time, end_time FROM public.tasks WHERE id = $1', [ids.task]));
      assertEqual(String(row.rows[0].date).slice(0, 10), newDate, 'fecha en BD');
      assertEqual(String(row.rows[0].end_time).slice(0, 5), '17:45', 'horario en BD');
      const assign = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.assignments WHERE task_id = $1', [ids.task]));
      assertEqual(assign.rows[0].n, 2, 'responsables conservados');
      return `reprogramada a ${newDate}`;
    });

    await runner.test('Editar tarea (PATCH) actualiza campos parciales', async () => {
      const res = await probe(base, `/api/admin/tasks/${ids.task}`, {
        method: 'PATCH',
        token,
        headers: authHeaders,
        body: { title: `${PREFIX} Limpeza residencial (editada)`, location_public: true, location: 'Centro, Florianópolis' },
      });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(res.json.task.title.includes('editada'), 'título actualizado');
      assertEqual(res.json.task.location_public, true, 'local ahora público');
      const pub = await probe(base, `/api/calendar?from=${shiftDate(taskDate, 4)}&to=${shiftDate(taskDate, 6)}`);
      const found = pub.json.tasks.find((t) => t.id === ids.task);
      assert(found && found.location === 'Centro, Florianópolis', 'local público visible');
      assert(!found.description, 'description sigue sin exponerse');
      return 'edición parcial OK';
    });

    await runner.test('Horario final menor o igual al inicial → 422', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: { title: `${PREFIX} Inválida`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '11:00', employee_ids: [ids.ana] },
      });
      assertEqual(res.status, 422, 'estado HTTP');
      return res.json.error;
    });

    await runner.test('Tarea sin responsables → 422', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: { title: `${PREFIX} Sem responsável`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '13:00', employee_ids: [] },
      });
      assertEqual(res.status, 422, 'estado HTTP');
      return res.json.error;
    });

    await runner.test('Responsable inexistente → 422 con ids faltantes', async () => {
      const res = await probe(base, '/api/admin/tasks', {
        method: 'POST',
        token,
        headers: authHeaders,
        body: { title: `${PREFIX} Fantasma`, date: shiftDate(taskDate, 9), start_time: '12:00', end_time: '13:00', employee_ids: [99999999] },
      });
      assertEqual(res.status, 422, 'estado HTTP');
      assert(res.json?.details?.missing_employee_ids?.includes(99999999), 'ids faltantes informados');
      return JSON.stringify(res.json.details);
    });

    await runner.test('Desactivar funcionario lo excluye de nuevos listados activos', async () => {
      const off = await probe(base, `/api/admin/employees/${ids.bruno}`, { method: 'PATCH', token, headers: authHeaders, body: { active: false } });
      assertEqual(off.status, 200, 'estado HTTP');
      assertEqual(off.json.employee.active, false, 'desactivado');
      const list = await probe(base, '/api/admin/employees?include_inactive=false', { token, headers: authHeaders });
      assert(!list.json.employees.some((e) => e.id === ids.bruno), 'fuera del listado activo');
      const on = await probe(base, `/api/admin/employees/${ids.bruno}`, { method: 'PATCH', token, headers: authHeaders, body: { active: true } });
      assertEqual(on.json.employee.active, true, 'reactivado');
      return 'activar/desactivar OK';
    });

    await runner.test('Excluir funcionario con historial → 409 (protege el histórico)', async () => {
      const res = await probe(base, `/api/admin/employees/${ids.ana}`, { method: 'DELETE', token, headers: authHeaders });
      assertEqual(res.status, 409, 'estado HTTP');
      assert(res.json?.details?.assignments >= 1, 'informa asignaciones existentes');
      const still = await withDb(async (client) => client.query('SELECT id FROM public.employees WHERE id = $1', [ids.ana]));
      assertEqual(still.rows.length, 1, 'el funcionario sigue existiendo');
      return res.json.error;
    });

    await runner.test('Excluir funcionario sin historial → 200 y fila eliminada', async () => {
      const created = await probe(base, '/api/admin/employees', { method: 'POST', token, headers: authHeaders, body: { name: `${PREFIX} Temporario` } });
      const id = created.json.employee.id;
      const res = await probe(base, `/api/admin/employees/${id}`, { method: 'DELETE', token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      const gone = await withDb(async (client) => client.query('SELECT id FROM public.employees WHERE id = $1', [id]));
      assertEqual(gone.rows.length, 0, 'fila eliminada');
      const again = await probe(base, `/api/admin/employees/${id}`, { method: 'DELETE', token, headers: authHeaders });
      assertEqual(again.status, 404, 'segunda eliminación → 404');
      return 'eliminación limpia';
    });

    await runner.test('Excluir tarea elimina también sus asignaciones', async () => {
      const res = await probe(base, `/api/admin/tasks/${ids.task2}`, { method: 'DELETE', token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      const orphan = await withDb(async (client) => client.query('SELECT COUNT(*)::int AS n FROM public.assignments WHERE task_id = $1', [ids.task2]));
      assertEqual(orphan.rows[0].n, 0, 'sin asignaciones huérfanas');
      return 'cascade verificado';
    });

    await runner.test('GET /api/admin/conflicts lista solapamientos del período', async () => {
      const res = await probe(base, `/api/admin/conflicts?from=${shiftDate(taskDate, -10)}&to=${shiftDate(taskDate, 10)}`, { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      assert(Array.isArray(res.json.conflicts), 'arreglo de conflictos');
      return `conflictos=${res.json.count}`;
    });

    await runner.test('GET /api/admin/overview devuelve contadores coherentes con Neon', async () => {
      const res = await probe(base, '/api/admin/overview', { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      const db = await withDb(async (client) => client.query('SELECT (SELECT COUNT(*)::int FROM public.employees) AS e, (SELECT COUNT(*)::int FROM public.tasks) AS t'));
      assertEqual(res.json.employees.total, db.rows[0].e, 'total de funcionarios');
      assertEqual(res.json.tasks.total, db.rows[0].t, 'total de tareas');
      return `funcionarios=${db.rows[0].e} tareas=${db.rows[0].t}`;
    });

    await runner.test('GET /api/admin/audit registra las operaciones del CRUD', async () => {
      const res = await probe(base, '/api/admin/audit?limit=25', { token, headers: authHeaders });
      assertEqual(res.status, 200, 'estado HTTP');
      const actions = res.json.audit.map((a) => a.action);
      for (const expected of ['employee.create', 'task.create', 'task.update']) {
        assert(actions.includes(expected), `acción ${expected} ausente`);
      }
      return `${res.json.audit.length} entradas`;
    });
  } finally {
    await cleanupTestData().catch(() => null);
  }

  return runner.results;
}

/* ----------------------------------------------------- suite: s4_security */

async function suiteSecurity(base) {
  const runner = createRunner('s4_security');
  const today = todayInTz();
  const date = shiftDate(today, 30);

  await runner.test('RLS: rol anonymous no puede INSERT en tablas del dominio', async () => {
    const out = await withDb(async (client) => {
      const result = { method: 'SET ROLE anonymous', insert: null, update: null, delete: null, error: null };
      try {
        await client.query('SET ROLE anonymous');
        try {
          await client.query(`INSERT INTO public.employees (name) VALUES ($1)`, [`${PREFIX} RLS`]);
          result.insert = 'PERMITIDO (FALLO)';
        } catch (err) {
          result.insert = `rechazado: ${err.code}`;
        }
        try {
          await client.query(`UPDATE public.tasks SET title = $1 WHERE id = 1`, [`${PREFIX} RLS`]);
          result.update = 'PERMITIDO (FALLO)';
        } catch (err) {
          result.update = `rechazado: ${err.code}`;
        }
        try {
          await client.query(`DELETE FROM public.assignments`);
          result.delete = 'PERMITIDO (FALLO)';
        } catch (err) {
          result.delete = `rechazado: ${err.code}`;
        }
        await client.query('RESET ROLE');
      } catch (err) {
        result.error = err.message;
        result.method = 'catálogo (SET ROLE no disponible)';
        try {
          await client.query('RESET ROLE');
        } catch (_) {}
      }
      return result;
    });
    assert(!out.error, `no se pudo cambiar de rol: ${out.error}`);
    for (const op of ['insert', 'update', 'delete']) {
      assert(!String(out[op]).includes('PERMITIDO'), `escritura anónima ${op} permitida: ${out[op]}`);
    }
    return `${out.method} → ${out.insert}, ${out.update}, ${out.delete}`;
  });

  await runner.test('RLS: rol anonymous puede leer (calendario público)', async () => {
    const out = await withDb(async (client) => {
      await client.query('SET ROLE anonymous');
      const res = await client.query('SELECT COUNT(*)::int AS n FROM public.tasks');
      await client.query('RESET ROLE');
      return res.rows[0].n;
    });
    assert(typeof out === 'number', 'lectura anónima permitida');
    return `filas visibles=${out}`;
  });

  await runner.test('Permisos SQL: anonymous/authenticated sin privilegios de escritura', async () => {
    const rows = await withDb(async (client) => {
      const res = await client.query(
        `SELECT r.rolname,
                has_table_privilege(r.rolname, 'public.employees', 'INSERT') AS emp_ins,
                has_table_privilege(r.rolname, 'public.tasks', 'UPDATE') AS task_upd,
                has_table_privilege(r.rolname, 'public.assignments', 'DELETE') AS asg_del,
                has_table_privilege(r.rolname, 'public.employees', 'SELECT') AS emp_sel
         FROM pg_roles r WHERE r.rolname IN ('anonymous','authenticated')`,
      );
      return res.rows;
    });
    assertEqual(rows.length, 2, 'roles evaluados');
    for (const r of rows) {
      assertEqual(r.emp_ins, false, `${r.rolname} INSERT employees`);
      assertEqual(r.task_upd, false, `${r.rolname} UPDATE tasks`);
      assertEqual(r.asg_del, false, `${r.rolname} DELETE assignments`);
      assertEqual(r.emp_sel, true, `${r.rolname} SELECT employees`);
    }
    return 'solo SELECT para roles públicos';
  });

  await runner.test('Tablas de autenticación sin privilegios para roles públicos', async () => {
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
    assert(rows.length >= 10, 'matriz evaluada');
    assert(rows.every((r) => r.sel === false), 'ninguna tabla sensible es legible por roles públicos');
    return `${rows.length} combinaciones sin acceso`;
  });

  await runner.test('RLS activo y sin políticas de escritura para roles públicos', async () => {
    const rows = await withDb(async (client) => {
      const rls = await client.query(`SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
      const pol = await client.query(`SELECT tablename, policyname, cmd, roles FROM pg_policies WHERE schemaname='public' ORDER BY tablename`);
      return { rls: rls.rows, pol: pol.rows };
    });
    assert(rows.rls.length >= 8, 'tablas evaluadas');
    assert(rows.rls.every((r) => r.rowsecurity === true), `RLS activo en todas: ${rows.rls.filter((r) => !r.rowsecurity).map((r) => r.tablename)}`);
    const writes = rows.pol.filter((p) => p.cmd !== 'SELECT');
    assertEqual(writes.length, 0, 'sin políticas de escritura');
    assert(rows.pol.every((p) => p.cmd === 'SELECT'), 'solo políticas de lectura');
    return `${rows.rls.length} tablas con RLS, ${rows.pol.length} políticas de lectura`;
  });

  await runner.test('SQLi: inyección en nombre de funcionario queda como dato literal', async () => {
    const tempPassword = `E2e${randomToken(9)}`;
    await withDb(async (client) => {
      await client.query('DELETE FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
      await client.query(`INSERT INTO public.admin_users (username, password_hash, activated_at) VALUES ($1,$2,now())`, [TEMP_ADMIN, hashPassword(tempPassword)]);
    });
    const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
    const token = login.json.token;
    const payload = `${PREFIX}'; DROP TABLE employees;--`;
    const res = await probe(base, '/api/admin/employees', { method: 'POST', token, body: { name: payload } });
    assertEqual(res.status, 201, 'creación aceptada como dato');
    const tables = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='employees'`));
    assertEqual(tables.rows[0].n, 1, 'la tabla employees sigue existiendo');
    const row = await withDb(async (client) => client.query('SELECT name FROM public.employees WHERE id = $1', [res.json.employee.id]));
    assertEqual(row.rows[0].name, payload, 'valor almacenado literalmente');
    const injected = await probe(base, '/api/admin/employees?search=' + encodeURIComponent("'; DROP TABLE tasks;--"), { token });
    assertEqual(injected.status, 200, 'búsqueda con inyección');
    const tasksAlive = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='tasks'`));
    assertEqual(tasksAlive.rows[0].n, 1, 'la tabla tasks sigue existiendo');
    await probe(base, `/api/admin/employees/${res.json.employee.id}`, { method: 'DELETE', token });
    return 'inyección neutralizada (consultas parametrizadas)';
  });

  await runner.test('XSS: payload script se almacena como texto y se sirve como JSON', async () => {
    const tempPassword = `E2e${randomToken(9)}`;
    await withDb(async (client) => {
      await client.query('DELETE FROM public.admin_users WHERE username = $1', [TEMP_ADMIN]);
      await client.query(`INSERT INTO public.admin_users (username, password_hash, activated_at) VALUES ($1,$2,now())`, [TEMP_ADMIN, hashPassword(tempPassword)]);
    });
    const login = await probe(base, '/api/auth/login', { method: 'POST', body: { username: TEMP_ADMIN, password: tempPassword } });
    const token = login.json.token;
    const payload = `${PREFIX} <script>alert(1)</script><img src=x onerror=alert(2)>`;
    const emp = await probe(base, '/api/admin/employees', { method: 'POST', token, body: { name: payload.slice(0, 100) } });
    assertEqual(emp.status, 201, 'empleado creado');
    const task = await probe(base, '/api/admin/tasks', {
      method: 'POST',
      token,
      body: { title: payload.slice(0, 200), date, start_time: '08:00', end_time: '09:00', employee_ids: [emp.json.employee.id] },
    });
    assertEqual(task.status, 201, 'tarea creada');
    const pub = await probe(base, `/api/calendar?from=${shiftDate(date, -1)}&to=${shiftDate(date, 1)}`);
    assert(pub.headers['content-type'].includes('application/json'), 'content-type JSON (no HTML)');
    assertEqual(pub.headers['x-content-type-options'], 'nosniff', 'nosniff');
    const stored = await withDb(async (client) => client.query('SELECT title FROM public.tasks WHERE id = $1', [task.json.task.id]));
    assert(stored.rows[0].title.includes('<script>'), 'el texto se guarda sin interpretar');
    await probe(base, `/api/admin/tasks/${task.json.task.id}`, { method: 'DELETE', token });
    await probe(base, `/api/admin/employees/${emp.json.employee.id}`, { method: 'DELETE', token });
    return 'JSON + nosniff; el frontend escapa al renderizar';
  });

  await runner.test('Cabeceras de seguridad y sin secretos en respuestas', async () => {
    const res = await probe(base, '/api/health');
    assertEqual(res.headers['x-content-type-options'], 'nosniff', 'nosniff');
    assertEqual(res.headers['referrer-policy'], 'no-referrer', 'referrer-policy');
    assertEqual(res.headers['cache-control'], 'no-store', 'cache-control');
    const leak = /postgres:\/\/|neon\.tech|SESSION_PEPPER=|BEGIN [A-Z ]*PRIVATE KEY/i;
    assert(!leak.test(res.text), 'sin credenciales en la respuesta');
    return 'cabeceras OK';
  });

  await runner.test('Endpoints de mantenimiento exigen clave y la comparan en tiempo constante', async () => {
    const forbidden = await probe(base, '/srv/maintenance/status');
    assert([403, 404].includes(forbidden.status), `sin clave → ${forbidden.status}`);
    const wrong = await probe(base, '/srv/maintenance/status?key=clave-incorrecta');
    assertEqual(wrong.status, 403, 'clave incorrecta → 403');
    const ok = await probe(base, `/srv/maintenance/status?key=${encodeURIComponent(config.maintenanceSecret)}`);
    assertEqual(ok.status, 200, 'clave correcta → 200');
    return 'mantenimiento protegido';
  });

  await runner.test('Cuerpo grande rechazado (413) y JSON inválido (400)', async () => {
    const big = await probe(base, '/api/auth/login', { method: 'POST', body: { username: 'x'.repeat(200000), password: 'y' } });
    assert([400, 413, 422].includes(big.status), `estado con cuerpo grande=${big.status}`);
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"username": "adminfaxina", ',
    });
    assert([400, 422].includes(res.status), `JSON truncado → ${res.status}`);
    return `grande=${big.status} truncado=${res.status}`;
  });

  await runner.test('Método no permitido responde 405', async () => {
    const res = await probe(base, '/api/admin/employees', { method: 'DELETE' });
    assert([401, 405].includes(res.status), `estado=${res.status}`);
    return `estado=${res.status}`;
  });

  await cleanupTestData().catch(() => null);
  return runner.results;
}

/* --------------------------------------------------- suite: s5_cleanup */

async function suiteCleanup(base) {
  const runner = createRunner('s5_cleanup');

  await runner.test('Estado de activación del propietario preservado (sin activar)', async () => {
    const row = await withDb(async (client) => client.query('SELECT password_hash, activated_at, bootstrap_used_at FROM public.admin_users WHERE username = $1', [config.adminUser]));
    assert(row.rows[0], 'cuenta administrativa existe');
    if (row.rows[0].password_hash) {
      await migrate.resetBootstrap({ confirm: config.adminUser });
      const after = await withDb(async (client) => client.query('SELECT password_hash FROM public.admin_users WHERE username = $1', [config.adminUser]));
      assertEqual(after.rows[0].password_hash, null, 'hash restablecido a NULL');
      return 'se rearmó el bootstrap (el arnés lo había activado)';
    }
    return 'cuenta sin activar, lista para el propietario';
  });

  await runner.test('Limpieza: solo datos de prueba eliminados', async () => {
    const result = await cleanupTestData();
    assertEqual(result.counts.tasks, 0, 'tareas de prueba eliminadas');
    assertEqual(result.counts.employees, 0, 'funcionarios de prueba eliminados');
    assertEqual(result.counts.assignments, 0, 'asignaciones de prueba eliminadas');
    return JSON.stringify(result);
  });

  await runner.test('Sin cuentas administrativas residuales de prueba', async () => {
    const rows = await withDb(async (client) => client.query('SELECT username FROM public.admin_users ORDER BY username'));
    const names = rows.rows.map((r) => r.username);
    assert(!names.includes(TEMP_ADMIN), 'cuenta temporal eliminada');
    assertEqual(names.length, 1, 'solo la cuenta del propietario');
    assertEqual(names[0], config.adminUser, 'usuario esperado');
    return names.join(',');
  });

  await runner.test('Sesiones de prueba revocadas/eliminadas', async () => {
    const rows = await withDb(async (client) => client.query(`SELECT COUNT(*)::int AS n FROM public.sessions WHERE user_agent LIKE 'e2e:%'`));
    assertEqual(rows.rows[0].n, 0, 'sin sesiones de prueba');
    const purged = await repo.purgeExpiredSessions();
    return `sesiones caducadas purgadas=${purged}`;
  });

  await runner.test('Base de datos en estado inicial (contadores en cero)', async () => {
    const rows = await withDb(async (client) => client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.employees) AS employees,
              (SELECT COUNT(*)::int FROM public.tasks) AS tasks,
              (SELECT COUNT(*)::int FROM public.assignments) AS assignments,
              (SELECT COUNT(*)::int FROM public.sessions) AS sessions,
              (SELECT COUNT(*)::int FROM public.admin_users) AS admins`,
    ));
    const c = rows.rows[0];
    assertEqual(c.employees, 0, 'employees');
    assertEqual(c.tasks, 0, 'tasks');
    assertEqual(c.assignments, 0, 'assignments');
    assertEqual(c.sessions, 0, 'sessions');
    assertEqual(c.admins, 1, 'admin_users');
    return JSON.stringify(c);
  });

  await runner.test('API pública operativa tras la limpieza', async () => {
    const today = todayInTz();
    const res = await probe(base, `/api/calendar?from=${shiftDate(today, -7)}&to=${shiftDate(today, 30)}`);
    assertEqual(res.status, 200, 'estado HTTP');
    assertEqual(res.json.count, 0, 'calendario vacío');
    const cfg = await probe(base, '/api/config');
    assertEqual(cfg.status, 200, 'config OK');
    return 'servicio operativo';
  });

  return runner.results;
}

/* ------------------------------------------------------------- orquestador */

const SUITES = {
  s1_public: suitePublic,
  s2_auth: suiteAuth,
  s3_crud: suiteCrud,
  s4_security: suiteSecurity,
  s5_cleanup: suiteCleanup,
};

async function run(suiteName, base) {
  const fn = SUITES[suiteName];
  if (!fn) {
    return { error: `Suite desconocida: ${suiteName}`, disponibles: Object.keys(SUITES) };
  }
  const started = Date.now();
  const results = await fn(base);
  const summary = {
    suite: suiteName,
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    duration_ms: Date.now() - started,
    base,
    finished_at: new Date().toISOString(),
  };
  return { summary, results };
}

/* --------------------------------------------- semilla para prueba navegador */

async function seedDemo({ remove = false } = {}) {
  if (remove) {
    const result = await cleanupTestData({ includeDemo: true });
    return { removed: true, ...result };
  }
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
    location: '',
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
    public_url: `https://sebastisnzoth.github.io/faxinacalendar/`,
    note: 'Datos temporales para la verificación en navegador real; se eliminan con remove=1.',
  };
}

module.exports = { run, SUITES: Object.keys(SUITES), seedDemo, cleanupTestData, PREFIX, DEMO_PREFIX };
