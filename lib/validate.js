'use strict';

const { HttpError } = require('./http');

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

/* Domínios fechados (mesmos valores dos CHECK da migração 003). */
const SERVICE_KINDS = ['fixo', 'extra'];
const TASK_STATUSES = ['confirmado', 'pendente', 'cancelado'];
const RECURRENCES = ['daily', 'weekly', 'biweekly', 'monthly', 'annual'];
const REQUEST_STATUSES = ['novo', 'em_analise', 'agendado', 'recusado', 'arquivado'];
const REQUEST_PRIORITIES = ['baixa', 'normal', 'alta', 'urgente'];
const CLIENT_KINDS = ['fixo', 'extra'];
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

const RECURRENCE_LABELS = {
  daily: 'diária',
  weekly: 'semanal',
  biweekly: 'quinzenal',
  monthly: 'mensal',
  annual: 'anual',
};

function fail(message, details) {
  throw new HttpError(422, message, details);
}

function str(value, field, { min = 0, max = 4096, required = false, allowEmpty = true } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(`O campo "${field}" é obrigatório.`, { field });
    return '';
  }
  if (typeof value !== 'string') fail(`O campo "${field}" deve ser texto.`, { field });
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (required && trimmed.length === 0) fail(`O campo "${field}" é obrigatório.`, { field });
  if (!allowEmpty && trimmed.length === 0) fail(`O campo "${field}" não pode ficar vazio.`, { field });
  if (trimmed.length < min) fail(`O campo "${field}" deve ter pelo menos ${min} caracteres.`, { field });
  if (trimmed.length > max) fail(`O campo "${field}" deve ter no máximo ${max} caracteres.`, { field });
  return trimmed;
}

function bool(value, field, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  fail(`O campo "${field}" deve ser verdadeiro ou falso.`, { field });
  return fallback;
}

function oneOf(value, field, allowed, { required = false, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) fail(`O campo "${field}" é obrigatório.`, { field });
    return fallback;
  }
  const text = String(value).trim().toLowerCase();
  if (!allowed.includes(text)) {
    fail(`O valor "${text}" não é válido para "${field}"; opções: ${allowed.join(', ')}.`, { field, allowed });
  }
  return text;
}

function intId(value, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(`O identificador "${field}" é inválido.`, { field });
  return n;
}

function optionalInt(value, field, { min = 1, max = 100000 } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(`O campo "${field}" deve ser um inteiro entre ${min} e ${max}.`, { field });
  return n;
}

function date(value, field = 'date') {
  const text = str(value, field, { required: true, max: 10 });
  const m = DATE_RE.exec(text);
  if (!m) fail(`A data "${text}" é inválida; use AAAA-MM-DD.`, { field });
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    fail(`A data "${text}" não existe no calendário.`, { field });
  }
  if (y < 2000 || y > 2100) fail(`A data "${text}" está fora do intervalo suportado (2000-2100).`, { field });
  return text;
}

function optionalDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  return date(value, field);
}

function time(value, field) {
  const text = str(value, field, { required: true, max: 8 });
  const m = TIME_RE.exec(text);
  if (!m) fail(`O horário "${text}" é inválido; use HH:MM.`, { field });
  const [, h, mi, s] = m;
  if (Number(h) > 23 || Number(mi) > 59 || (s !== undefined && Number(s) > 59)) {
    fail(`O horário "${text}" é inválido.`, { field });
  }
  return `${h}:${mi}:00`;
}

function color(value, field = 'color', fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim();
  if (!HEX_COLOR.test(text)) fail(`A cor "${text}" é inválida; use o formato #RRGGBB.`, { field });
  return text.toLowerCase();
}

function isEmpty(value) {
  return value === undefined || value === null || value === '';
}

function idList(value, field, { required = true, max = 25 } = {}) {
  if (isEmpty(value)) {
    if (required) fail(`Informe ao menos um registro em "${field}".`, { field });
    return [];
  }
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    if (required) fail(`Informe ao menos um registro em "${field}".`, { field });
    return [];
  }
  if (list.length > max) fail(`"${field}" aceita no máximo ${max} itens.`, { field });
  const ids = [];
  for (const item of list) {
    const id = intId(item, field);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function employeeIds(value, { required = true, max = 25 } = {}) {
  if (isEmpty(value)) {
    if (required) fail('Informe ao menos um funcionário responsável.', { field: 'employee_ids' });
    return [];
  }
  return idList(value, 'employee_ids', { required, max });
}

function clientIds(value, { required = false, max = 10 } = {}) {
  if (isEmpty(value)) return [];
  return idList(value, 'client_ids', { required, max });
}

function employeePayload(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) out.name = str(body.name, 'name', { required: true, min: 1, max: 100 });
  if (body.color !== undefined || !partial) out.color = color(body.color, 'color', partial ? undefined : '#10b981');
  if (out.color === undefined) delete out.color;
  if (body.notes !== undefined || !partial) out.notes = str(body.notes ?? '', 'notes', { max: 500 });
  if (body.active !== undefined) out.active = bool(body.active, 'active', true);
  if (!partial && !out.name) fail('O campo "name" é obrigatório.', { field: 'name' });
  return out;
}

/**
 * Serviço/agendamento. Regras do cliente:
 *  - horário é opcional: sem início+fim o serviço fica com time_confirmed=false
 *    ("horário a confirmar") e não entra em detecção de conflito;
 *  - início e fim vêm sempre juntos (meio horário seria dado inventado);
 *  - sem horário confirmado, os responsáveis também podem ficar em branco;
 *  - recorrência só é assumida quando recurrence_confirmed=true.
 */
function taskPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has('title')) out.title = str(body.title, 'title', { required: true, min: 1, max: 200 });
  if (!partial || has('date')) out.date = date(body.date, 'date');

  /* ------------------------------------------------------------ horários */
  const mentionsTimes = has('start_time') || has('end_time');
  if (!partial || mentionsTimes) {
    if (!partial || (has('start_time') && has('end_time'))) {
      if (isEmpty(body.start_time) !== isEmpty(body.end_time)) {
        fail('Informe o horário inicial e o final juntos, ou deixe os dois em branco para marcar "horário a confirmar".', { field: 'start_time' });
      }
      if (isEmpty(body.start_time)) {
        out.start_time = null;
        out.end_time = null;
        out.time_confirmed = false;
      } else {
        out.start_time = time(body.start_time, 'start_time');
        out.end_time = time(body.end_time, 'end_time');
        out.time_confirmed = has('time_confirmed') ? bool(body.time_confirmed, 'time_confirmed', true) : true;
      }
    } else if (mentionsTimes) {
      fail('Informe o horário inicial e o final juntos, ou deixe os dois em branco para marcar "horário a confirmar".', { field: 'start_time' });
    }
  }
  if (has('time_confirmed')) {
    out.time_confirmed = bool(body.time_confirmed, 'time_confirmed', true);
  }
  if (out.start_time && out.end_time && out.end_time <= out.start_time) {
    fail('O horário final deve ser maior que o horário inicial.', { field: 'end_time' });
  }
  if (out.time_confirmed === true && (!out.start_time || !out.end_time) && !partial) {
    fail('Não é possível confirmar o horário sem informar início e fim.', { field: 'time_confirmed' });
  }

  /* ------------------------------------------------------------- conteúdo */
  if (!partial || has('description')) out.description = str(body.description ?? '', 'description', { max: 2000 });
  if (!partial || has('location')) out.location = str(body.location ?? '', 'location', { max: 200 });
  if (!partial || has('notes')) out.notes = str(body.notes ?? '', 'notes', { max: 2000 });
  if (has('location_public')) out.location_public = bool(body.location_public, 'location_public', false);
  if (has('title_public')) out.title_public = bool(body.title_public, 'title_public', true);

  /* ------------------------------------------------- tipo / status / cliente */
  if (!partial || has('service_kind')) {
    out.service_kind = oneOf(body.service_kind ?? 'extra', 'service_kind', SERVICE_KINDS, { fallback: 'extra' });
  }
  if (has('status')) out.status = oneOf(body.status, 'status', TASK_STATUSES, { required: true });
  if (has('client_id')) {
    out.client_id = isEmpty(body.client_id) ? null : intId(body.client_id, 'client_id');
  }
  if (has('client_ids')) out.client_ids = clientIds(body.client_ids);

  /* ----------------------------------------------------------- recorrência */
  if (has('recurrence') || has('recurrence_confirmed') || !partial) {
    // En una actualización parcial, omitir "recurrence" significa "no la toques":
    // antes se interpretaba como null y borraba la frecuencia ya registrada.
    if (has('recurrence') || !partial) {
      const raw = body.recurrence;
      out.recurrence = isEmpty(raw) ? null : oneOf(raw, 'recurrence', RECURRENCES, { required: true });
    }
    if (has('recurrence_confirmed') || !partial) {
      out.recurrence_confirmed = bool(body.recurrence_confirmed, 'recurrence_confirmed', false);
    }
    // La combinación confirmada-sin-frecuencia se valida sobre el valor final
    // (repo.updateTask / createTask), que ya conoce la frecuencia guardada.
    if (!partial && out.recurrence_confirmed && !out.recurrence) {
      fail('Para confirmar a recorrência é preciso informar a frequência (daily, weekly, biweekly, monthly, annual).', { field: 'recurrence' });
    }
  }
  if (has('recurrence_note')) out.recurrence_note = str(body.recurrence_note ?? '', 'recurrence_note', { max: 500 });
  if (has('recurrence_end_date')) out.recurrence_end_date = optionalDate(body.recurrence_end_date, 'recurrence_end_date');

  /* -------------------------------------------------------- data protegida */
  if (has('protected_date')) out.protected_date = bool(body.protected_date, 'protected_date', false);
  if (has('protected_reason')) out.protected_reason = str(body.protected_reason ?? '', 'protected_reason', { max: 300 });

  /* --------------------------------------------------------- responsáveis */
  // Em atualização parcial, só mexe nos responsáveis se o corpo os mencionar:
  // enviar [] por padrão apagaria as atribuições existentes.
  if (!partial || has('employee_ids')) {
    const needsEmployees = out.time_confirmed !== false;
    out.employee_ids = employeeIds(body.employee_ids, { required: !partial && needsEmployees });
  }

  return out;
}

function clientPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('name')) out.name = str(body.name, 'name', { required: true, min: 1, max: 200 });
  if (!partial || has('kind')) out.kind = oneOf(body.kind ?? 'fixo', 'kind', CLIENT_KINDS, { fallback: 'fixo' });
  if (!partial || has('contact')) out.contact = str(body.contact ?? '', 'contact', { max: 200 });
  if (!partial || has('address')) out.address = str(body.address ?? '', 'address', { max: 200 });
  if (!partial || has('notes')) out.notes = str(body.notes ?? '', 'notes', { max: 2000 });
  if (!partial || has('confirmation_pending')) out.confirmation_pending = str(body.confirmation_pending ?? '', 'confirmation_pending', { max: 500 });
  if (has('address_public')) out.address_public = bool(body.address_public, 'address_public', false);
  if (has('active')) out.active = bool(body.active, 'active', true);
  return out;
}

function requestPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('description')) out.description = str(body.description ?? '', 'description', { max: 2000 });
  if (!partial || has('contact_name')) out.contact_name = str(body.contact_name ?? '', 'contact_name', { max: 200 });
  if (!partial || has('notes')) out.notes = str(body.notes ?? '', 'notes', { max: 2000 });
  if (!partial || has('priority')) out.priority = oneOf(body.priority ?? 'normal', 'priority', REQUEST_PRIORITIES, { fallback: 'normal' });
  if (has('status')) out.status = oneOf(body.status, 'status', REQUEST_STATUSES, { required: true });
  if (has('client_id')) out.client_id = isEmpty(body.client_id) ? null : intId(body.client_id, 'client_id');
  if (has('preferred_date')) out.preferred_date = optionalDate(body.preferred_date, 'preferred_date');
  if (has('preferred_start') || has('preferred_end') || !partial) {
    if (isEmpty(body.preferred_start) !== isEmpty(body.preferred_end)) {
      fail('Informe o horário preferido inicial e final juntos.', { field: 'preferred_start' });
    }
    if (isEmpty(body.preferred_start)) {
      out.preferred_start = null;
      out.preferred_end = null;
    } else {
      out.preferred_start = time(body.preferred_start, 'preferred_start');
      out.preferred_end = time(body.preferred_end, 'preferred_end');
      if (out.preferred_end <= out.preferred_start) fail('O horário final deve ser maior que o inicial.', { field: 'preferred_end' });
    }
  }
  if (has('duration_minutes')) out.duration_minutes = optionalInt(body.duration_minutes, 'duration_minutes', { min: 15, max: 1440 });
  if (!partial && !out.description && !out.contact_name) {
    fail('Informe ao menos uma descrição ou o nome de contato da solicitação.', { field: 'description' });
  }
  return out;
}

function availabilityPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('employee_id')) out.employee_id = intId(body.employee_id ?? 0, 'employee_id');
  if (!partial || has('weekday')) {
    const wd = Number(body.weekday);
    if (!Number.isInteger(wd) || !WEEKDAYS.includes(wd)) fail('O campo "weekday" deve ser 0 (domingo) a 6 (sábado).', { field: 'weekday' });
    out.weekday = wd;
  }
  if (!partial || has('start_time')) out.start_time = time(body.start_time, 'start_time');
  if (!partial || has('end_time')) out.end_time = time(body.end_time, 'end_time');
  if (out.start_time && out.end_time && out.end_time <= out.start_time) {
    fail('O horário final deve ser maior que o horário inicial.', { field: 'end_time' });
  }
  if (has('valid_from')) out.valid_from = optionalDate(body.valid_from, 'valid_from');
  if (has('valid_until')) out.valid_until = optionalDate(body.valid_until, 'valid_until');
  if (out.valid_from && out.valid_until && out.valid_until < out.valid_from) {
    fail('"valid_until" não pode ser anterior a "valid_from".', { field: 'valid_until' });
  }
  if (!partial || has('notes')) out.notes = str(body.notes ?? '', 'notes', { max: 300 });
  if (has('active')) out.active = bool(body.active, 'active', true);
  return out;
}

function timeOffPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;
  if (!partial || has('employee_id')) out.employee_id = intId(body.employee_id ?? 0, 'employee_id');
  if (!partial || has('date')) out.date = date(body.date, 'date');
  if (!partial || has('reason')) out.reason = str(body.reason ?? '', 'reason', { max: 200 });
  if (has('all_day')) out.all_day = bool(body.all_day, 'all_day', true);
  if (has('start_time') || has('end_time')) {
    if (isEmpty(body.start_time) !== isEmpty(body.end_time)) fail('Informe início e fim da folga juntos.', { field: 'start_time' });
    if (isEmpty(body.start_time)) {
      out.start_time = null;
      out.end_time = null;
    } else {
      out.start_time = time(body.start_time, 'start_time');
      out.end_time = time(body.end_time, 'end_time');
      if (out.end_time <= out.start_time) fail('O horário final deve ser maior que o inicial.', { field: 'end_time' });
    }
  }
  if (out.all_day === false && (!out.start_time || !out.end_time)) {
    fail('Uma folga parcial precisa de horário inicial e final.', { field: 'start_time' });
  }
  return out;
}

/** Confirmação explícita exigida para mexer em data protegida (cadeado). */
function unlockConfirmation(body) {
  const flag = bool(body?.confirm_unlock, 'confirm_unlock', false);
  const reason = str(body?.unlock_reason ?? '', 'unlock_reason', { max: 300 });
  if (flag && reason.length < 3) {
    fail('Informe "unlock_reason" (mínimo 3 caracteres) para alterar uma data protegida.', { field: 'unlock_reason' });
  }
  return { confirmed: flag, reason };
}

function dateRange(query, { maxDays = 400 } = {}) {
  const from = date(query.from, 'from');
  const to = date(query.to, 'to');
  if (to < from) fail('O período informado é inválido: "to" deve ser maior ou igual a "from".', { field: 'to' });
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  const days = Math.round((b - a) / 86400000) + 1;
  if (days > maxDays) fail(`O período máximo é de ${maxDays} dias.`, { field: 'to' });
  return { from, to, days };
}

module.exports = {
  str,
  bool,
  oneOf,
  intId,
  optionalInt,
  date,
  optionalDate,
  time,
  color,
  idList,
  employeeIds,
  clientIds,
  employeePayload,
  taskPayload,
  clientPayload,
  requestPayload,
  availabilityPayload,
  timeOffPayload,
  unlockConfirmation,
  dateRange,
  fail,
  SERVICE_KINDS,
  TASK_STATUSES,
  RECURRENCES,
  RECURRENCE_LABELS,
  REQUEST_STATUSES,
  REQUEST_PRIORITIES,
  CLIENT_KINDS,
};
