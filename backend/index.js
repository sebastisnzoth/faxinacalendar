'use strict';

const config = require('../lib/config');
const repo = require('../lib/repo');
const services = require('../lib/services');
const auth = require('../lib/auth');
const validate = require('../lib/validate');
const migrate = require('../lib/migrate');
const selftest = require('../lib/selftest');
const { HttpError, applyCors, readBody, sendJson, clientIp } = require('../lib/http');
const { safeEqual } = require('../lib/security');

const APP_VERSION = '1.0.0';

/* ------------------------------------------------------------- utilidades */

function routeOf(pathname) {
  return pathname.replace(/^\/(api|srv)\//, '/');
}

function segments(route) {
  return route.split('/').filter(Boolean);
}

function wantHtml(req, url) {
  return url.searchParams.get('fmt') === 'html' || String(req.headers.accept || '').includes('text/html');
}

function respond(req, res, url, status, payload) {
  if (wantHtml(req, url)) {
    const text = JSON.stringify(payload, null, 2).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Faxina Calendar API</title></head><body><pre>${text}</pre></body></html>`);
    return;
  }
  sendJson(res, status, payload);
}

function requireMaintenance(req, url) {
  const key = req.headers['x-maintenance-key'] || url.searchParams.get('key');
  if (!config.maintenanceSecret) throw new HttpError(500, 'MAINTENANCE_SECRET não configurado.');
  if (!key || !safeEqual(String(key), config.maintenanceSecret)) {
    throw new HttpError(403, 'Acesso negado.');
  }
}

/* ------------------------------------------------------------------ rotas */

async function handle(req, res, url) {
  const route = routeOf(url.pathname);
  const parts = segments(route);
  const method = req.method.toUpperCase();
  const query = url.searchParams;

  /* ---------------------------------------------------------- públicos */

  if (route === '/health' && method === 'GET') {
    return respond(req, res, url, 200, {
      ok: true,
      service: 'faxinacalendar-backend',
      version: APP_VERSION,
      database_configured: Boolean(config.databaseUrl),
      missing_env: config.missing,
      now: new Date().toISOString(),
    });
  }

  if (route === '/config' && method === 'GET') {
    const status = await auth.adminStatus();
    return respond(req, res, url, 200, {
      app: 'Faxina Calendar',
      version: APP_VERSION,
      locale: config.locale,
      timezone: config.timezone,
      admin_user: config.adminUser,
      admin_activated: status.activated,
      bootstrap_available: status.bootstrap_available,
      refresh_seconds: 60,
    });
  }

  if (route === '/admin/status' && method === 'GET') {
    return respond(req, res, url, 200, await auth.adminStatus());
  }

  if (route === '/employees' && method === 'GET') {
    const search = validate.str(query.get('search') ?? '', 'search', { max: 100 });
    const includeInactive = query.get('include_inactive') === 'true';
    const rows = await repo.listEmployees({ search, includeInactive, limit: 500 });
    return respond(req, res, url, 200, {
      employees: rows.map((e) => ({ id: e.id, name: e.name, color: e.color, active: e.active })),
      count: rows.length,
      generated_at: new Date().toISOString(),
    });
  }

  if (route === '/calendar' && method === 'GET') {
    const range = validate.dateRange({ from: query.get('from'), to: query.get('to') }, { maxDays: 400 });
    const employeeIdRaw = query.get('employee_id');
    const employeeId = employeeIdRaw ? validate.intId(employeeIdRaw, 'employee_id') : null;
    const base = await repo.publicCalendar({ from: range.from, to: range.to, employeeId });
    // Só expande recorrência confirmada pelo proprietário (nada é assumido).
    const tasks = services.expandSeries(base, { from: range.from, to: range.to });
    const employees = await repo.listEmployees({ includeInactive: true, limit: 500 });
    return respond(req, res, url, 200, {
      from: range.from,
      to: range.to,
      employee_id: employeeId,
      tasks,
      employees: employees.map((e) => ({ id: e.id, name: e.name, color: e.color, active: e.active })),
      count: tasks.length,
      refresh_seconds: 60,
      generated_at: new Date().toISOString(),
    });
  }

  if (route === '/availability' && method === 'GET') {
    const range = validate.dateRange({ from: query.get('from'), to: query.get('to') }, { maxDays: 62 });
    const employeeIdRaw = query.get('employee_id');
    const employeeId = employeeIdRaw ? validate.intId(employeeIdRaw, 'employee_id') : null;
    const grid = await services.availabilityGrid({ from: range.from, to: range.to, employeeId, publicMode: true });
    return respond(req, res, url, 200, { ...grid, refresh_seconds: 60, generated_at: new Date().toISOString() });
  }

  if (route === '/legend' && method === 'GET') {
    return respond(req, res, url, 200, {
      legend: {
        verde: 'disponibilidade confirmada',
        azul: 'serviço fixo (cliente recorrente)',
        laranja: 'serviço extra (pontual)',
        amarelo: 'pendência / horário a confirmar',
        vermelho: 'conflito de horário',
        cadeado: 'data protegida (compromisso fixo do cliente)',
        cinza: 'jornada não informada — não é espaço livre',
      },
      service_kinds: validate.SERVICE_KINDS,
      recurrences: validate.RECURRENCES,
      recurrence_labels: validate.RECURRENCE_LABELS,
    });
  }

  /* ------------------------------------------------------------ auth */

  if (route === '/auth/bootstrap' && (method === 'POST' || method === 'GET')) {
    const body = method === 'POST' ? await readBody(req) : { token: query.get('token'), password: query.get('password') };
    const result = await auth.bootstrap(body);
    return respond(req, res, url, 200, { ...result, message: 'Senha administrativa definida com sucesso.' });
  }

  if (route === '/auth/login' && method === 'POST') {
    const body = await readBody(req);
    const result = await auth.login(body, req);
    res.setHeader('Set-Cookie', result.cookie);
    return respond(req, res, url, 200, {
      token: result.token,
      username: result.username,
      expires_at: result.expires_at,
      session_id: result.session_id,
    });
  }

  if (route === '/auth/logout' && (method === 'POST' || method === 'GET')) {
    const result = await auth.logout(req);
    res.setHeader('Set-Cookie', auth.clearCookie());
    return respond(req, res, url, 200, result);
  }

  if (route === '/auth/session' && method === 'GET') {
    const session = await auth.currentSession(req);
    if (!session) return respond(req, res, url, 401, { authenticated: false });
    return respond(req, res, url, 200, {
      authenticated: true,
      username: session.username,
      session_id: session.id,
      expires_at: session.expires_at,
    });
  }

  if (route === '/auth/password' && method === 'POST') {
    const body = await readBody(req);
    const result = await auth.changePassword(req, body);
    return respond(req, res, url, 200, result);
  }

  /* ----------------------------------------------------------- admin */

  if (route === '/admin/overview' && method === 'GET') {
    await auth.requireAdmin(req);
    return respond(req, res, url, 200, await repo.overview());
  }

  if (parts[0] === 'admin' && parts[1] === 'employees') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;
    const sub = parts[3];

    if (!id && method === 'GET') {
      const search = validate.str(query.get('search') ?? '', 'search', { max: 100 });
      const includeInactive = query.get('include_inactive') !== 'false';
      const rows = await repo.listEmployees({ search, includeInactive, limit: 500 });
      return respond(req, res, url, 200, { employees: rows, count: rows.length });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const created = await repo.createEmployee(validate.employeePayload(body, { partial: false }));
      return respond(req, res, url, 201, { employee: created });
    }

    if (id && !sub && method === 'GET') {
      const employee = await repo.getEmployee(id);
      if (!employee) throw new HttpError(404, 'Funcionário não encontrado.');
      return respond(req, res, url, 200, { employee });
    }

    if (id && !sub && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const updated = await repo.updateEmployee(id, validate.employeePayload(body, { partial: true }));
      return respond(req, res, url, 200, { employee: updated });
    }

    if (id && !sub && method === 'DELETE') {
      const result = await repo.deleteEmployee(id);
      return respond(req, res, url, 200, result);
    }

    if (id && sub === 'tasks' && method === 'GET') {
      const from = query.get('from') ? validate.date(query.get('from'), 'from') : null;
      const to = query.get('to') ? validate.date(query.get('to'), 'to') : null;
      const employee = await repo.getEmployee(id);
      if (!employee) throw new HttpError(404, 'Funcionário não encontrado.');
      const tasks = await repo.employeeTasks(id, { from, to });
      return respond(req, res, url, 200, { employee, tasks, count: tasks.length });
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  if (parts[0] === 'admin' && parts[1] === 'tasks') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;
    const sub = parts[3];

    if (!id && method === 'GET') {
      const from = query.get('from') ? validate.date(query.get('from'), 'from') : null;
      const to = query.get('to') ? validate.date(query.get('to'), 'to') : null;
      const employeeId = query.get('employee_id') ? validate.intId(query.get('employee_id'), 'employee_id') : null;
      const status = query.get('status') ? validate.oneOf(query.get('status'), 'status', validate.TASK_STATUSES, { required: true }) : null;
      const serviceKind = query.get('service_kind') ? validate.oneOf(query.get('service_kind'), 'service_kind', validate.SERVICE_KINDS, { required: true }) : null;
      const rows = await repo.listTasks({ from, to, employeeId, includeClients: true, status, serviceKind });
      // Boolean() explícito: `a && from && to` devolvía el ÚLTIMO operando (la fecha
      // "to"), así que la respuesta traía expanded:"2028-01-28" en vez de true.
      const expanded = Boolean(query.get('expand') === 'series' && from && to);
      const listed = expanded ? services.expandSeries(rows, { from, to }) : rows;
      const tasks = listed.map((task) => ({ ...task, pending_confirmations: services.pendingConfirmations(task) }));
      return respond(req, res, url, 200, { tasks, count: tasks.length, expanded });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const ignoreConflicts = validate.bool(body.ignore_conflicts, 'ignore_conflicts', false);
      const created = await repo.createTask(validate.taskPayload(body, { partial: false }), { ignoreConflicts });
      return respond(req, res, url, 201, { task: { ...created, pending_confirmations: services.pendingConfirmations(created) } });
    }

    if (id && !sub && method === 'GET') {
      const task = await repo.getTask(id);
      if (!task) throw new HttpError(404, 'Tarefa não encontrada.');
      return respond(req, res, url, 200, { task: { ...task, pending_confirmations: services.pendingConfirmations(task) } });
    }

    if (id && !sub && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const ignoreConflicts = validate.bool(body.ignore_conflicts, 'ignore_conflicts', false);
      const unlock = validate.unlockConfirmation(body);
      const updated = await repo.updateTask(id, validate.taskPayload(body, { partial: true }), { ignoreConflicts, unlock });
      return respond(req, res, url, 200, { task: { ...updated, pending_confirmations: services.pendingConfirmations(updated) } });
    }

    if (id && !sub && method === 'DELETE') {
      // DELETE pode vir sem corpo; a confirmação de desbloqueio também cabe na query.
      const body = await readBody(req).catch(() => ({}));
      const unlock = validate.unlockConfirmation(
        body && Object.keys(body).length ? body : { confirm_unlock: query.get('confirm_unlock'), unlock_reason: query.get('unlock_reason') },
      );
      return respond(req, res, url, 200, await repo.deleteTask(id, { unlock }));
    }

    if (id && sub === 'reschedule' && method === 'POST') {
      const body = await readBody(req);
      const payload = {
        date: validate.date(body.date, 'date'),
        start_time: validate.time(body.start_time, 'start_time'),
        end_time: validate.time(body.end_time, 'end_time'),
      };
      const ignoreConflicts = validate.bool(body.ignore_conflicts, 'ignore_conflicts', false);
      const unlock = validate.unlockConfirmation(body);
      const updated = await repo.updateTask(id, payload, { ignoreConflicts, unlock });
      return respond(req, res, url, 200, {
        task: { ...updated, pending_confirmations: services.pendingConfirmations(updated) },
        rescheduled: true,
      });
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  /* ------------------------------------------------------- clientes (003) */

  if (parts[0] === 'admin' && parts[1] === 'clients') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;
    const sub = parts[3];

    if (!id && method === 'GET') {
      const search = validate.str(query.get('search') ?? '', 'search', { max: 100 });
      const kind = query.get('kind') ? validate.oneOf(query.get('kind'), 'kind', validate.CLIENT_KINDS, { required: true }) : null;
      const includeInactive = query.get('include_inactive') === 'true';
      const rows = await services.listClients({ search, kind, includeInactive });
      return respond(req, res, url, 200, { clients: rows, count: rows.length });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const created = await services.createClient(validate.clientPayload(body, { partial: false }));
      return respond(req, res, url, 201, { client: created });
    }

    if (id && !sub && method === 'GET') {
      return respond(req, res, url, 200, { client: await services.getClient(id) });
    }

    if (id && !sub && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const updated = await services.updateClient(id, validate.clientPayload(body, { partial: true }));
      return respond(req, res, url, 200, { client: updated });
    }

    if (id && !sub && method === 'DELETE') {
      return respond(req, res, url, 200, await services.deleteClient(id));
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  /* ------------------------------------- pendências / solicitações (003) */

  if (parts[0] === 'admin' && parts[1] === 'requests') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;
    const sub = parts[3];

    if (!id && method === 'GET') {
      const status = query.get('status') ? validate.oneOf(query.get('status'), 'status', validate.REQUEST_STATUSES, { required: true }) : null;
      const includeScheduled = query.get('include_scheduled') === 'true';
      const rows = await services.listRequests({ status, includeScheduled });
      return respond(req, res, url, 200, { requests: rows, count: rows.length });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const created = await services.createRequest(validate.requestPayload(body, { partial: false }));
      return respond(req, res, url, 201, { request: created });
    }

    if (id && !sub && method === 'GET') {
      return respond(req, res, url, 200, { request: await services.getRequest(id) });
    }

    if (id && !sub && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const updated = await services.updateRequest(id, validate.requestPayload(body, { partial: true }));
      return respond(req, res, url, 200, { request: updated });
    }

    if (id && sub === 'convert' && method === 'POST') {
      const body = await readBody(req);
      const payload = {
        date: body.date !== undefined ? validate.optionalDate(body.date, 'date') : undefined,
        start_time: body.start_time !== undefined ? (body.start_time === null || body.start_time === '' ? null : validate.time(body.start_time, 'start_time')) : undefined,
        end_time: body.end_time !== undefined ? (body.end_time === null || body.end_time === '' ? null : validate.time(body.end_time, 'end_time')) : undefined,
        employee_ids: body.employee_ids !== undefined ? validate.employeeIds(body.employee_ids, { required: false }) : undefined,
        service_kind: body.service_kind !== undefined ? validate.oneOf(body.service_kind, 'service_kind', validate.SERVICE_KINDS, { required: true }) : undefined,
        title: body.title !== undefined ? validate.str(body.title, 'title', { required: true, max: 200 }) : undefined,
        location: body.location !== undefined ? validate.str(body.location ?? '', 'location', { max: 200 }) : undefined,
        protected_date: body.protected_date !== undefined ? validate.bool(body.protected_date, 'protected_date', false) : undefined,
        recurrence: body.recurrence !== undefined ? validate.oneOf(body.recurrence, 'recurrence', validate.RECURRENCES) : undefined,
        recurrence_confirmed: body.recurrence_confirmed !== undefined ? validate.bool(body.recurrence_confirmed, 'recurrence_confirmed', false) : undefined,
        ignore_conflicts: validate.bool(body.ignore_conflicts, 'ignore_conflicts', false),
      };
      const result = await services.convertRequest(id, payload);
      return respond(req, res, url, 201, { ...result, converted: true });
    }

    if (id && !sub && method === 'DELETE') {
      return respond(req, res, url, 200, await services.deleteRequest(id));
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  /* ------------------------------------ disponibilidade e folgas (003) */

  if (parts[0] === 'admin' && parts[1] === 'availability') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;

    if (!id && method === 'GET') {
      const employeeId = query.get('employee_id') ? validate.intId(query.get('employee_id'), 'employee_id') : null;
      const includeInactive = query.get('include_inactive') === 'true';
      const rows = await services.listAvailability({ employeeId, includeInactive });
      return respond(req, res, url, 200, { availability: rows, count: rows.length });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const created = await services.createAvailability(validate.availabilityPayload(body, { partial: false }));
      return respond(req, res, url, 201, { availability: created });
    }

    if (id && (method === 'PATCH' || method === 'PUT')) {
      const body = await readBody(req);
      const updated = await services.updateAvailability(id, validate.availabilityPayload(body, { partial: true }));
      return respond(req, res, url, 200, { availability: updated });
    }

    if (id && method === 'DELETE') {
      return respond(req, res, url, 200, await services.deleteAvailability(id));
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  if (parts[0] === 'admin' && parts[1] === 'availability-grid' && method === 'GET') {
    await auth.requireAdmin(req);
    const range = validate.dateRange({ from: query.get('from'), to: query.get('to') }, { maxDays: 62 });
    const employeeId = query.get('employee_id') ? validate.intId(query.get('employee_id'), 'employee_id') : null;
    const grid = await services.availabilityGrid({ from: range.from, to: range.to, employeeId, publicMode: false });
    return respond(req, res, url, 200, { ...grid, generated_at: new Date().toISOString() });
  }

  if (parts[0] === 'admin' && parts[1] === 'time-off') {
    await auth.requireAdmin(req);
    const id = parts[2] ? validate.intId(parts[2], 'id') : null;

    if (!id && method === 'GET') {
      const from = query.get('from') ? validate.date(query.get('from'), 'from') : null;
      const to = query.get('to') ? validate.date(query.get('to'), 'to') : null;
      const employeeId = query.get('employee_id') ? validate.intId(query.get('employee_id'), 'employee_id') : null;
      const rows = await services.listTimeOff({ from, to, employeeId });
      return respond(req, res, url, 200, { time_off: rows, count: rows.length });
    }

    if (!id && method === 'POST') {
      const body = await readBody(req);
      const created = await services.createTimeOff(validate.timeOffPayload(body, { partial: false }));
      return respond(req, res, url, 201, { time_off: created });
    }

    if (id && method === 'DELETE') {
      return respond(req, res, url, 200, await services.deleteTimeOff(id));
    }

    throw new HttpError(405, `Método ${method} não permitido neste recurso.`);
  }

  if (route === '/admin/conflicts' && method === 'GET') {
    await auth.requireAdmin(req);
    const range = validate.dateRange({ from: query.get('from'), to: query.get('to') }, { maxDays: 400 });
    const tasks = await repo.listTasks({ from: range.from, to: range.to });
    const conflicts = [];
    for (let i = 0; i < tasks.length; i += 1) {
      for (let j = i + 1; j < tasks.length; j += 1) {
        const a = tasks[i];
        const b = tasks[j];
        if (a.date !== b.date) continue;
        if (!(a.start_time < b.end_time && a.end_time > b.start_time)) continue;
        const shared = a.employees.filter((ea) => b.employees.some((eb) => eb.id === ea.id));
        if (shared.length === 0) continue;
        conflicts.push({
          date: a.date,
          employees: shared.map((e) => ({ id: e.id, name: e.name, color: e.color })),
          tasks: [
            { id: a.id, title: a.title, start_time: a.start_time, end_time: a.end_time },
            { id: b.id, title: b.title, start_time: b.start_time, end_time: b.end_time },
          ],
        });
      }
    }
    return respond(req, res, url, 200, {
      from: range.from,
      to: range.to,
      conflicts,
      count: conflicts.length,
    });
  }

  if (route === '/admin/audit' && method === 'GET') {
    await auth.requireAdmin(req);
    const limit = Number(query.get('limit') || 50);
    return respond(req, res, url, 200, { audit: await repo.listAudit({ limit }) });
  }

  /* ------------------------------------------------------ manutenção */

  if (parts[0] === 'maintenance') {
    requireMaintenance(req, url);
    const action = parts[1];

    if (action === 'status' && method === 'GET') {
      return respond(req, res, url, 200, await migrate.status());
    }

    /* TEMPORAL (retirar antes de publicar): devuelve el error real —nombre, mensaje
     * y stack— de una operación de escritura. Sirve para diagnosticar un 500 cuyo
     * stack sólo queda en los logs del proveedor, que no son accesibles. Protegido
     * por MAINTENANCE_SECRET y limita el stack a las rutas del proyecto. */
    if (action === 'diagnose' && (method === 'POST' || method === 'GET')) {
      const body = method === 'POST' ? await readBody(req) : {};
      const target = String(body.target || query.get('target') || 'updateTask');
      const id = Number(body.id || query.get('id') || 0);
      const payload = body.payload || {};
      const options = body.options || {};
      const started = Date.now();
      try {
        const result = await repo[target](id, payload, options);
        return respond(req, res, url, 200, { ok: true, target, id, ms: Date.now() - started, result_type: typeof result });
      } catch (err) {
        const stack = String(err && err.stack ? err.stack : err)
          .split('\n')
          .filter((line) => /faxina|lib\/|backend\/|Error|at /.test(line))
          .slice(0, 14)
          .map((line) => line.replace(/\/var\/task\/[^\s)]*/g, (m) => m.split('/').slice(-2).join('/')));
        return respond(req, res, url, 200, {
          ok: false,
          target,
          id,
          ms: Date.now() - started,
          error_name: err && err.name,
          error_message: err && err.message,
          error_code: err && (err.code || null),
          is_http_error: Boolean(err && err.status),
          status: err && err.status ? err.status : null,
          stack,
        });
      }
    }

    if (action === 'migrate' && (method === 'POST' || method === 'GET')) {
      return respond(req, res, url, 200, await migrate.run());
    }

    if (action === 'audit-db' && method === 'GET') {
      return respond(req, res, url, 200, await migrate.audit());
    }

    if (action === 'e2e-token' && (method === 'POST' || method === 'GET')) {
      const ttlMinutes = Math.min(Math.max(Number(query.get('ttl_minutes') || 15), 1), 60);
      const token = await migrate.issueEphemeralToken({ ttlMinutes, note: query.get('note') || 'e2e' });
      return respond(req, res, url, 200, token);
    }

    if (action === 'reset-bootstrap' && (method === 'POST' || method === 'GET')) {
      return respond(req, res, url, 200, await migrate.resetBootstrap({ confirm: query.get('confirm') }));
    }

    if (action === 'purge-sessions' && (method === 'POST' || method === 'GET')) {
      return respond(req, res, url, 200, { purged: await repo.purgeExpiredSessions() });
    }

    if (action === 'selftest' && (method === 'POST' || method === 'GET')) {
      const suite = query.get('suite') || 's1_public';
      const base = `https://${req.headers.host || 'faxinacalendar-backend.vercel.app'}`;
      return respond(req, res, url, 200, await selftest.run(suite, base));
    }

    if (action === 'selftest-suites' && method === 'GET') {
      return respond(req, res, url, 200, { suites: selftest.SUITES });
    }

    if (action === 'seed-real-data' && (method === 'POST' || method === 'GET')) {
      // Dados reais do cliente: idempotente e SEM remoção (nunca se apaga informação do cliente).
      return respond(req, res, url, 200, await selftest.seedRealData());
    }

    if (action === 'seed-demo' && (method === 'POST' || method === 'GET')) {
      const remove = query.get('remove') === '1' || query.get('remove') === 'true';
      return respond(req, res, url, 200, await selftest.seedDemo({ remove }));
    }

    if (action === 'cleanup-test-data' && (method === 'POST' || method === 'GET')) {
      return respond(req, res, url, 200, await selftest.cleanupTestData({ includeDemo: true }));
    }

    throw new HttpError(404, 'Ação de manutenção desconhecida.');
  }

  if (route === '/' && method === 'GET') {
    return respond(req, res, url, 200, {
      service: 'Faxina Calendar API',
      version: APP_VERSION,
      endpoints: [
        'GET /api/health', 'GET /api/config', 'GET /api/calendar?from&to&employee_id', 'GET /api/employees',
        'GET /api/availability?from&to&employee_id', 'GET /api/legend',
        'GET /api/admin/status', 'POST /api/auth/bootstrap', 'POST /api/auth/login', 'POST /api/auth/logout',
        'GET /api/auth/session', 'POST /api/auth/password', 'GET /api/admin/overview',
        'GET|POST /api/admin/employees', 'GET|PATCH|DELETE /api/admin/employees/:id',
        'GET /api/admin/employees/:id/tasks', 'GET|POST /api/admin/tasks?expand=series', 'GET|PATCH|DELETE /api/admin/tasks/:id',
        'POST /api/admin/tasks/:id/reschedule', 'GET /api/admin/conflicts?from&to', 'GET /api/admin/audit',
        'GET|POST /api/admin/clients', 'GET|PATCH|DELETE /api/admin/clients/:id',
        'GET|POST /api/admin/requests', 'GET|PATCH|DELETE /api/admin/requests/:id', 'POST /api/admin/requests/:id/convert',
        'GET|POST /api/admin/availability', 'PATCH|DELETE /api/admin/availability/:id',
        'GET /api/admin/availability-grid?from&to', 'GET|POST /api/admin/time-off', 'DELETE /api/admin/time-off/:id',
      ],
    });
  }

  throw new HttpError(404, 'Recurso não encontrado.', { route });
}

module.exports = async (req, res, parsedUrl) => {
  const url = parsedUrl || new URL(req.url, 'http://localhost');
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  try {
    return await handle(req, res, url);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const payload = {
      error: status === 500 ? 'Erro interno do servidor.' : err.message,
      status,
      ...(err.details ? { details: err.details } : {}),
      path: url.pathname,
      ip: status === 429 || status === 423 ? clientIp(req) : undefined,
    };
    if (status === 500) {
      // Nunca vazar stack/segredos para o cliente; manter no log do provedor.
      console.error(`[faxina-api] ${err && err.stack ? err.stack : String(err)}`);
    }
    try {
      return respond(req, res, url, status, payload);
    } catch (_) {
      res.statusCode = status;
      return res.end(JSON.stringify({ error: payload.error, status }));
    }
  }
};
