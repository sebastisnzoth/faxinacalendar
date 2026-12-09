'use strict';

/**
 * Normaliza un valor DATE de PostgreSQL a 'YYYY-MM-DD'.
 * Acepta texto (parser configurado en lib/db.js) y, de forma defensiva, Date.
 */
function isoDate(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const text = String(value).trim();
  return text.length >= 10 ? text.slice(0, 10) : text;
}


const { withDb, withTransaction } = require('./db');
const { HttpError } = require('./http');

/** TIME de PostgreSQL → 'HH:MM', tolerando NULL (horário ainda não informado). */
function hhmm(value) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, 5);
}

/** TIME de PostgreSQL → 'HH:MM:SS' para reenviar ao banco, tolerando NULL. */
function hhmmss(value) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, 8);
}

const PALETTE = [
  '#10b981', '#0ea5e9', '#8b5cf6', '#f59e0b', '#ef4444',
  '#14b8a6', '#6366f1', '#ec4899', '#84cc16', '#f97316',
  '#06b6d4', '#a855f7',
];

/* ------------------------------------------------------------------ helpers */

function employeeRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    color: row.color,
    active: row.active,
    notes: row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function taskRow(row) {
  return {
    id: Number(row.id),
    title: row.title,
    description: row.description ?? '',
    location: row.location ?? '',
    location_public: row.location_public ?? false,
    notes: row.notes ?? '',
    date: isoDate(row.date),
    start_time: hhmm(row.start_time),
    end_time: hhmm(row.end_time),
    /* --- adaptación 003: serviços de limpeza ---------------------------- */
    client_id: row.client_id === undefined || row.client_id === null ? null : Number(row.client_id),
    service_kind: row.service_kind ?? 'extra',
    status: row.status ?? 'confirmado',
    title_public: row.title_public ?? true,
    recurrence: row.recurrence ?? null,
    recurrence_confirmed: row.recurrence_confirmed ?? false,
    recurrence_note: row.recurrence_note ?? '',
    recurrence_end_date: row.recurrence_end_date === undefined ? null : isoDate(row.recurrence_end_date),
    protected_date: row.protected_date ?? false,
    protected_reason: row.protected_reason ?? '',
    time_confirmed: row.time_confirmed ?? true,
    series_id: row.series_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Anexa os clientes de cada serviço (tabela task_clients + client_id).
 * Uso interno/admin: nomes de clientes nunca vão para o calendário público.
 */
async function attachClients(client, tasks) {
  if (!tasks || tasks.length === 0) return tasks;
  const ids = tasks.map((t) => t.id);
  const res = await client.query(
    `SELECT tc.task_id, c.id, c.name, c.kind
     FROM public.task_clients tc JOIN public.clients c ON c.id = tc.client_id
     WHERE tc.task_id = ANY($1::bigint[]) ORDER BY c.name ASC`,
    [ids],
  );
  const byTask = new Map();
  for (const row of res.rows) {
    const key = Number(row.task_id);
    if (!byTask.has(key)) byTask.set(key, []);
    byTask.get(key).push({ id: Number(row.id), name: row.name, kind: row.kind });
  }
  for (const task of tasks) task.clients = byTask.get(task.id) || [];
  return tasks;
}

async function replaceTaskClients(client, taskId, clientIds) {
  await client.query('DELETE FROM public.task_clients WHERE task_id = $1', [taskId]);
  for (const clientId of clientIds) {
    await client.query('INSERT INTO public.task_clients (task_id, client_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [taskId, clientId]);
  }
}

/** Normaliza client_id + client_ids e valida que existam. */
async function resolveClientLinks(client, payload, fallback = []) {
  const wanted = [];
  if (payload.client_id) wanted.push(Number(payload.client_id));
  for (const id of payload.client_ids || []) if (!wanted.includes(Number(id))) wanted.push(Number(id));
  const ids = wanted.length ? wanted : fallback;
  if (ids.length === 0) return [];
  const res = await client.query('SELECT id, name FROM public.clients WHERE id = ANY($1::bigint[])', [ids]);
  if (res.rows.length !== ids.length) {
    const found = new Set(res.rows.map((r) => Number(r.id)));
    throw new HttpError(422, 'Um ou mais clientes não existem.', { missing_client_ids: ids.filter((id) => !found.has(id)) });
  }
  return ids;
}

async function nextColor(client) {
  const used = await client.query('SELECT color FROM public.employees');
  const taken = new Set(used.rows.map((r) => String(r.color).toLowerCase()));
  return PALETTE.find((c) => !taken.has(c)) || PALETTE[taken.size % PALETTE.length];
}

/* ---------------------------------------------------------------- employees */

async function listEmployees({ search = '', includeInactive = true, limit = 500 } = {}) {
  return withDb(async (client) => {
    const params = [];
    let where = '';
    if (!includeInactive) where = 'WHERE active = true';
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where = where ? `${where} AND lower(name) LIKE $1` : 'WHERE lower(name) LIKE $1';
    }
    params.push(limit);
    const res = await client.query(
      `SELECT * FROM public.employees ${where} ORDER BY lower(name) ASC, id ASC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(employeeRow);
  });
}

async function getEmployee(id) {
  return withDb(async (client) => {
    const res = await client.query('SELECT * FROM public.employees WHERE id = $1', [id]);
    return res.rows[0] ? employeeRow(res.rows[0]) : null;
  });
}

async function createEmployee(payload) {
  return withTransaction(async (client) => {
    const color = payload.color || (await nextColor(client));
    const res = await client.query(
      `INSERT INTO public.employees (name, color, notes, active)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [payload.name, color, payload.notes ?? '', payload.active ?? true],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'employee.create',
      entity: 'employee',
      entity_id: String(res.rows[0].id),
      detail: { name: res.rows[0].name },
    });
    return employeeRow(res.rows[0]);
  });
}

async function updateEmployee(id, patch) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.employees WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Funcionário não encontrado.');
    const row = current.rows[0];
    const next = {
      name: patch.name ?? row.name,
      color: patch.color ?? row.color,
      notes: patch.notes ?? row.notes,
      active: patch.active ?? row.active,
    };
    const res = await client.query(
      `UPDATE public.employees SET name = $2, color = $3, notes = $4, active = $5
       WHERE id = $1 RETURNING *`,
      [id, next.name, next.color, next.notes, next.active],
    );
    await logAction(client, {
      actor: 'admin',
      action: patch.active === undefined ? 'employee.update' : patch.active ? 'employee.activate' : 'employee.deactivate',
      entity: 'employee',
      entity_id: String(id),
      detail: { changed: Object.keys(patch) },
    });
    return employeeRow(res.rows[0]);
  });
}

async function deleteEmployee(id) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT id, name FROM public.employees WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Funcionário não encontrado.');
    const used = await client.query('SELECT COUNT(*)::int AS n FROM public.assignments WHERE employee_id = $1', [id]);
    if (used.rows[0].n > 0) {
      throw new HttpError(409, 'Este funcionário possui tarefas atribuídas no histórico. Desative-o em vez de excluir.', {
        assignments: used.rows[0].n,
      });
    }
    await client.query('DELETE FROM public.employees WHERE id = $1', [id]);
    await logAction(client, {
      actor: 'admin',
      action: 'employee.delete',
      entity: 'employee',
      entity_id: String(id),
      detail: { name: current.rows[0].name },
    });
    return { id: Number(id), deleted: true };
  });
}

async function employeeTasks(id, { from, to } = {}) {
  return withDb(async (client) => {
    const params = [id];
    let filter = '';
    if (from && to) {
      params.push(from, to);
      filter = 'AND t.date BETWEEN $2::date AND $3::date';
    }
    const res = await client.query(
      `SELECT t.* FROM public.tasks t
       JOIN public.assignments a ON a.task_id = t.id
       WHERE a.employee_id = $1 ${filter}
       ORDER BY t.date ASC, t.start_time ASC`,
      params,
    );
    return res.rows.map(taskRow);
  });
}

/* -------------------------------------------------------------------- tasks */

const CONFLICT_SQL = `
  SELECT t.id, t.title, t.date, t.start_time, t.end_time,
         e.id AS employee_id, e.name AS employee_name, e.color AS employee_color
  FROM public.assignments a
  JOIN public.tasks t ON t.id = a.task_id
  JOIN public.employees e ON e.id = a.employee_id
  WHERE t.date = $1::date
    AND a.employee_id = ANY($2::bigint[])
    AND t.start_time IS NOT NULL
    AND t.end_time IS NOT NULL
    AND t.status <> 'cancelado'
    AND t.start_time < $4::time
    AND t.end_time > $3::time
    AND ($5::bigint IS NULL OR t.id <> $5::bigint)
  ORDER BY t.start_time ASC, e.name ASC`;

async function findConflicts(client, { date, start_time, end_time, employee_ids, exclude_task_id = null }) {
  if (!employee_ids || employee_ids.length === 0) return [];
  // Sem horário confirmado não há sobreposição detectável (nada de falso conflito).
  if (!start_time || !end_time) return [];
  const res = await client.query(CONFLICT_SQL, [date, employee_ids, start_time, end_time, exclude_task_id]);
  const byTask = new Map();
  for (const row of res.rows) {
    const key = Number(row.id);
    if (!byTask.has(key)) {
      byTask.set(key, {
        task_id: key,
        title: row.title,
        date: isoDate(row.date),
        start_time: hhmm(row.start_time),
        end_time: hhmm(row.end_time),
        employees: [],
      });
    }
    byTask.get(key).employees.push({
      id: Number(row.employee_id),
      name: row.employee_name,
      color: row.employee_color,
    });
  }
  return [...byTask.values()];
}

async function checkEmployeesExist(client, ids) {
  if (!ids || ids.length === 0) return [];
  const res = await client.query('SELECT id, name, active FROM public.employees WHERE id = ANY($1::bigint[])', [ids]);
  if (res.rows.length !== ids.length) {
    const found = new Set(res.rows.map((r) => Number(r.id)));
    const missing = ids.filter((id) => !found.has(id));
    throw new HttpError(422, 'Um ou mais funcionários não existem.', { missing_employee_ids: missing });
  }
  return res.rows;
}

async function replaceAssignments(client, taskId, employeeIds) {
  await client.query('DELETE FROM public.assignments WHERE task_id = $1', [taskId]);
  for (const employeeId of employeeIds) {
    await client.query('INSERT INTO public.assignments (task_id, employee_id) VALUES ($1, $2)', [taskId, employeeId]);
  }
}

async function taskWithEmployees(client, taskId) {
  const taskRes = await client.query('SELECT * FROM public.tasks WHERE id = $1', [taskId]);
  if (!taskRes.rows[0]) return null;
  const assignRes = await client.query(
    `SELECT e.id, e.name, e.color, e.active
     FROM public.assignments a JOIN public.employees e ON e.id = a.employee_id
     WHERE a.task_id = $1 ORDER BY e.name ASC`,
    [taskId],
  );
  const task = taskRow(taskRes.rows[0]);
  task.employees = assignRes.rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    color: r.color,
    active: r.active,
  }));
  return task;
}

async function listTasks({ from, to, employeeId = null, includeInactiveEmployees = true, includeClients = false, status = null, serviceKind = null } = {}) {
  return withDb(async (client) => {
    const params = [];
    const where = [];
    if (from) {
      params.push(from);
      where.push(`t.date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      where.push(`t.date <= $${params.length}::date`);
    }
    if (employeeId) {
      params.push(employeeId);
      where.push(`EXISTS (SELECT 1 FROM public.assignments a WHERE a.task_id = t.id AND a.employee_id = $${params.length})`);
    }
    if (status) {
      params.push(status);
      where.push(`t.status = $${params.length}`);
    }
    if (serviceKind) {
      params.push(serviceKind);
      where.push(`t.service_kind = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await client.query(
      `SELECT t.* FROM public.tasks t ${clause} ORDER BY t.date ASC, t.start_time ASC, t.id ASC LIMIT 2000`,
      params,
    );
    const tasks = res.rows.map(taskRow);
    if (tasks.length === 0) return [];

    const ids = tasks.map((t) => t.id);
    const assignRes = await client.query(
      `SELECT a.task_id, e.id, e.name, e.color, e.active
       FROM public.assignments a JOIN public.employees e ON e.id = a.employee_id
       WHERE a.task_id = ANY($1::bigint[])
       ORDER BY e.name ASC`,
      [ids],
    );
    const map = new Map(tasks.map((t) => [t.id, t]));
    for (const t of tasks) t.employees = [];
    for (const row of assignRes.rows) {
      if (!includeInactiveEmployees && !row.active) continue;
      const task = map.get(Number(row.task_id));
      if (task) {
        task.employees.push({ id: Number(row.id), name: row.name, color: row.color, active: row.active });
      }
    }
    if (includeClients) await attachClients(client, tasks);
    return tasks;
  });
}

async function getTask(id) {
  return withDb(async (client) => {
    const task = await taskWithEmployees(client, id);
    if (task) await attachClients(client, [task]);
    return task;
  });
}

async function createTaskWithClient(client, payload, { ignoreConflicts = false } = {}) {
  {
    const employeeIds = payload.employee_ids || [];
    // Serviço sem horário confirmado pode ficar sem responsável (dado não inventado).
    const timeConfirmed = payload.time_confirmed !== false && Boolean(payload.start_time && payload.end_time);
    await checkEmployeesExist(client, employeeIds);
    if (employeeIds.length === 0 && timeConfirmed) {
      throw new HttpError(422, 'Informe ao menos um funcionário responsável.', { field: 'employee_ids' });
    }
    const clientIds = await resolveClientLinks(client, payload);
    const conflicts = timeConfirmed
      ? await findConflicts(client, {
          date: payload.date,
          start_time: payload.start_time,
          end_time: payload.end_time,
          employee_ids: employeeIds,
        })
      : [];
    if (conflicts.length > 0 && !ignoreConflicts) {
      throw new HttpError(409, 'Conflito de horário detectado para um ou mais funcionários.', { conflicts });
    }
    const status = payload.status ?? (timeConfirmed ? 'confirmado' : 'pendente');
    const res = await client.query(
      `INSERT INTO public.tasks
         (title, description, location, location_public, notes, date, start_time, end_time,
          client_id, service_kind, status, title_public, recurrence, recurrence_confirmed,
          recurrence_note, recurrence_end_date, protected_date, protected_reason, time_confirmed)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::time, $8::time, $9, $10, $11, $12, $13, $14, $15, $16::date, $17, $18, $19)
       RETURNING id`,
      [
        payload.title,
        payload.description ?? '',
        payload.location ?? '',
        payload.location_public ?? false,
        payload.notes ?? '',
        payload.date,
        payload.start_time ?? null,
        payload.end_time ?? null,
        clientIds[0] ?? null,
        payload.service_kind ?? 'extra',
        status,
        payload.title_public ?? true,
        payload.recurrence ?? null,
        payload.recurrence_confirmed ?? false,
        payload.recurrence_note ?? '',
        payload.recurrence_end_date ?? null,
        payload.protected_date ?? false,
        payload.protected_reason ?? '',
        timeConfirmed,
      ],
    );
    const taskId = Number(res.rows[0].id);
    if (payload.recurrence_confirmed && payload.recurrence) {
      await client.query(`UPDATE public.tasks SET series_id = 'task-' || id WHERE id = $1`, [taskId]);
    }
    await replaceAssignments(client, taskId, employeeIds);
    await replaceTaskClients(client, taskId, clientIds);
    await logAction(client, {
      actor: 'admin',
      action: 'task.create',
      entity: 'task',
      entity_id: String(taskId),
      detail: {
        title: payload.title,
        date: payload.date,
        employee_ids: employeeIds,
        client_ids: clientIds,
        service_kind: payload.service_kind ?? 'extra',
        status,
        time_confirmed: timeConfirmed,
        protected_date: payload.protected_date ?? false,
        recurrence: payload.recurrence ?? null,
        recurrence_confirmed: payload.recurrence_confirmed ?? false,
        conflicts_overridden: conflicts.length,
      },
    });
    const task = await taskWithEmployees(client, taskId);
    await attachClients(client, [task]);
    task.conflicts = conflicts;
    return task;
  }
}

async function createTask(payload, options = {}) {
  return withTransaction((client) => createTaskWithClient(client, payload, options));
}

async function updateTask(id, payload, { ignoreConflicts = false, unlock = { confirmed: false, reason: '' } } = {}) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.tasks WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Tarefa não encontrada.');
    const row = current.rows[0];

    /* ------------------------------------------------ data protegida (🔒) */
    const touchesSchedule =
      payload.date !== undefined ||
      payload.start_time !== undefined ||
      payload.end_time !== undefined ||
      payload.time_confirmed !== undefined ||
      payload.recurrence !== undefined ||
      payload.recurrence_confirmed !== undefined ||
      payload.client_id !== undefined ||
      payload.client_ids !== undefined ||
      (payload.status !== undefined && payload.status !== row.status);
    if (row.protected_date && touchesSchedule && !unlock.confirmed) {
      throw new HttpError(
        423,
        'Data protegida: este compromisso fixo do cliente não pode ser alterado normalmente. Envie confirm_unlock=true com unlock_reason para registrar a exceção.',
        { protected_date: true, task_id: Number(id), protected_reason: row.protected_reason || '', requires: ['confirm_unlock', 'unlock_reason'] },
      );
    }

    const next = {
      title: payload.title ?? row.title,
      description: payload.description ?? row.description,
      location: payload.location ?? row.location,
      location_public: payload.location_public ?? row.location_public,
      notes: payload.notes ?? row.notes,
      date: payload.date ?? isoDate(row.date),
      start_time: payload.start_time !== undefined ? payload.start_time : hhmmss(row.start_time),
      end_time: payload.end_time !== undefined ? payload.end_time : hhmmss(row.end_time),
      service_kind: payload.service_kind ?? row.service_kind,
      status: payload.status ?? row.status,
      title_public: payload.title_public ?? row.title_public,
      recurrence: payload.recurrence !== undefined ? payload.recurrence : row.recurrence,
      recurrence_confirmed: payload.recurrence_confirmed ?? row.recurrence_confirmed,
      recurrence_note: payload.recurrence_note ?? row.recurrence_note,
      recurrence_end_date: payload.recurrence_end_date !== undefined ? payload.recurrence_end_date : isoDate(row.recurrence_end_date),
      protected_date: payload.protected_date ?? row.protected_date,
      protected_reason: payload.protected_reason ?? row.protected_reason,
    };
    next.time_confirmed =
      payload.time_confirmed !== undefined
        ? payload.time_confirmed
        : Boolean(next.start_time && next.end_time) && row.time_confirmed;
    if (next.time_confirmed && (!next.start_time || !next.end_time)) {
      throw new HttpError(422, 'Não é possível confirmar o horário sem informar início e fim.', { field: 'time_confirmed' });
    }
    if (next.start_time && next.end_time && next.end_time <= next.start_time) {
      throw new HttpError(422, 'O horário final deve ser maior que o horário inicial.', { field: 'end_time' });
    }
    if (next.recurrence_confirmed && !next.recurrence) {
      throw new HttpError(422, 'Para confirmar a recorrência é preciso informar a frequência.', { field: 'recurrence' });
    }

    const employeeIds =
      payload.employee_ids !== undefined
        ? payload.employee_ids
        : (await client.query('SELECT employee_id FROM public.assignments WHERE task_id = $1', [id])).rows.map((r) => Number(r.employee_id));
    await checkEmployeesExist(client, employeeIds);
    if (employeeIds.length === 0 && next.time_confirmed) {
      throw new HttpError(422, 'Informe ao menos um funcionário responsável.', { field: 'employee_ids' });
    }

    const existingLinks = (
      await client.query('SELECT client_id FROM public.task_clients WHERE task_id = $1 ORDER BY client_id ASC', [id])
    ).rows.map((r) => Number(r.client_id));
    const fallbackLinks = existingLinks.length ? existingLinks : (row.client_id ? [Number(row.client_id)] : []);
    const clientIds = await resolveClientLinks(client, payload, fallbackLinks);

    const conflicts = next.time_confirmed
      ? await findConflicts(client, {
          date: next.date,
          start_time: next.start_time,
          end_time: next.end_time,
          employee_ids: employeeIds,
          exclude_task_id: Number(id),
        })
      : [];
    if (conflicts.length > 0 && !ignoreConflicts) {
      throw new HttpError(409, 'Conflito de horário detectado para um ou mais funcionários.', { conflicts });
    }

    await client.query(
      `UPDATE public.tasks
       SET title = $2, description = $3, location = $4, location_public = $5, notes = $6,
           date = $7::date, start_time = $8::time, end_time = $9::time,
           client_id = $10, service_kind = $11, status = $12, title_public = $13,
           recurrence = $14, recurrence_confirmed = $15, recurrence_note = $16,
           recurrence_end_date = $17::date, protected_date = $18, protected_reason = $19,
           time_confirmed = $20,
           series_id = CASE WHEN $15::boolean AND $14::text IS NOT NULL
                            THEN COALESCE(series_id, 'task-' || id)
                            ELSE NULL
                       END
       WHERE id = $1`,
      [
        id, next.title, next.description, next.location, next.location_public, next.notes,
        next.date, next.start_time, next.end_time,
        clientIds[0] ?? null, next.service_kind, next.status, next.title_public,
        next.recurrence, next.recurrence_confirmed, next.recurrence_note,
        next.recurrence_end_date, next.protected_date, next.protected_reason,
        next.time_confirmed,
      ],
    );
    await replaceAssignments(client, Number(id), employeeIds);
    await replaceTaskClients(client, Number(id), clientIds);
    await logAction(client, {
      actor: 'admin',
      action: unlock.confirmed && row.protected_date ? 'task.update_protected' : 'task.update',
      entity: 'task',
      entity_id: String(id),
      detail: {
        changed: Object.keys(payload),
        conflicts_overridden: conflicts.length,
        protected_date: Boolean(row.protected_date),
        unlock_confirmed: Boolean(unlock.confirmed),
        unlock_reason: unlock.reason || undefined,
      },
    });
    const task = await taskWithEmployees(client, Number(id));
    await attachClients(client, [task]);
    task.conflicts = conflicts;
    return task;
  });
}

async function deleteTask(id, { unlock = { confirmed: false, reason: '' } } = {}) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT id, title, protected_date, protected_reason FROM public.tasks WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Tarefa não encontrada.');
    if (current.rows[0].protected_date && !unlock.confirmed) {
      throw new HttpError(
        423,
        'Data protegida: este compromisso fixo do cliente não pode ser excluído normalmente. Envie confirm_unlock=true com unlock_reason para registrar a exceção.',
        { protected_date: true, task_id: Number(id), protected_reason: current.rows[0].protected_reason || '', requires: ['confirm_unlock', 'unlock_reason'] },
      );
    }
    const res = await client.query('DELETE FROM public.tasks WHERE id = $1 RETURNING id, title', [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Tarefa não encontrada.');
    await logAction(client, {
      actor: 'admin',
      action: unlock.confirmed && current.rows[0].protected_date ? 'task.delete_protected' : 'task.delete',
      entity: 'task',
      entity_id: String(id),
      detail: { title: res.rows[0].title, protected_date: Boolean(current.rows[0].protected_date), unlock_reason: unlock.reason || undefined },
    });
    return { id: Number(id), deleted: true };
  });
}

/* ------------------------------------------------------------- calendar/public */

const SERVICE_LABELS = { fixo: 'Serviço fixo', extra: 'Serviço extra' };

/**
 * Calendário PÚBLICO (somente leitura). Nunca inclui nome/contato/endereço de
 * cliente: se o título não é público, mostra apenas o rótulo do tipo de serviço.
 * Pendências e cancelados são internos e não aparecem aqui.
 */
async function publicCalendar({ from, to, employeeId = null }) {
  const tasks = await listTasks({ from, to, employeeId });
  return tasks
    .filter((task) => task.status === 'confirmado')
    .map((task) => ({
      id: task.id,
      title: task.title_public ? task.title : SERVICE_LABELS[task.service_kind] || 'Serviço',
      title_public: task.title_public,
      date: task.date,
      start_time: task.start_time,
      end_time: task.end_time,
      time_confirmed: task.time_confirmed,
      service_kind: task.service_kind,
      protected_date: task.protected_date,
      recurrence: task.recurrence_confirmed ? task.recurrence : null,
      recurrence_confirmed: task.recurrence_confirmed,
      location: task.location_public ? task.location : '',
      location_public: task.location_public,
      employees: task.employees.map((e) => ({ id: e.id, name: e.name, color: e.color })),
    }));
}

/* ------------------------------------------------------------------- auth */

async function getAdminByUsername(username) {
  return withDb(async (client) => {
    const res = await client.query('SELECT * FROM public.admin_users WHERE username = $1', [username]);
    return res.rows[0] || null;
  });
}

async function bootstrapAdmin({ username, passwordHash, actor = 'bootstrap' }) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE public.admin_users
       SET password_hash = $2, activated_at = now(), bootstrap_used_at = now(),
           failed_attempts = 0, locked_until = NULL
       WHERE username = $1
       RETURNING id, username, activated_at`,
      [username, passwordHash],
    );
    if (!res.rows[0]) throw new HttpError(404, 'Conta administrativa não encontrada.');
    await logAction(client, {
      actor,
      action: 'auth.bootstrap',
      entity: 'admin_user',
      entity_id: String(res.rows[0].id),
      detail: { username },
    });
    return res.rows[0];
  });
}

async function updateAdminPassword({ username, passwordHash }) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE public.admin_users SET password_hash = $2, failed_attempts = 0, locked_until = NULL
       WHERE username = $1 RETURNING id`,
      [username, passwordHash],
    );
    if (!res.rows[0]) throw new HttpError(404, 'Conta administrativa não encontrada.');
    await client.query(
      'DELETE FROM public.sessions WHERE admin_user_id = $1',
      [res.rows[0].id],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'auth.password_change',
      entity: 'admin_user',
      entity_id: String(res.rows[0].id),
      detail: { username, sessions_revoked: true },
    });
    return { id: Number(res.rows[0].id) };
  });
}

async function registerLoginFailure({ username, ipHash, lockUntil }) {
  return withDb(async (client) => {
    await client.query(
      'INSERT INTO public.login_attempts (username, ip_hash, success) VALUES ($1, $2, false)',
      [username, ipHash],
    );
    const res = await client.query(
      `UPDATE public.admin_users
       SET failed_attempts = failed_attempts + 1, locked_until = $2
       WHERE username = $1
       RETURNING failed_attempts, locked_until`,
      [username, lockUntil],
    );
    await logAction(client, {
      actor: username || 'anonymous',
      action: 'auth.login_failed',
      entity: 'admin_user',
      entity_id: username,
      detail: { ip_hash: ipHash, locked_until: lockUntil },
    });
    return res.rows[0] || null;
  });
}

async function registerLoginSuccess({ adminUserId, username, ipHash }) {
  return withDb(async (client) => {
    await client.query(
      'INSERT INTO public.login_attempts (username, ip_hash, success) VALUES ($1, $2, true)',
      [username, ipHash],
    );
    await client.query(
      `UPDATE public.admin_users
       SET failed_attempts = 0, locked_until = NULL, last_login_at = now()
       WHERE id = $1`,
      [adminUserId],
    );
  });
}

async function countRecentIpAttempts(ipHash, windowMinutes) {
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT COUNT(*)::int AS n FROM public.login_attempts
       WHERE ip_hash = $1 AND success = false AND created_at > now() - make_interval(mins => $2::int)`,
      [ipHash, Number(windowMinutes)],
    );
    return res.rows[0]?.n ?? 0;
  });
}

async function createSession({ adminUserId, tokenHash, expiresAt, userAgent, ipHash }) {
  return withDb(async (client) => {
    const res = await client.query(
      `INSERT INTO public.sessions (id, admin_user_id, token_hash, expires_at, user_agent, ip_hash)
       VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5)
       RETURNING id, expires_at, created_at`,
      [adminUserId, tokenHash, expiresAt, String(userAgent || '').slice(0, 300), String(ipHash || '').slice(0, 64)],
    );
    return res.rows[0];
  });
}

async function resolveSession(tokenHash) {
  return withDb(async (client) => {
    const res = await client.query(
      `UPDATE public.sessions s
       SET expires_at = CASE
             WHEN s.expires_at < now() + interval '3 hours'
             THEN now() + make_interval(mins => $2::int)
             ELSE s.expires_at
           END
       FROM public.admin_users u
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND u.id = s.admin_user_id
       RETURNING s.id, s.admin_user_id, s.expires_at, s.created_at, u.username`,
      [tokenHash, require('./config').sessionTtlMinutes],
    );
    return res.rows[0] || null;
  });
}

async function revokeSession(sessionId) {
  return withDb(async (client) => {
    const res = await client.query(
      `UPDATE public.sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
      [sessionId],
    );
    if (res.rows[0]) {
      await client.query(
        `INSERT INTO public.audit_log (actor, action, entity, entity_id, detail)
         VALUES ('admin', 'auth.logout', 'session', $1, '{}'::jsonb)`,
        [String(sessionId)],
      );
    }
    return Boolean(res.rows[0]);
  });
}

async function purgeExpiredSessions() {
  return withDb(async (client) => {
    const res = await client.query(
      `DELETE FROM public.sessions WHERE expires_at < now() - interval '1 day' OR revoked_at < now() - interval '7 days'`,
    );
    return res.rowCount;
  });
}

/* ------------------------------------------------------------------- audit */

async function logAction(client, { actor, action, entity = '', entity_id = '', detail = {} }) {
  await client.query(
    `INSERT INTO public.audit_log (actor, action, entity, entity_id, detail)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [String(actor).slice(0, 80), String(action).slice(0, 80), String(entity).slice(0, 40), String(entity_id).slice(0, 40), JSON.stringify(detail)],
  );
}

async function listAudit({ limit = 50 } = {}) {
  return withDb(async (client) => {
    const res = await client.query(
      `SELECT id, actor, action, entity, entity_id, detail, created_at
       FROM public.audit_log ORDER BY created_at DESC, id DESC LIMIT $1`,
      [Math.min(Math.max(Number(limit) || 50, 1), 500)],
    );
    return res.rows;
  });
}

/* ---------------------------------------------------------------- overview */

async function overview() {
  return withDb(async (client) => {
    const q = async (sql, params = []) => (await client.query(sql, params)).rows[0];
    const employees = await q('SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE active)::int AS active FROM public.employees');
    const tasks = await q(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE date = CURRENT_DATE)::int AS today,
              COUNT(*) FILTER (WHERE date > CURRENT_DATE)::int AS upcoming,
              COUNT(*) FILTER (WHERE date < CURRENT_DATE)::int AS past
       FROM public.tasks`,
    );
    const assignments = await q('SELECT COUNT(*)::int AS total FROM public.assignments');
    const clients = await q(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE kind = 'fixo')::int AS fixed,
              COUNT(*) FILTER (WHERE kind = 'extra')::int AS extra,
              COUNT(*) FILTER (WHERE active)::int AS active,
              COUNT(*) FILTER (WHERE confirmation_pending <> '')::int AS pending_confirmation
       FROM public.clients`,
    );
    const services = await q(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE service_kind = 'fixo')::int AS fixed,
              COUNT(*) FILTER (WHERE service_kind = 'extra')::int AS extra,
              COUNT(*) FILTER (WHERE protected_date)::int AS protected_dates,
              COUNT(*) FILTER (WHERE NOT time_confirmed)::int AS time_pending,
              COUNT(*) FILTER (WHERE recurrence_confirmed)::int AS recurring
       FROM public.tasks WHERE status <> 'cancelado'`,
    );
    const requests = await q(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'novo')::int AS new,
              COUNT(*) FILTER (WHERE status = 'em_analise')::int AS in_review,
              COUNT(*) FILTER (WHERE status = 'agendado')::int AS scheduled
       FROM public.service_requests`,
    );
    const availability = await q(
      `SELECT COUNT(*)::int AS windows,
              COUNT(DISTINCT employee_id)::int AS employees_with_schedule,
              (SELECT COUNT(*)::int FROM public.employees WHERE active) - COUNT(DISTINCT employee_id)::int AS employees_unknown
       FROM public.employee_availability WHERE active`,
    );
    const timeOff = await q('SELECT COUNT(*)::int AS total FROM public.employee_time_off');
    const nextTasks = await client.query(
      `SELECT t.* FROM public.tasks t
       WHERE t.date >= CURRENT_DATE AND t.status <> 'cancelado'
       ORDER BY t.date ASC, t.start_time ASC NULLS LAST, t.id ASC
       LIMIT 8`,
    );
    const nextIds = nextTasks.rows.map((r) => Number(r.id));
    let assignRows = [];
    if (nextIds.length) {
      assignRows = (
        await client.query(
          `SELECT a.task_id, e.id, e.name, e.color FROM public.assignments a
           JOIN public.employees e ON e.id = a.employee_id
           WHERE a.task_id = ANY($1::bigint[]) ORDER BY e.name ASC`,
          [nextIds],
        )
      ).rows;
    }
    const conflicts = await client.query(
      `SELECT a.employee_id, e.name AS employee_name, x.id AS task_a, y.id AS task_b, x.date
       FROM public.tasks x
       JOIN public.tasks y ON y.id > x.id AND y.date = x.date
       JOIN public.assignments a ON a.task_id = x.id
       JOIN public.assignments b ON b.task_id = y.id AND b.employee_id = a.employee_id
       JOIN public.employees e ON e.id = a.employee_id
       WHERE x.start_time IS NOT NULL AND y.start_time IS NOT NULL
         AND x.status <> 'cancelado' AND y.status <> 'cancelado'
         AND x.start_time < y.end_time AND x.end_time > y.start_time
         AND x.date >= CURRENT_DATE
       ORDER BY x.date ASC
       LIMIT 20`,
    );
    const recentAudit = await client.query(
      `SELECT actor, action, entity, entity_id, created_at FROM public.audit_log
       ORDER BY created_at DESC, id DESC LIMIT 8`,
    );
    return {
      employees,
      tasks,
      assignments,
      clients,
      services,
      requests,
      availability,
      time_off: timeOff,
      next_tasks: nextTasks.rows.map((r) => ({
        ...taskRow(r),
        location: r.location_public ? r.location : '',
        employees: assignRows
          .filter((a) => Number(a.task_id) === Number(r.id))
          .map((a) => ({ id: Number(a.id), name: a.name, color: a.color })),
      })),
      conflicts: conflicts.rows.map((r) => ({
        employee_id: Number(r.employee_id),
        employee_name: r.employee_name,
        task_a: Number(r.task_a),
        task_b: Number(r.task_b),
        date: isoDate(r.date),
      })),
      recent_audit: recentAudit.rows,
      server_time: new Date().toISOString(),
    };
  });
}

module.exports = {
  PALETTE,
  isoDate,
  hhmm,
  hhmmss,
  attachClients,
  replaceTaskClients,
  resolveClientLinks,
  SERVICE_LABELS,
  listEmployees,
  getEmployee,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  employeeTasks,
  listTasks,
  getTask,
  createTask,
  createTaskWithClient,
  updateTask,
  deleteTask,
  findConflicts,
  publicCalendar,
  getAdminByUsername,
  bootstrapAdmin,
  updateAdminPassword,
  registerLoginFailure,
  registerLoginSuccess,
  countRecentIpAttempts,
  createSession,
  resolveSession,
  revokeSession,
  purgeExpiredSessions,
  listAudit,
  logAction,
  overview,
};
