'use strict';

const { HttpError } = require('./http');

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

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

function intId(value, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(`O identificador "${field}" é inválido.`, { field });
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

function employeeIds(value, { required = true, max = 25 } = {}) {
  if (value === undefined || value === null) {
    if (required) fail('Informe ao menos um funcionário responsável.', { field: 'employee_ids' });
    return null;
  }
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    if (required) fail('Informe ao menos um funcionário responsável.', { field: 'employee_ids' });
    return [];
  }
  if (list.length > max) fail(`Uma tarefa pode ter no máximo ${max} funcionários responsáveis.`, { field: 'employee_ids' });
  const ids = [];
  for (const item of list) {
    const id = intId(item, 'employee_ids');
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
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

function taskPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has('title')) out.title = str(body.title, 'title', { required: true, min: 1, max: 200 });
  if (!partial || has('date')) out.date = date(body.date, 'date');
  if (!partial || has('start_time')) out.start_time = time(body.start_time, 'start_time');
  if (!partial || has('end_time')) out.end_time = time(body.end_time, 'end_time');
  if (!partial || has('description')) out.description = str(body.description ?? '', 'description', { max: 2000 });
  if (!partial || has('location')) out.location = str(body.location ?? '', 'location', { max: 200 });
  if (!partial || has('notes')) out.notes = str(body.notes ?? '', 'notes', { max: 2000 });
  if (has('location_public')) out.location_public = bool(body.location_public, 'location_public', false);

  if (out.start_time && out.end_time && out.end_time <= out.start_time) {
    fail('O horário final deve ser maior que o horário inicial.', { field: 'end_time' });
  }

  const ids = employeeIds(body.employee_ids, { required: !partial });
  if (ids !== null && ids !== undefined) out.employee_ids = ids;

  return out;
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
  intId,
  date,
  time,
  color,
  employeeIds,
  employeePayload,
  taskPayload,
  dateRange,
  fail,
};
