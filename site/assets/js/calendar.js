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

function timeLabel(task) {
  return `${task.start_time} – ${task.end_time}`;
}

function taskCard(task, { privileged = false, onSelect = null } = {}) {
  const color = task.employees?.[0]?.color || '#10b981';
  const card = el('article', {
    class: 'task-card',
    style: { borderLeftColor: color },
    'aria-label': `${task.title}, ${timeLabel(task)}`,
  }, [
    el('div', { class: 'task-card__time' }, [
      el('span', { text: timeLabel(task) }),
      el('span', { class: 'day-hour', text: `${Math.round((minutesOf(task.end_time) - minutesOf(task.start_time)) / 6) / 10} h` }),
    ]),
    el('h3', { class: 'task-card__title', text: task.title }),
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
    el('div', { class: 'task-card__people' }, (task.employees || []).map((person) => personChip(person))),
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
            class: 'mini-task',
            type: 'button',
            'aria-label': `${task.title}, ${timeLabel(task)}, ${WEEKDAYS_LONG[dow]} ${formatMedium(day)}`,
            onClick: () => onSelect?.(task),
          }, [
            el('span', { class: 'mini-task__time', text: timeLabel(task) }),
            el('span', { class: 'mini-task__body' }, [
              el('span', { class: 'mini-task__title', text: task.title }),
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
          class: 'month__chip',
          style: { borderLeftColor: color },
          title: `${task.title} (${timeLabel(task)})`,
        }, [el('span', { text: `${task.start_time} ${task.title}` })]);
      })),
      extra > 0 ? el('span', { class: 'month__more', text: `+${extra} mais` }) : null,
    ]);
    grid.append(cell);
  }
  month.append(grid);
  container.append(month);
}

/* ------------------------------------------------------------- orquestração */

export function rangeFor(mode, date) {
  if (mode === 'day') return { from: date, to: date };
  if (mode === 'week') return { from: startOfWeek(date), to: endOfWeek(date) };
  const first = monthMatrix(date)[0];
  const last = addDays(first, 41);
  return { from: first, to: last };
}

export function shiftDate(mode, date, direction) {
  if (mode === 'day') return addDays(date, direction);
  if (mode === 'week') return addDays(date, direction * 7);
  return addMonths(date, direction);
}

export function periodLabel(mode, date) {
  if (mode === 'day') return formatLong(date);
  if (mode === 'week') return `Semana de ${formatRange(startOfWeek(date), endOfWeek(date))}`;
  return formatMonthYear(date);
}

export function render(container, { mode, date, tasks, privileged = false, onSelect = null, onPickDay = null }) {
  if (mode === 'week') return renderWeek(container, { date, tasks, privileged, onSelect });
  if (mode === 'month') return renderMonth(container, { date, tasks, privileged, onSelect, onPickDay });
  return renderDay(container, { date, tasks, privileged, onSelect });
}

export { taskCard, MONTHS_LONG };
