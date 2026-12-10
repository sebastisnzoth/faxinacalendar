'use strict';

/**
 * FAXINA CALENDAR — domínio de serviços de limpeza (adaptação 003).
 *
 * Módulos: Clientes, Agendamentos (serviços), Funcionários, Disponibilidade,
 * Pendências (solicitações) + motor de recorrência e de espaços livres.
 *
 * Regras do cliente respeitadas aqui:
 *  - nada de dados inventados: horário/funcionário/frequência não informados
 *    ficam NULL e são devolvidos como pendentes de confirmação;
 *  - recorrência só se expande quando recurrence_confirmed = true;
 *  - espaço vazio NÃO é "disponível" se a jornada do funcionário é desconhecida;
 *  - informação de cliente nunca sai para a leitura pública.
 */

const { withDb, withTransaction } = require('./db');
const { HttpError } = require('./http');
const repo = require('./repo');

const { isoDate, hhmm, logAction } = repo;

/* ------------------------------------------------------------------ datas */

function parseIso(text) {
  const [y, m, d] = String(text).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function fmtIso(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(text, n) {
  const dt = parseIso(text);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fmtIso(dt);
}

function addMonths(text, n) {
  const [y, m, d] = String(text).split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return fmtIso(first);
}

function eachDate(from, to, maxDays = 62) {
  const out = [];
  let cursor = from;
  let guard = 0;
  while (cursor <= to && guard < maxDays) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return out;
}

function weekdayOf(text) {
  return parseIso(text).getUTCDay(); // 0=domingo … 6=sábado
}

const WEEKDAY_LABELS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

/* ------------------------------------------------------------- intervalos */

function toMinutes(value) {
  if (!value) return null;
  const [h, m] = String(value).slice(0, 5).split(':').map(Number);
  return h * 60 + m;
}

function fromMinutes(total) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function normalize(intervals) {
  return intervals
    .filter((i) => i && i.start !== null && i.end !== null && i.end > i.start)
    .map((i) => ({ start: i.start, end: i.end, meta: i.meta || null }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Une intervalos sobrepostos/adjacentes. */
function mergeIntervals(intervals) {
  const sorted = normalize(intervals);
  const out = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else out.push({ start: item.start, end: item.end });
  }
  return out;
}

/** windows − busy = espaços livres. */
function subtractIntervals(windows, busy) {
  const mergedBusy = mergeIntervals(busy);
  const free = [];
  for (const win of mergeIntervals(windows)) {
    let cursor = win.start;
    for (const b of mergedBusy) {
      if (b.end <= cursor) continue;
      if (b.start >= win.end) break;
      if (b.start > cursor) free.push({ start: cursor, end: Math.min(b.start, win.end) });
      cursor = Math.max(cursor, b.end);
      if (cursor >= win.end) break;
    }
    if (cursor < win.end) free.push({ start: cursor, end: win.end });
  }
  return free.map((f) => ({ start_time: fromMinutes(f.start), end_time: fromMinutes(f.end), minutes: f.end - f.start }));
}

/** Detecta sobreposições reais entre serviços do mesmo funcionário. */
function overlappingPairs(intervals) {
  const sorted = normalize(intervals);
  const pairs = [];
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (sorted[j].start >= sorted[i].end) break;
      pairs.push([sorted[i].meta, sorted[j].meta]);
    }
  }
  return pairs;
}

/* --------------------------------------------------------------- clientes */

function clientRow(row) {
  return {
    id: Number(row.id),
    name: row.name,
    kind: row.kind,
    contact: row.contact,
    address: row.address,
    address_public: row.address_public,
    notes: row.notes,
    confirmation_pending: row.confirmation_pending,
    active: row.active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listClients({ search = '', kind = null, includeInactive = true, limit = 500 } = {}) {
  return withDb(async (client) => {
    const params = [];
    const where = [];
    if (!includeInactive) where.push('active');
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where.push(`lower(name) LIKE $${params.length}`);
    }
    if (kind) {
      params.push(kind);
      where.push(`kind = $${params.length}`);
    }
    params.push(limit);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await client.query(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM public.tasks t WHERE t.client_id = c.id AND t.status <> 'cancelado') AS services_count,
              (SELECT COUNT(*)::int FROM public.task_clients tc WHERE tc.client_id = c.id) AS linked_services
       FROM public.clients c ${clause}
       ORDER BY lower(name) ASC, id ASC
       LIMIT $${params.length}`,
      params,
    );
    return res.rows.map((row) => ({
      ...clientRow(row),
      services_count: row.services_count,
      linked_services: row.linked_services,
    }));
  });
}

async function getClient(id) {
  return withDb(async (client) => {
    const res = await client.query('SELECT * FROM public.clients WHERE id = $1', [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Cliente não encontrado.');
    const out = clientRow(res.rows[0]);
    const services = await client.query(
      `SELECT t.id, t.title, t.date, t.start_time, t.end_time, t.service_kind, t.status, t.protected_date, t.time_confirmed
       FROM public.task_clients tc JOIN public.tasks t ON t.id = tc.task_id
       WHERE tc.client_id = $1 AND t.status <> 'cancelado'
       ORDER BY t.date DESC, t.id DESC LIMIT 100`,
      [id],
    );
    out.services = services.rows.map((r) => ({
      id: Number(r.id),
      title: r.title,
      date: isoDate(r.date),
      start_time: hhmm(r.start_time),
      end_time: hhmm(r.end_time),
      service_kind: r.service_kind,
      status: r.status,
      protected_date: r.protected_date,
      time_confirmed: r.time_confirmed,
    }));
    return out;
  });
}

async function createClient(payload) {
  return withTransaction(async (client) => {
    const dup = await client.query('SELECT id FROM public.clients WHERE lower(name) = lower($1) AND active', [payload.name]);
    if (dup.rows[0]) {
      throw new HttpError(409, 'Já existe um cliente ativo com esse nome.', { existing_client_id: Number(dup.rows[0].id) });
    }
    const res = await client.query(
      `INSERT INTO public.clients (name, kind, contact, address, address_public, notes, confirmation_pending, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        payload.name,
        payload.kind ?? 'fixo',
        payload.contact ?? '',
        payload.address ?? '',
        payload.address_public ?? false,
        payload.notes ?? '',
        payload.confirmation_pending ?? '',
        payload.active ?? true,
      ],
    );
    const out = clientRow(res.rows[0]);
    await logAction(client, {
      actor: 'admin',
      action: 'client.create',
      entity: 'client',
      entity_id: String(out.id),
      detail: { name: out.name, kind: out.kind },
    });
    return out;
  });
}

async function updateClient(id, payload) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.clients WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Cliente não encontrado.');
    const row = current.rows[0];
    const next = {
      name: payload.name ?? row.name,
      kind: payload.kind ?? row.kind,
      contact: payload.contact ?? row.contact,
      address: payload.address ?? row.address,
      address_public: payload.address_public ?? row.address_public,
      notes: payload.notes ?? row.notes,
      confirmation_pending: payload.confirmation_pending ?? row.confirmation_pending,
      active: payload.active ?? row.active,
    };
    const res = await client.query(
      `UPDATE public.clients
       SET name = $2, kind = $3, contact = $4, address = $5, address_public = $6,
           notes = $7, confirmation_pending = $8, active = $9
       WHERE id = $1 RETURNING *`,
      [id, next.name, next.kind, next.contact, next.address, next.address_public, next.notes, next.confirmation_pending, next.active],
    );
    await logAction(client, {
      actor: 'admin',
      action: next.active === row.active ? 'client.update' : (next.active ? 'client.activate' : 'client.deactivate'),
      entity: 'client',
      entity_id: String(id),
      detail: { changed: Object.keys(payload) },
    });
    return clientRow(res.rows[0]);
  });
}

async function deleteClient(id) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT id, name FROM public.clients WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Cliente não encontrado.');
    const links = await client.query(
      `SELECT (SELECT COUNT(*)::int FROM public.task_clients WHERE client_id = $1) AS services,
              (SELECT COUNT(*)::int FROM public.service_requests WHERE client_id = $1) AS requests`,
      [id],
    );
    if (links.rows[0].services > 0 || links.rows[0].requests > 0) {
      throw new HttpError(
        409,
        'Este cliente tem histórico (serviços ou solicitações). Use a desativação (active=false) para preservá-lo.',
        { services: links.rows[0].services, requests: links.rows[0].requests, suggestion: 'PATCH { "active": false }' },
      );
    }
    await client.query('DELETE FROM public.clients WHERE id = $1', [id]);
    await logAction(client, { actor: 'admin', action: 'client.delete', entity: 'client', entity_id: String(id), detail: { name: current.rows[0].name } });
    return { id: Number(id), deleted: true };
  });
}

/* ------------------------------------------------- pendências/solicitações */

function requestRow(row) {
  return {
    id: Number(row.id),
    client_id: row.client_id === null ? null : Number(row.client_id),
    client_name: row.client_name ?? null,
    contact_name: row.contact_name,
    description: row.description,
    preferred_date: row.preferred_date === null ? null : isoDate(row.preferred_date),
    preferred_start: hhmm(row.preferred_start),
    preferred_end: hhmm(row.preferred_end),
    duration_minutes: row.duration_minutes,
    status: row.status,
    priority: row.priority,
    notes: row.notes,
    converted_task_id: row.converted_task_id === null ? null : Number(row.converted_task_id),
    converted_at: row.converted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const REQUEST_SELECT = `
  SELECT r.*, c.name AS client_name
  FROM public.service_requests r
  LEFT JOIN public.clients c ON c.id = r.client_id`;

async function listRequests({ status = null, includeScheduled = false, limit = 200 } = {}) {
  return withDb(async (client) => {
    const params = [];
    const where = [];
    if (status) {
      params.push(status);
      where.push(`r.status = $${params.length}`);
    } else if (!includeScheduled) {
      where.push(`r.status <> 'agendado'`);
    }
    params.push(limit);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await client.query(
      `${REQUEST_SELECT} ${clause} ORDER BY r.created_at DESC, r.id DESC LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(requestRow);
  });
}

async function getRequest(id) {
  return withDb(async (client) => {
    const res = await client.query(`${REQUEST_SELECT} WHERE r.id = $1`, [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Solicitação não encontrada.');
    return requestRow(res.rows[0]);
  });
}

async function createRequest(payload, { actor = 'admin', idempotencyKey = null, fingerprint = null } = {}) {
  return withTransaction(async (client) => {
    if (actor === 'bertha') {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('faxina.bertha.reservas'))");
      const prior = await client.query(
        "SELECT entity_id, detail FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND detail->>'idempotency_key' = $1 LIMIT 1",
        [idempotencyKey]);
      if (prior.rows.length) {
        if (prior.rows[0].detail.fingerprint !== fingerprint) throw new HttpError(409, 'Os dados da reserva foram alterados. Inicie uma nova reserva.');
        return { id: Number(prior.rows[0].entity_id), replayed: true };
      }
      const recent = await client.query("SELECT count(*)::int AS n FROM public.audit_log WHERE actor = 'bertha' AND action = 'request.create' AND created_at > now() - interval '1 minute'");
      if (recent.rows[0].n >= 10) throw new HttpError(429, 'Muitas reservas. Tente novamente em um minuto.');
    }
    if (payload.client_id) {
      const found = await client.query('SELECT id FROM public.clients WHERE id = $1', [payload.client_id]);
      if (!found.rows[0]) throw new HttpError(422, 'Cliente não encontrado.', { field: 'client_id' });
    }
    const res = await client.query(
      `INSERT INTO public.service_requests
         (client_id, contact_name, description, preferred_date, preferred_start, preferred_end,
          duration_minutes, status, priority, notes, origin, suggested_employee_ids)
       VALUES ($1, $2, $3, $4::date, $5::time, $6::time, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [
        payload.client_id ?? null,
        payload.contact_name ?? '',
        payload.description ?? '',
        payload.preferred_date ?? null,
        payload.preferred_start ?? null,
        payload.preferred_end ?? null,
        payload.duration_minutes ?? null,
        payload.status ?? 'novo',
        payload.priority ?? 'normal',
        payload.notes ?? '',
        payload.origin ?? 'admin',
        payload.suggested_employee_ids ?? null,
      ],
    );
    const out = await client.query(`${REQUEST_SELECT} WHERE r.id = $1`, [res.rows[0].id]);
    await logAction(client, {
      actor,
      action: 'request.create',
      entity: 'service_request',
      entity_id: String(res.rows[0].id),
      detail: { status: payload.status ?? 'novo', preferred_date: payload.preferred_date ?? null, ...(actor === 'bertha' ? { idempotency_key: idempotencyKey, fingerprint } : {}) },
    });
    return requestRow(out.rows[0]);
  });
}

async function updateRequest(id, payload) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.service_requests WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Solicitação não encontrada.');
    const row = current.rows[0];
    if (row.status === 'agendado' && payload.status && payload.status !== 'agendado') {
      throw new HttpError(409, 'Esta solicitação já foi convertida em serviço. Reabra cancelando o serviço gerado.', {
        converted_task_id: row.converted_task_id === null ? null : Number(row.converted_task_id),
      });
    }
    const next = {
      client_id: payload.client_id !== undefined ? payload.client_id : row.client_id,
      contact_name: payload.contact_name ?? row.contact_name,
      description: payload.description ?? row.description,
      preferred_date: payload.preferred_date !== undefined ? payload.preferred_date : (row.preferred_date ? isoDate(row.preferred_date) : null),
      preferred_start: payload.preferred_start !== undefined ? payload.preferred_start : (row.preferred_start ? String(row.preferred_start).slice(0, 8) : null),
      preferred_end: payload.preferred_end !== undefined ? payload.preferred_end : (row.preferred_end ? String(row.preferred_end).slice(0, 8) : null),
      duration_minutes: payload.duration_minutes !== undefined ? payload.duration_minutes : row.duration_minutes,
      status: payload.status ?? row.status,
      priority: payload.priority ?? row.priority,
      notes: payload.notes ?? row.notes,
    };
    if (next.status === 'agendado' && !row.converted_task_id) {
      throw new HttpError(422, 'Use a conversão (POST /api/admin/requests/:id/convert) para marcar como agendada.', { field: 'status' });
    }
    await client.query(
      `UPDATE public.service_requests
       SET client_id = $2, contact_name = $3, description = $4, preferred_date = $5::date,
           preferred_start = $6::time, preferred_end = $7::time, duration_minutes = $8,
           status = $9, priority = $10, notes = $11
       WHERE id = $1`,
      [id, next.client_id, next.contact_name, next.description, next.preferred_date, next.preferred_start,
        next.preferred_end, next.duration_minutes, next.status, next.priority, next.notes],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'request.update',
      entity: 'service_request',
      entity_id: String(id),
      detail: { changed: Object.keys(payload) },
    });
    return getRequest(id);
  });
}

/**
 * Converte uma pendência em serviço agendado (requisito 12).
 * Só exige o que o cliente informou: data e responsável são obrigatórios na
 * conversão; o horário pode seguir pendente (time_confirmed=false).
 */
async function convertRequest(id, payload = {}) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.service_requests WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Solicitação não encontrada.');
    const row = current.rows[0];
    if (row.status === 'agendado' && row.converted_task_id) {
      throw new HttpError(409, 'Esta solicitação já foi convertida em serviço.', { task_id: Number(row.converted_task_id) });
    }

    const date = payload.date ?? (row.preferred_date ? isoDate(row.preferred_date) : null);
    if (!date) throw new HttpError(422, 'Informe a data do serviço (a solicitação não tem data preferida).', { field: 'date' });

    let start = payload.start_time !== undefined ? payload.start_time : (row.preferred_start ? String(row.preferred_start).slice(0, 8) : null);
    let end = payload.end_time !== undefined ? payload.end_time : (row.preferred_end ? String(row.preferred_end).slice(0, 8) : null);
    if (!start && !end && row.duration_minutes && payload.preferred_start) {
      start = payload.preferred_start;
      end = fromMinutes(toMinutes(start) + row.duration_minutes);
    }
    const timeConfirmed = Boolean(start && end);

    const employeeIds = payload.employee_ids ?? [];
    if (timeConfirmed && employeeIds.length === 0) {
      throw new HttpError(422, 'Com horário confirmado é preciso informar ao menos um funcionário responsável.', { field: 'employee_ids' });
    }

    const taskPayload = {
      title: payload.title ?? (row.description ? row.description.slice(0, 200) : (row.contact_name || 'Serviço solicitado')),
      description: row.description ?? '',
      notes: payload.notes ?? (row.notes ? `Convertida da solicitação #${row.id}. ${row.notes}` : `Convertida da solicitação #${row.id}.`),
      date,
      start_time: start,
      end_time: end,
      time_confirmed: timeConfirmed,
      location: payload.location ?? '',
      location_public: payload.location_public ?? false,
      service_kind: payload.service_kind ?? 'extra',
      status: payload.status ?? (timeConfirmed ? 'confirmado' : 'pendente'),
      client_id: payload.client_id !== undefined ? payload.client_id : row.client_id,
      client_ids: payload.client_ids ?? (row.client_id ? [Number(row.client_id)] : []),
      protected_date: payload.protected_date ?? false,
      recurrence: payload.recurrence ?? null,
      recurrence_confirmed: payload.recurrence_confirmed ?? false,
      employee_ids: employeeIds,
    };

    // Mesma transação: se algo falhar, nem o serviço nem a conversão ficam gravados.
    const task = await repo.createTaskWithClient(client, taskPayload, { ignoreConflicts: Boolean(payload.ignore_conflicts) });

    await client.query(
      `UPDATE public.service_requests SET status = 'agendado', converted_task_id = $2, converted_at = now() WHERE id = $1`,
      [id, task.id],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'request.convert',
      entity: 'service_request',
      entity_id: String(id),
      detail: { task_id: task.id, date, time_confirmed: timeConfirmed, employee_ids: employeeIds },
    });
    // Leer FUERA de la transacción (getRequest usa otra conexión) devolvía la
    // fila sin confirmar: status seguía en 'novo' aunque la conversión ya estaba
    // grabada. Se lee con el mismo client de la transacción.
    const converted = await client.query(`${REQUEST_SELECT} WHERE r.id = $1`, [id]);
    return { request: requestRow(converted.rows[0]), task };
  });
}

async function deleteRequest(id) {
  return withTransaction(async (client) => {
    const res = await client.query('DELETE FROM public.service_requests WHERE id = $1 RETURNING id, status', [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Solicitação não encontrada.');
    await logAction(client, { actor: 'admin', action: 'request.delete', entity: 'service_request', entity_id: String(id), detail: { status: res.rows[0].status } });
    return { id: Number(id), deleted: true };
  });
}

/* --------------------------------------------------------- disponibilidade */

function availabilityRow(row) {
  return {
    id: Number(row.id),
    employee_id: Number(row.employee_id),
    employee_name: row.employee_name ?? null,
    weekday: Number(row.weekday),
    weekday_label: WEEKDAY_LABELS[Number(row.weekday)],
    start_time: hhmm(row.start_time),
    end_time: hhmm(row.end_time),
    valid_from: row.valid_from ? isoDate(row.valid_from) : null,
    valid_until: row.valid_until ? isoDate(row.valid_until) : null,
    notes: row.notes,
    active: row.active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function listAvailability({ employeeId = null, includeInactive = false } = {}) {
  return withDb(async (client) => {
    const params = [];
    const where = [];
    if (employeeId) {
      params.push(employeeId);
      where.push(`av.employee_id = $${params.length}`);
    }
    if (!includeInactive) where.push('av.active');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await client.query(
      `SELECT av.*, e.name AS employee_name
       FROM public.employee_availability av JOIN public.employees e ON e.id = av.employee_id
       ${clause} ORDER BY e.name ASC, av.weekday ASC, av.start_time ASC`,
      params,
    );
    return res.rows.map(availabilityRow);
  });
}

async function createAvailability(payload) {
  return withTransaction(async (client) => {
    const emp = await client.query('SELECT id, name FROM public.employees WHERE id = $1', [payload.employee_id]);
    if (!emp.rows[0]) throw new HttpError(422, 'Funcionário não encontrado.', { field: 'employee_id' });
    const res = await client.query(
      `INSERT INTO public.employee_availability
         (employee_id, weekday, start_time, end_time, valid_from, valid_until, notes, active)
       VALUES ($1, $2, $3::time, $4::time, $5::date, $6::date, $7, $8)
       ON CONFLICT (employee_id, weekday, start_time, end_time) DO UPDATE SET active = EXCLUDED.active, notes = EXCLUDED.notes
       RETURNING *`,
      [payload.employee_id, payload.weekday, payload.start_time, payload.end_time, payload.valid_from ?? null,
        payload.valid_until ?? null, payload.notes ?? '', payload.active ?? true],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'availability.create',
      entity: 'employee_availability',
      entity_id: String(res.rows[0].id),
      detail: { employee_id: payload.employee_id, weekday: payload.weekday, start_time: payload.start_time, end_time: payload.end_time },
    });
    return availabilityRow({ ...res.rows[0], employee_name: emp.rows[0].name });
  });
}

async function updateAvailability(id, payload) {
  return withTransaction(async (client) => {
    const current = await client.query('SELECT * FROM public.employee_availability WHERE id = $1', [id]);
    if (!current.rows[0]) throw new HttpError(404, 'Janela de disponibilidade não encontrada.');
    const row = current.rows[0];
    const next = {
      weekday: payload.weekday ?? Number(row.weekday),
      start_time: payload.start_time ?? String(row.start_time).slice(0, 8),
      end_time: payload.end_time ?? String(row.end_time).slice(0, 8),
      valid_from: payload.valid_from !== undefined ? payload.valid_from : (row.valid_from ? isoDate(row.valid_from) : null),
      valid_until: payload.valid_until !== undefined ? payload.valid_until : (row.valid_until ? isoDate(row.valid_until) : null),
      notes: payload.notes ?? row.notes,
      active: payload.active ?? row.active,
    };
    const res = await client.query(
      `UPDATE public.employee_availability
       SET weekday = $2, start_time = $3::time, end_time = $4::time, valid_from = $5::date,
           valid_until = $6::date, notes = $7, active = $8
       WHERE id = $1 RETURNING *`,
      [id, next.weekday, next.start_time, next.end_time, next.valid_from, next.valid_until, next.notes, next.active],
    );
    await logAction(client, { actor: 'admin', action: 'availability.update', entity: 'employee_availability', entity_id: String(id), detail: { changed: Object.keys(payload) } });
    return availabilityRow(res.rows[0]);
  });
}

async function deleteAvailability(id) {
  return withTransaction(async (client) => {
    const res = await client.query('DELETE FROM public.employee_availability WHERE id = $1 RETURNING id', [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Janela de disponibilidade não encontrada.');
    await logAction(client, { actor: 'admin', action: 'availability.delete', entity: 'employee_availability', entity_id: String(id), detail: {} });
    return { id: Number(id), deleted: true };
  });
}

function timeOffRow(row) {
  return {
    id: Number(row.id),
    employee_id: Number(row.employee_id),
    employee_name: row.employee_name ?? null,
    date: isoDate(row.date),
    all_day: row.all_day,
    start_time: hhmm(row.start_time),
    end_time: hhmm(row.end_time),
    reason: row.reason,
    created_at: row.created_at,
  };
}

async function listTimeOff({ from = null, to = null, employeeId = null, includeReason = true } = {}) {
  return withDb(async (client) => {
    const params = [];
    const where = [];
    if (from) { params.push(from); where.push(`t.date >= $${params.length}::date`); }
    if (to) { params.push(to); where.push(`t.date <= $${params.length}::date`); }
    if (employeeId) { params.push(employeeId); where.push(`t.employee_id = $${params.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const res = await client.query(
      `SELECT t.*, e.name AS employee_name FROM public.employee_time_off t
       JOIN public.employees e ON e.id = t.employee_id ${clause}
       ORDER BY t.date ASC, e.name ASC LIMIT 1000`,
      params,
    );
    return res.rows.map((row) => {
      const out = timeOffRow(row);
      if (!includeReason) delete out.reason; // leitura pública: só o fato, nunca o motivo
      return out;
    });
  });
}

async function createTimeOff(payload) {
  return withTransaction(async (client) => {
    const emp = await client.query('SELECT id, name FROM public.employees WHERE id = $1', [payload.employee_id]);
    if (!emp.rows[0]) throw new HttpError(422, 'Funcionário não encontrado.', { field: 'employee_id' });
    const allDay = payload.all_day ?? true;
    const res = await client.query(
      `INSERT INTO public.employee_time_off (employee_id, date, all_day, start_time, end_time, reason)
       VALUES ($1, $2::date, $3, $4::time, $5::time, $6) RETURNING *`,
      [payload.employee_id, payload.date, allDay, allDay ? null : payload.start_time, allDay ? null : payload.end_time, payload.reason ?? ''],
    );
    await logAction(client, {
      actor: 'admin',
      action: 'time_off.create',
      entity: 'employee_time_off',
      entity_id: String(res.rows[0].id),
      detail: { employee_id: payload.employee_id, date: payload.date, all_day: allDay },
    });
    return timeOffRow({ ...res.rows[0], employee_name: emp.rows[0].name });
  });
}

async function deleteTimeOff(id) {
  return withTransaction(async (client) => {
    const res = await client.query('DELETE FROM public.employee_time_off WHERE id = $1 RETURNING id', [id]);
    if (!res.rows[0]) throw new HttpError(404, 'Registro de indisponibilidade não encontrado.');
    await logAction(client, { actor: 'admin', action: 'time_off.delete', entity: 'employee_time_off', entity_id: String(id), detail: {} });
    return { id: Number(id), deleted: true };
  });
}

/* ------------------------------------------- visão semanal de disponibilidade */

const AVAILABILITY_STATUS = {
  unknown: 'desconhecida',
  free: 'livre',
  partial: 'parcial',
  busy: 'ocupado',
  off: 'indisponivel',
};

/**
 * Grade de disponibilidade por funcionário/dia.
 * `publicMode` remove motivos de folga e nomes/títulos de clientes.
 */
async function availabilityGrid({ from, to, employeeId = null, publicMode = false, maxDays = 62 }) {
  const days = eachDate(from, to, maxDays);
  if (days.length === 0) throw new HttpError(422, 'Período inválido.', { field: 'from' });

  return withDb(async (client) => {
    const empParams = [];
    const empClause = employeeId ? `WHERE id = $1 AND active` : 'WHERE active';
    if (employeeId) empParams.push(employeeId);
    const employees = (await client.query(`SELECT id, name, color FROM public.employees ${empClause} ORDER BY lower(name) ASC`, empParams)).rows;

    const windows = (
      await client.query(
        `SELECT employee_id, weekday, start_time, end_time, valid_from, valid_until
         FROM public.employee_availability WHERE active`,
      )
    ).rows;

    const offs = (
      await client.query(
        `SELECT employee_id, date, all_day, start_time, end_time, reason
         FROM public.employee_time_off WHERE date >= $1::date AND date <= $2::date`,
        [from, to],
      )
    ).rows;

    const tasks = (
      await client.query(
        `SELECT t.id, t.title, t.date, t.start_time, t.end_time, t.service_kind, t.status,
                t.protected_date, t.time_confirmed, t.title_public, a.employee_id
         FROM public.assignments a JOIN public.tasks t ON t.id = a.task_id
         WHERE t.date >= $1::date AND t.date <= $2::date AND t.status <> 'cancelado'
         ORDER BY t.start_time ASC NULLS LAST, t.id ASC`,
        [from, to],
      )
    ).rows;

    const summary = { desconhecida: 0, livre: 0, parcial: 0, ocupado: 0, indisponivel: 0 };
    const out = employees.map((employee) => {
      const empWindows = windows.filter((w) => Number(w.employee_id) === Number(employee.id));
      const dayCells = days.map((day) => {
        const wd = weekdayOf(day);
        const windowsToday = empWindows
          .filter((w) => Number(w.weekday) === wd
            && (!w.valid_from || isoDate(w.valid_from) <= day)
            && (!w.valid_until || isoDate(w.valid_until) >= day))
          .map((w) => ({ start: toMinutes(hhmm(w.start_time)), end: toMinutes(hhmm(w.end_time)) }));

        const offsToday = offs.filter((o) => Number(o.employee_id) === Number(employee.id) && isoDate(o.date) === day);
        const allDayOff = offsToday.some((o) => o.all_day);
        const offIntervals = offsToday.filter((o) => !o.all_day)
          .map((o) => ({ start: toMinutes(hhmm(o.start_time)), end: toMinutes(hhmm(o.end_time)) }));

        const tasksToday = tasks.filter((t) => Number(t.employee_id) === Number(employee.id) && isoDate(t.date) === day);
        const timed = tasksToday.filter((t) => t.start_time && t.end_time);
        const busy = timed.map((t) => ({
          start: toMinutes(hhmm(t.start_time)),
          end: toMinutes(hhmm(t.end_time)),
          meta: { id: Number(t.id), service_kind: t.service_kind, protected_date: t.protected_date },
        }));

        const hoursKnown = windowsToday.length > 0;
        const free = hoursKnown && !allDayOff ? subtractIntervals(windowsToday, [...busy, ...offIntervals]) : [];
        const busyMinutes = mergeIntervals(busy).reduce((acc, i) => acc + (i.end - i.start), 0);
        const windowMinutes = mergeIntervals(windowsToday).reduce((acc, i) => acc + (i.end - i.start), 0);
        const outOfHours = hoursKnown
          ? busy.filter((b) => !mergeIntervals(windowsToday).some((w) => b.start >= w.start && b.end <= w.end)).length
          : 0;
        const conflictPairs = overlappingPairs(busy);

        let status;
        if (allDayOff) status = AVAILABILITY_STATUS.off;
        else if (!hoursKnown) status = AVAILABILITY_STATUS.unknown;
        else if (conflictPairs.length > 0) status = 'conflito';
        else if (busyMinutes === 0) status = AVAILABILITY_STATUS.free;
        else if (free.length === 0) status = AVAILABILITY_STATUS.busy;
        else status = AVAILABILITY_STATUS.partial;
        summary[status] = (summary[status] || 0) + 1;

        return {
          date: day,
          weekday: wd,
          weekday_label: WEEKDAY_LABELS[wd],
          status,
          hours_known: hoursKnown,
          windows: mergeIntervals(windowsToday).map((w) => ({ start_time: fromMinutes(w.start), end_time: fromMinutes(w.end) })),
          free,
          free_minutes: free.reduce((acc, f) => acc + f.minutes, 0),
          busy_minutes: busyMinutes,
          window_minutes: windowMinutes,
          out_of_hours: outOfHours,
          conflict: conflictPairs.length > 0,
          time_off: offsToday.map((o) => (publicMode ? { all_day: o.all_day } : { all_day: o.all_day, reason: o.reason })),
          services: tasksToday.map((t) => ({
            id: Number(t.id),
            title: publicMode
              ? (t.title_public ? t.title : (repo.SERVICE_LABELS[t.service_kind] || 'Serviço'))
              : t.title,
            start_time: hhmm(t.start_time),
            end_time: hhmm(t.end_time),
            time_confirmed: t.time_confirmed,
            service_kind: t.service_kind,
            status: t.status,
            protected_date: t.protected_date,
          })),
        };
      });
      return { employee: { id: Number(employee.id), name: employee.name, color: employee.color }, hours_known: empWindows.length > 0, days: dayCells };
    });

    return {
      from,
      to,
      mode: publicMode ? 'publico' : 'admin',
      days: days.length,
      legend: {
        verde: 'disponibilidade confirmada',
        azul: 'serviço fixo',
        laranja: 'serviço extra',
        amarelo: 'pendência / horário a confirmar',
        vermelho: 'conflito de horário',
        cadeado: 'data protegida',
        cinza: 'jornada não informada (não é espaço livre)',
      },
      employees: out,
      summary,
    };
  });
}

/* ------------------------------------------------------------ recorrência */

const RECURRENCE_STEP = { daily: 1, weekly: 7, biweekly: 14 };

function nextOccurrence(anchor, recurrence, n) {
  if (RECURRENCE_STEP[recurrence]) return addDays(anchor, RECURRENCE_STEP[recurrence] * n);
  if (recurrence === 'monthly') return addMonths(anchor, n);
  if (recurrence === 'annual') return addMonths(anchor, n * 12);
  return null;
}

/**
 * Expande séries recorrentes dentro do período. Só expande quando o proprietário
 * confirmou a frequência (recurrence_confirmed = true): nada é assumido.
 */
function expandSeries(items, { from, to, limit = 400 } = {}) {
  const out = [];
  for (const item of items) {
    out.push({ ...item, occurrence: false, occurrence_key: `${item.id}@${item.date}` });
    if (!item.recurrence_confirmed || !item.recurrence) continue;
    const endLimit = item.recurrence_end_date && item.recurrence_end_date < to ? item.recurrence_end_date : to;
    if (item.date > endLimit) continue;
    for (let n = 1; n <= limit; n += 1) {
      const day = nextOccurrence(item.date, item.recurrence, n);
      if (!day || day > endLimit) break;
      if (from && day < from) continue;
      out.push({
        ...item,
        date: day,
        occurrence: true,
        occurrence_index: n,
        anchor_id: item.id,
        anchor_date: item.date,
        occurrence_key: `${item.id}@${day}`,
      });
    }
  }
  return out.sort((a, b) => (a.date === b.date ? String(a.start_time || '').localeCompare(String(b.start_time || '')) : a.date.localeCompare(b.date)));
}

/** Rótulos prontos para a interface (pt-BR). */
const KIND_LABELS = { fixo: 'Serviço fixo', extra: 'Serviço extra' };
const STATUS_LABELS = { confirmado: 'Confirmado', pendente: 'Pendente', cancelado: 'Cancelado' };
const RECURRENCE_LABELS = { daily: 'Diária', weekly: 'Semanal', biweekly: 'Quinzenal', monthly: 'Mensal', annual: 'Anual' };

/** O que falta confirmar em um serviço (nunca inventar dado). */
function pendingConfirmations(task) {
  const pending = [];
  if (!task.time_confirmed || !task.start_time || !task.end_time) pending.push('horário');
  if (task.recurrence && !task.recurrence_confirmed) pending.push('frequência da recorrência');
  if (!task.recurrence && task.protected_date) pending.push('frequência (compromisso fixo informado como anual, a confirmar)');
  if (!task.employees || task.employees.length === 0) pending.push('funcionários responsáveis');
  if (!task.location) pending.push('endereço');
  return pending;
}

module.exports = {
  parseIso,
  fmtIso,
  addDays,
  addMonths,
  eachDate,
  weekdayOf,
  WEEKDAY_LABELS,
  toMinutes,
  fromMinutes,
  mergeIntervals,
  subtractIntervals,
  overlappingPairs,
  clientRow,
  listClients,
  getClient,
  createClient,
  updateClient,
  deleteClient,
  requestRow,
  listRequests,
  getRequest,
  createRequest,
  updateRequest,
  convertRequest,
  deleteRequest,
  availabilityRow,
  listAvailability,
  createAvailability,
  updateAvailability,
  deleteAvailability,
  timeOffRow,
  listTimeOff,
  createTimeOff,
  deleteTimeOff,
  availabilityGrid,
  AVAILABILITY_STATUS,
  expandSeries,
  nextOccurrence,
  KIND_LABELS,
  STATUS_LABELS,
  RECURRENCE_LABELS,
  pendingConfirmations,
};
