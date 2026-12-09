// Renderização das vistas Dia, Semana e Mês.
// `privileged` (painel administrativo) mostra local privado e observações;
// a vista pública só recebe o que a API já sanitizou.

import { el, clear, emptyState, personChip } from './dom.js';
import {
  WEEKDAYS_SHORT, WEEKDAYS_LONG, MONTHS_LONG,
  parseISO, addDays, addMonths, startOfWeek, endOfWeek,
  monthMatrix, weekDays, dayNumber, monthOf, isToday,
  formatLong, formatShort, formatMedium, formatMonthYear, formatRange,
  sortByTime, groupByDate, minutesOf,
} from './dates.js';

const KIND_LABELS = { fixo: 'Fixo', extra: 'Extra' };
const RECURRENCE_LABELS = { daily: 'Diária', weekly: 'Semanal', biweekly: 'Quinzenal', monthly: 'Mensal', annual: 'Anual' };
export const AVAILABILITY_LABELS = {
  livre: 'Disponível',
  parcial: 'Parcialmente livre',
  ocupado: 'Ocupado',
  desconhecida: 'Jornada não informada',
  indisponivel: 'Indisponível',
  conflito: 'Conflito de horário',
};

/** Horário pode não ter sido informado: nunca se mostra um valor inventado. */
function timeLabel(task) {
  if (!task.start_time || !task.end_time) return 'Horário a confirmar';
  return `${task.start_time} – ${task.end_time}`;
}

function durationLabel(task) {
  if (!task.start_time || !task.end_time) return null;
  return `${Math.round((minutesOf(task.end_time) - minutesOf(task.start_time)) / 6) / 10} h`;
}

/** Insígnias visuais: tipo de serviço, cadeado, pendências, recorrência, conflito. */
function serviceBadges(task) {
  const kind = task.service_kind || 'extra';
  const badges = [
    el('span', { class: `badge badge--${kind}`, 'data-kind': kind, text: KIND_LABELS[kind] || 'Extra' }),
  ];
  if (task.protected_date) {
    badges.push(el('span', {
      class: 'badge badge--protected',
      'data-protected': 'true',
      title: task.protected_reason || 'Data protegida: compromisso fixo do cliente',
    }, [el('span', { 'aria-hidden': 'true', text: '🔒' }), el('span', { text: 'Data protegida' })]));
  }
  if (!task.time_confirmed || !task.start_time || !task.end_time) {
    badges.push(el('span', { class: 'badge badge--pending', 'data-pending': 'horario', text: 'Horário a confirmar' }));
  }
  if (task.status === 'pendente') {
    badges.push(el('span', { class: 'badge badge--pending', 'data-status': 'pendente', text: 'Pendente' }));
  }
  if (task.recurrence_confirmed && task.recurrence) {
    badges.push(el('span', { class: 'badge badge--recurrence', 'data-recurrence': task.recurrence, text: RECURRENCE_LABELS[task.recurrence] || task.recurrence }));
  } else if (task.recurrence && !task.recurrence_confirmed) {
    badges.push(el('span', { class: 'badge badge--pending', 'data-pending': 'frequencia', text: 'Frequência a confirmar' }));
  }
  if (task.conflict) badges.push(el('span', { class: 'badge badge--conflict', 'data-conflict': 'true', text: 'Conflito' }));
  if (task.occurrence) badges.push(el('span', { class: 'badge badge--occurrence', text: 'Recorrência' }));
  return badges;
}

function taskCard(task, { privileged = false, onSelect = null } = {}) {
  const kind = task.service_kind || 'extra';
  const color = task.employees?.[0]?.color || (kind === 'fixo' ? '#0ea5e9' : '#f97316');
  const duration = durationLabel(task);
  const card = el('article', {
    class: `task-card task-card--${kind}${task.protected_date ? ' task-card--protected' : ''}${task.conflict ? ' task-card--conflict' : ''}`,
    style: { borderLeftColor: color },
    'data-kind': kind,
    'data-protected': task.protected_date ? 'true' : 'false',
    'data-time-confirmed': String(Boolean(task.time_confirmed && task.start_time)),
    'aria-label': `${task.title}, ${timeLabel(task)}`,
  }, [
    el('div', { class: 'task-card__time' }, [
      el('span', { text: timeLabel(task) }),
      duration ? el('span', { class: 'day-hour', text: duration }) : null,
    ]),
    el('div', { class: 'task-card__badges' }, serviceBadges(task)),
    el('h3', { class: 'task-card__title' }, [
      task.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', title: 'Data protegida', text: '🔒' }) : null,
      el('span', { text: task.title }),
    ]),
    task.location
      ? el('p', { class: 'task-card__place' }, [
        el('span', { 'aria-hidden': 'true', text: '📍' }),
        el('span', { text: task.location }),
      ])
      : null,
    privileged && !task.location && task.location_public === false
      ? el('p', { class: 'task-card__place' }, [el('span', { class: 'muted', text: 'Local privado (não aparece na agenda pública)' })])
      : null,
    privileged && task.description
      ? el('p', { class: 'task-card__place', text: task.description })
      : null,
    privileged && task.notes
      ? el('p', { class: 'task-card__place', text: `Observações: ${task.notes}` })
      : null,
    el('div', { class: 'task-card__people' }, (task.employees || []).length
      ? (task.employees || []).map((person) => personChip(person))
      : [el('span', { class: 'muted', 'data-pending': 'responsaveis', text: 'Responsáveis a confirmar' })]),
  ]);

  if (onSelect) {
    const button = el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Detalhes', onClick: () => onSelect(task) });
    card.append(el('div', {}, [button]));
  }
  return card;
}

/* ------------------------------------------------------------- vista Dia */

export function renderDay(container, { date, tasks, privileged = false, onSelect = null }) {
  clear(container);
  const dayTasks = sortByTime(tasks.filter((t) => t.date === date));

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatLong(date) }),
      el('span', { class: 'cal-head__meta', text: `${dayTasks.length} tarefa(s)` }),
    ]),
  );

  if (dayTasks.length === 0) {
    container.append(emptyState('Nenhuma tarefa agendada para este dia.'));
    return;
  }

  const list = el('div', { class: 'agenda' });
  for (const task of dayTasks) list.append(taskCard(task, { privileged, onSelect }));
  container.append(list);
}

/* ----------------------------------------------------------- vista Semana */

export function renderWeek(container, { date, tasks, privileged = false, onSelect = null }) {
  clear(container);
  const days = weekDays(date);
  const grouped = groupByDate(tasks);
  const today = days.find(isToday) || null;

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatRange(days[0], days[6]) }),
      el('span', { class: 'cal-head__meta', text: `${tasks.length} tarefa(s) na semana` }),
    ]),
  );

  const week = el('div', { class: 'week' });
  for (const day of days) {
    const dayTasks = sortByTime(grouped.get(day) || []);
    const dow = parseISO(day).getUTCDay();
    week.append(
      el('section', { class: `week__day${isToday(day) ? ' is-today' : ''}` }, [
        el('div', { class: 'week__day-head' }, [
          el('span', { class: 'week__day-name', text: `${WEEKDAYS_SHORT[dow]} ${formatShort(day)}` }),
          el('span', { class: 'week__day-count', text: `${dayTasks.length}` }),
        ]),
        el('div', { class: 'week__day-body' }, dayTasks.length === 0
          ? [el('span', { class: 'muted', text: '—' })]
          : dayTasks.map((task) => el('button', {
            class: `mini-task mini-task--${task.service_kind || 'extra'}${task.protected_date ? ' mini-task--protected' : ''}`,
            type: 'button',
            'data-kind': task.service_kind || 'extra',
            'data-protected': task.protected_date ? 'true' : 'false',
            'aria-label': `${task.title}, ${timeLabel(task)}, ${WEEKDAYS_LONG[dow]} ${formatMedium(day)}`,
            onClick: () => onSelect?.(task),
          }, [
            el('span', { class: 'mini-task__time', text: task.start_time ? timeLabel(task) : 'A confirmar' }),
            el('span', { class: 'mini-task__body' }, [
              el('span', { class: 'mini-task__title' }, [
                task.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }) : null,
                el('span', { text: task.title }),
              ]),
              el('span', { class: 'task-card__people' }, (task.employees || []).map((person) => personChip(person))),
            ]),
          ]))),
      ]),
    );
  }
  container.append(week);
  if (today) container.dataset.today = today;
}

/* ------------------------------------------------------------- vista Mês */

export function renderMonth(container, { date, tasks, privileged = false, onSelect = null, onPickDay = null }) {
  clear(container);
  const cells = monthMatrix(date);
  const grouped = groupByDate(tasks);
  const currentMonth = monthOf(date);

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatMonthYear(date) }),
      el('span', { class: 'cal-head__meta', text: `${tasks.length} tarefa(s) no mês` }),
    ]),
  );

  const month = el('div', { class: 'month' });
  month.append(
    el('div', { class: 'month__weekdays', role: 'row' },
      WEEKDAYS_SHORT.map((name, index) => el('span', {
        class: 'month__weekday',
        text: name,
        'aria-label': WEEKDAYS_LONG[index],
      }))),
  );

  const grid = el('div', { class: 'month__grid' });
  for (const day of cells) {
    const dayTasks = sortByTime(grouped.get(day) || []);
    const outside = monthOf(day) !== currentMonth;
    const visible = dayTasks.slice(0, 3);
    const extra = dayTasks.length - visible.length;

    const cell = el('button', {
      class: `month__cell${outside ? ' is-outside' : ''}${isToday(day) ? ' is-today' : ''}`,
      type: 'button',
      'aria-label': `${formatLong(day)} — ${dayTasks.length} tarefa(s). Abrir dia.`,
      onClick: () => (onPickDay ? onPickDay(day) : null),
    }, [
      el('span', { class: 'month__num', text: String(dayNumber(day)) }),
      el('span', { class: 'month__chips' }, visible.map((task) => {
        const color = task.employees?.[0]?.color || '#10b981';
        return el('span', {
          class: `month__chip month__chip--${task.service_kind || 'extra'}${task.protected_date ? ' month__chip--protected' : ''}`,
          style: { borderLeftColor: color },
          'data-kind': task.service_kind || 'extra',
          'data-protected': task.protected_date ? 'true' : 'false',
          title: `${task.title} (${timeLabel(task)})`,
        }, [el('span', { text: `${task.protected_date ? '🔒 ' : ''}${task.start_time || '—'} ${task.title}` })]);
      })),
      extra > 0 ? el('span', { class: 'month__more', text: `+${extra} mais` }) : null,
    ]);
    grid.append(cell);
  }
  month.append(grid);
  container.append(month);
}

/* ------------------------------------------------- vista Disponibilidade */

function availabilityCell(day, { onPickDay }) {
  const status = day.status;
  const freeHours = day.free_minutes ? `${Math.round((day.free_minutes / 60) * 10) / 10}h livres` : null;
  const label = AVAILABILITY_LABELS[status] || status;
  const text = status === 'desconhecida'
    ? 'Jornada não informada'
    : status === 'indisponivel'
      ? 'Indisponível'
      : status === 'conflito'
        ? 'Conflito'
        : freeHours || (status === 'livre' ? 'Livre' : 'Ocupado');
  return el('button', {
    class: `avail__cell avail__cell--${status}`,
    type: 'button',
    'data-status': status,
    'data-date': day.date,
    title: `${day.date} — ${label}${day.services?.length ? ` · ${day.services.length} serviço(s)` : ''}${day.free?.length ? ` · livres: ${day.free.map((f) => `${f.start_time}-${f.end_time}`).join(', ')}` : ''}`,
    onClick: () => onPickDay?.(day.date),
  }, [
    el('span', { class: 'avail__dow', text: WEEKDAYS_SHORT[day.weekday] }),
    el('span', { class: 'avail__num', text: String(Number(day.date.slice(8, 10))) }),
    el('span', { class: 'avail__text', text }),
    day.conflict ? el('span', { class: 'avail__flag', 'aria-hidden': 'true', text: '⚠' }) : null,
    day.services?.some((svc) => svc.protected_date) ? el('span', { class: 'avail__flag', 'aria-hidden': 'true', text: '🔒' }) : null,
  ]);
}

/**
 * Vista semanal de disponibilidade: uma linha por funcionário, sete colunas.
 * Espaço sem tarefa só aparece como livre quando a jornada é conhecida.
 */
export function renderAvailability(container, { grid, onPickDay = null }) {
  clear(container);
  const employees = grid?.employees || [];

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: `Disponibilidade — ${formatRange(grid?.from, grid?.to)}` }),
      el('span', {
        class: 'cal-head__meta',
        text: `${employees.length} funcionário(s) · ${grid?.days || 0} dia(s)`,
      }),
    ]),
  );

  if (employees.length === 0) {
    container.append(emptyState('Nenhum funcionário ativo para exibir a disponibilidade.'));
    return;
  }

  const wrap = el('div', { class: 'avail' });
  for (const entry of employees) {
    const unknown = !entry.hours_known;
    wrap.append(
      el('section', { class: 'avail__row', 'data-employee': entry.employee.name, 'data-hours-known': String(entry.hours_known) }, [
        el('div', { class: 'avail__head' }, [
          personChip(entry.employee),
          unknown
            ? el('span', { class: 'badge badge--unknown', 'data-status': 'desconhecida', text: 'Jornada não informada' })
            : el('span', { class: 'badge badge--free', text: 'Jornada cadastrada' }),
        ]),
        el('div', { class: 'avail__days' }, entry.days.map((day) => availabilityCell(day, { onPickDay }))),
      ]),
    );
  }
  container.append(wrap);

  const summary = grid?.summary || {};
  container.append(el('p', {
    class: 'avail__summary muted',
    text: `Resumo da semana: ${summary.livre || 0} dia(s) livre(s), ${summary.parcial || 0} parcialmente livre(s), ${summary.ocupado || 0} ocupado(s), ${summary.conflito || 0} com conflito, ${summary.indisponivel || 0} indisponível(eis), ${summary.desconhecida || 0} sem jornada informada.`,
  }));
}

/* ------------------------------------------------------------- orquestração */

export function rangeFor(mode, date) {
  if (mode === 'day') return { from: date, to: date };
  if (mode === 'week' || mode === 'availability') return { from: startOfWeek(date), to: endOfWeek(date) };
  const first = monthMatrix(date)[0];
  const last = addDays(first, 41);
  return { from: first, to: last };
}

export function shiftDate(mode, date, direction) {
  if (mode === 'day') return addDays(date, direction);
  if (mode === 'week' || mode === 'availability') return addDays(date, direction * 7);
  return addMonths(date, direction);
}

export function periodLabel(mode, date) {
  if (mode === 'day') return formatLong(date);
  if (mode === 'week') return `Semana de ${formatRange(startOfWeek(date), endOfWeek(date))}`;
  if (mode === 'availability') return `Disponibilidade — semana de ${formatRange(startOfWeek(date), endOfWeek(date))}`;
  return formatMonthYear(date);
}

export function render(container, { mode, date, tasks, privileged = false, onSelect = null, onPickDay = null }) {
  if (mode === 'week') return renderWeek(container, { date, tasks, privileged, onSelect });
  if (mode === 'month') return renderMonth(container, { date, tasks, privileged, onSelect, onPickDay });
  return renderDay(container, { date, tasks, privileged, onSelect });
}

export { taskCard, serviceBadges, timeLabel, durationLabel, MONTHS_LONG };
