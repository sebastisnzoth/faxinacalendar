// Datas no fuso America/Sao_Paulo. Trabalhamos com strings AAAA-MM-DD e HH:MM
// (sem conversão de fuso no cliente) para que a agenda exibida seja exatamente
// a data/hora registrada pelo administrador.

export const TIMEZONE = 'America/Sao_Paulo';
export const LOCALE = 'pt-BR';

export const WEEKDAYS_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
export const WEEKDAYS_LONG = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
export const MONTHS_LONG = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
];

export function todayISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function nowTimeInTz() {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
}

export function parseISO(value) {
  const [y, m, d] = String(value).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1));
}

export function toISO(date) {
  return date.toISOString().slice(0, 10);
}

export function addDays(iso, days) {
  const d = parseISO(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return toISO(d);
}

export function addMonths(iso, months) {
  const d = parseISO(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return toISO(d);
}

export function startOfWeek(iso) {
  const d = parseISO(iso);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return toISO(d);
}

export function endOfWeek(iso) {
  return addDays(startOfWeek(iso), 6);
}

export function startOfMonth(iso) {
  const d = parseISO(iso);
  d.setUTCDate(1);
  return toISO(d);
}

export function endOfMonth(iso) {
  const d = parseISO(iso);
  d.setUTCMonth(d.getUTCMonth() + 1, 0);
  return toISO(d);
}

// Grade mensal real: começa no domingo e cobre até 6 semanas.
export function monthMatrix(iso) {
  const first = startOfMonth(iso);
  const gridStart = startOfWeek(first);
  const cells = [];
  for (let i = 0; i < 42; i += 1) cells.push(addDays(gridStart, i));
  return cells;
}

export function weekDays(iso) {
  const start = startOfWeek(iso);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/*
 * V1.1 — a agenda semanal do negócio começa na segunda-feira (a operação de faxinas
 * roda de segunda a sábado; o domingo fecha a semana). A grade mensal continua a
 * começar no domingo, que é a convenção dos calendários brasileiros.
 */
export function startOfWeekMonday(iso) {
  const d = parseISO(iso);
  const shift = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - shift);
  return toISO(d);
}

export function endOfWeekMonday(iso) {
  return addDays(startOfWeekMonday(iso), 6);
}

export function weekDaysMonday(iso) {
  const start = startOfWeekMonday(iso);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/** "Segunda-feira, 14/12/2026" — o formato pedido para os cartões de serviço. */
export function formatCardDate(iso) {
  return `${WEEKDAYS_LONG[weekdayIndex(iso)]}, ${formatMedium(iso)}`;
}

/** "Seg, 14/12" — cabeçalho compacto de cada dia na visão semanal. */
export function formatDayHeader(iso) {
  return `${WEEKDAYS_SHORT[weekdayIndex(iso)]}, ${formatShort(iso)}`;
}

export function weekdayIndex(iso) {
  return parseISO(iso).getUTCDay();
}

export function dayNumber(iso) {
  return parseISO(iso).getUTCDate();
}

export function monthOf(iso) {
  return parseISO(iso).getUTCMonth();
}

export function formatLong(iso) {
  const d = parseISO(iso);
  return `${WEEKDAYS_LONG[d.getUTCDay()]}, ${d.getUTCDate()} de ${MONTHS_LONG[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
}

export function formatShort(iso) {
  const d = parseISO(iso);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function formatMedium(iso) {
  const d = parseISO(iso);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

export function formatMonthYear(iso) {
  const d = parseISO(iso);
  return `${MONTHS_LONG[d.getUTCMonth()]} de ${d.getUTCFullYear()}`;
}

export function formatRange(from, to) {
  if (from === to) return formatLong(from);
  const a = parseISO(from);
  const b = parseISO(to);
  if (a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear()) {
    return `${a.getUTCDate()} a ${b.getUTCDate()} de ${MONTHS_LONG[a.getUTCMonth()]} de ${a.getUTCFullYear()}`;
  }
  return `${formatMedium(from)} — ${formatMedium(to)}`;
}

export function isToday(iso) {
  return iso === todayISO();
}

export function minutesOf(time) {
  const [h, m] = String(time).slice(0, 5).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function sortByTime(tasks) {
  return [...tasks].sort((a, b) => minutesOf(a.start_time) - minutesOf(b.start_time) || String(a.title).localeCompare(String(b.title), LOCALE));
}

export function groupByDate(tasks) {
  const map = new Map();
  for (const task of tasks) {
    if (!map.has(task.date)) map.set(task.date, []);
    map.get(task.date).push(task);
  }
  for (const list of map.values()) sortByTime(list);
  return map;
}

export function relativeTime(dateLike) {
  const then = new Date(dateLike).getTime();
  if (!Number.isFinite(then)) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 5) return 'agora mesmo';
  if (seconds < 60) return `há ${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `há ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `há ${hours} h`;
}
