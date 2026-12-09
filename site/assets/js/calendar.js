// Renderização das vistas Dia, Semana e Mês + cartões de serviço da V1.1.
// `privileged` (agenda administrativa) mostra clientes, local privado e observações;
// a vista da equipe só recebe o que a API já sanitizou (nunca nomes de clientes).

import { el, clear, emptyState, personChip } from './dom.js';
import {
  WEEKDAYS_SHORT, WEEKDAYS_LONG, MONTHS_LONG,
  parseISO, addDays, addMonths, startOfWeek, endOfWeek,
  startOfWeekMonday, endOfWeekMonday, weekDaysMonday,
  monthMatrix, dayNumber, monthOf, isToday,
  formatLong, formatShort, formatMedium, formatCardDate, formatDayHeader, formatMonthYear, formatRange,
  sortByTime, groupByDate, minutesOf,
} from './dates.js';

const KIND_LABELS = { fixo: 'Serviço fixo', extra: 'Serviço extra' };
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

/** Nomes de clientes de um serviço. Cada cliente aparece diferenciado, mesmo agrupados. */
function clientNames(task) {
  const names = [];
  for (const client of task.clients || []) {
    if (client && client.name && !names.includes(client.name)) names.push(client.name);
  }
  return names;
}

function clientLabel(task) {
  const names = clientNames(task);
  if (names.length) return names.join(' e ');
  return task.title || 'Serviço';
}

/** Insígnias visuais: tipo de serviço, cadeado, pendências, recorrência, conflito. */
function serviceBadges(task) {
  const kind = task.service_kind || 'extra';
  const badges = [
    el('span', { class: `badge badge--${kind}`, 'data-kind': kind, text: KIND_LABELS[kind] || 'Serviço extra' }),
  ];
  if (task.protected_date) {
    badges.push(el('span', {
      class: 'badge badge--protected',
      'data-protected': 'true',
      title: task.protected_reason || 'Data protegida: compromisso fixo do cliente',
    }, [el('span', { 'aria-hidden': 'true', text: '🔒' }), el('span', { text: 'Serviço fixo' })]));
  }
  if (!task.time_confirmed || !task.start_time || !task.end_time) {
    badges.push(el('span', { class: 'badge badge--pending', 'data-pending': 'horario', text: 'Horário a confirmar' }));
  }
  if (task.status === 'pendente') {
    badges.push(el('span', { class: 'badge badge--pending', 'data-status': 'pendente', text: 'Pendente' }));
  }
  if (task.status === 'cancelado') {
    badges.push(el('span', { class: 'badge badge--off', 'data-status': 'cancelado', text: 'Cancelado' }));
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

/* --------------------------------------------------------- cartão V1.1 (admin) */

/**
 * Cartão de serviço da agenda administrativa, no formato pedido pelo cliente:
 *
 *   Vanderlei e Fer
 *   Segunda-feira, 14/12/2026
 *   Horário a confirmar
 *   ⚠️ Sem responsável            🔒 Serviço fixo
 *   [Atribuir funcionário] [Alterar horário] [Editar]
 *
 * `actions` recebe os manipuladores; sem eles o cartão fica somente leitura.
 */
export function serviceCard(task, {
  privileged = true,
  onAssign = null,
  onReschedule = null,
  onEdit = null,
  onSplit = null,
  onSelect = null,
  conflicts = null,
} = {}) {
  const kind = task.service_kind || 'extra';
  const people = task.employees || [];
  const names = clientNames(task);
  const hasConflict = Boolean(task.conflict) || (conflicts || []).some((c) => Number(c.task_a) === Number(task.id) || Number(c.task_b) === Number(task.id));
  const stateClass = hasConflict
    ? ' svc--conflito'
    : (people.length === 0 ? ' svc--pendente' : '');

  const card = el('article', {
    class: `svc svc--${kind}${stateClass}${task.protected_date ? ' svc--protegido' : ''}${task.status === 'cancelado' ? ' svc--cancelado' : ''}`,
    'data-task-id': String(task.id),
    'data-kind': kind,
    'data-protected': task.protected_date ? 'true' : 'false',
    'data-assigned': String(people.length > 0),
    'data-time-confirmed': String(Boolean(task.time_confirmed && task.start_time)),
    'aria-label': `${clientLabel(task)}, ${formatCardDate(task.date)}, ${timeLabel(task)}`,
  }, [
    el('div', { class: 'svc__head' }, [
      el('span', { class: 'svc__kind', text: KIND_LABELS[kind] || 'Serviço extra' }),
      task.protected_date
        ? el('span', { class: 'svc__state svc__state--locked', 'data-protected': 'true' }, [
          el('span', { 'aria-hidden': 'true', text: '🔒' }),
          el('span', { text: 'Serviço fixo' }),
        ])
        : null,
    ]),

    /* Clientes: cada um diferenciado, mesmo quando o serviço é agrupado. */
    privileged && names.length > 1
      ? el('div', { class: 'svc__clients' }, names.map((name) => el('span', {
        class: 'client-tag',
        'data-client-name': name,
      }, [el('span', { class: 'client-tag__dot', 'aria-hidden': 'true' }), el('span', { text: name })])))
      : el('h3', { class: 'svc__client', 'data-client-label': 'true', text: clientLabel(task) }),

    el('p', { class: 'svc__when', 'data-when': 'true', text: formatCardDate(task.date) }),
    el('p', {
      class: `svc__time${task.start_time ? '' : ' svc__time--pending'}`,
      'data-time': 'true',
      text: timeLabel(task),
    }),

    el('div', { class: 'svc__people', 'data-people': 'true' }, people.length
      ? people.map((person) => personChip(person))
      : [el('span', { class: 'svc__state svc__state--none', 'data-unassigned': 'true' }, [
        el('span', { 'aria-hidden': 'true', text: '⚠️' }),
        el('span', { text: 'Sem responsável' }),
      ])]),

    hasConflict
      ? el('span', { class: 'svc__state svc__state--conflict', 'data-conflict': 'true', text: '⚠️ Conflito de horário' })
      : null,

    privileged && task.location
      ? el('p', { class: 'svc__notes' }, [el('span', { 'aria-hidden': 'true', text: '📍 ' }), el('span', { text: task.location })])
      : null,
    privileged && task.notes
      ? el('p', { class: 'svc__notes', text: `Observações: ${task.notes}` })
      : null,
    privileged && (task.pending_confirmations || []).length
      ? el('p', { class: 'svc__notes pending-note', text: `A confirmar: ${task.pending_confirmations.join(', ')}` })
      : null,
  ]);

  const actions = [];
  if (onAssign) {
    actions.push(el('button', {
      class: 'btn btn--primary',
      type: 'button',
      'data-action': 'assign',
      text: 'Atribuir funcionário',
      onClick: () => onAssign(task),
    }));
  }
  if (onReschedule) {
    actions.push(el('button', {
      class: 'btn btn--outline',
      type: 'button',
      'data-action': 'reschedule',
      text: 'Alterar horário',
      onClick: () => onReschedule(task),
    }));
  }
  if (onEdit) {
    actions.push(el('button', {
      class: 'btn btn--outline',
      type: 'button',
      'data-action': 'edit',
      text: 'Editar',
      onClick: () => onEdit(task),
    }));
  }
  if (onSplit && names.length > 1) {
    actions.push(el('button', {
      class: 'btn btn--outline',
      type: 'button',
      'data-action': 'split',
      title: 'Este serviço atende vários clientes no mesmo horário: permite separá-los.',
      text: 'Separar clientes',
      onClick: () => onSplit(task),
    }));
  }
  if (!actions.length && onSelect) {
    actions.push(el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Detalhes', onClick: () => onSelect(task) }));
  }
  if (actions.length) card.append(el('div', { class: 'svc__actions' }, actions));

  return card;
}

/* ---------------------------------------------------------- cartão da equipe */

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
    el('p', { class: 'task-card__place', 'data-when': 'true', text: formatCardDate(task.date) }),
    task.location
      ? el('p', { class: 'task-card__place' }, [
        el('span', { 'aria-hidden': 'true', text: '📍' }),
        el('span', { text: task.location }),
      ])
      : null,
    privileged && !task.location && task.location_public === false
      ? el('p', { class: 'task-card__place' }, [el('span', { class: 'muted', text: 'Local privado (não aparece na agenda da equipe)' })])
      : null,
    privileged && task.description
      ? el('p', { class: 'task-card__place', text: task.description })
      : null,
    privileged && task.notes
      ? el('p', { class: 'task-card__place', text: `Observações: ${task.notes}` })
      : null,
    el('div', { class: 'task-card__people' }, (task.employees || []).length
      ? (task.employees || []).map((person) => personChip(person))
      : [el('span', { class: 'svc__state svc__state--none', 'data-unassigned': 'true' }, [
        el('span', { 'aria-hidden': 'true', text: '⚠️' }),
        el('span', { text: 'Sem responsável' }),
      ])]),
  ]);

  if (onSelect) {
    const button = el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Detalhes', onClick: () => onSelect(task) });
    card.append(el('div', {}, [button]));
  }
  return card;
}

/* ------------------------------------------------------------ estado vazio */

/**
 * Nunca uma tela vazia que sugira falta de registros: o estado vazio explica o
 * período consultado e oferece o atalho para a próxima data com serviços.
 */
function richEmpty({ title, text, actionLabel, onAction }) {
  return el('div', { class: 'empty empty--rich', 'data-empty': 'true' }, [
    el('p', { class: 'empty__title', text: title }),
    el('p', { class: 'empty__text', text }),
    actionLabel && onAction
      ? el('button', { class: 'btn btn--primary', type: 'button', 'data-action': 'next-date', text: actionLabel, onClick: onAction })
      : null,
  ]);
}

/* ------------------------------------------------------------- vista Dia */

export function renderDay(container, {
  date, tasks, privileged = false, onSelect = null, onAddDay = null, cardRenderer = null, nextDate = null, onGoNext = null,
}) {
  clear(container);
  const dayTasks = sortByTime(tasks.filter((t) => t.date === date));

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatLong(date) }),
      el('span', { class: 'cal-head__meta', text: `${dayTasks.length} serviço(s)` }),
      onAddDay ? el('button', {
        class: 'btn btn--primary',
        type: 'button',
        'data-action': 'add-day',
        'data-date': date,
        text: '+ Agendar',
        onClick: () => onAddDay(date),
      }) : null,
    ]),
  );

  if (dayTasks.length === 0) {
    container.append(richEmpty({
      title: 'Nenhum serviço nesta data.',
      text: nextDate && nextDate !== date
        ? `A agenda tem serviços em outras datas. O próximo é ${formatCardDate(nextDate)}.`
        : 'A agenda tem serviços em outras datas: use Semana ou Mês para ver todos.',
      actionLabel: nextDate && nextDate !== date ? `Ir para ${formatMedium(nextDate)}` : null,
      onAction: nextDate && nextDate !== date ? () => onGoNext?.(nextDate) : null,
    }));
    return;
  }

  const list = el('div', { class: 'agenda' });
  for (const task of dayTasks) list.append(cardRenderer ? cardRenderer(task) : taskCard(task, { privileged, onSelect }));
  container.append(list);
}

/* ----------------------------------------------------------- vista Semana */

/**
 * Semana de segunda a domingo (a operação roda de segunda a sábado; o domingo
 * fecha a semana). No telemóvel os dias empilham; em tela larga viram 7 colunas.
 */
export function renderWeek(container, {
  date, tasks, privileged = false, onSelect = null, onAddDay = null, cardRenderer = null, nextDate = null, onGoNext = null,
}) {
  clear(container);
  const days = weekDaysMonday(date);
  const grouped = groupByDate(tasks);

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatRange(days[0], days[6]) }),
      el('span', { class: 'cal-head__meta', text: `${tasks.length} serviço(s) na semana` }),
    ]),
  );

  const week = el('div', { class: `week${privileged ? ' week--admin' : ''}` });
  for (const day of days) {
    const dayTasks = sortByTime(grouped.get(day) || []);
    const dow = parseISO(day).getUTCDay();
    week.append(
      el('section', {
        class: `week__day${isToday(day) ? ' is-today' : ''}`,
        'data-date': day,
        'data-count': String(dayTasks.length),
      }, [
        el('div', { class: 'week__day-head' }, [
          el('span', { class: 'week__day-name', text: `${WEEKDAYS_SHORT[dow]} ${formatShort(day)}` }),
          el('span', { class: 'week__day-count', text: `${dayTasks.length}` }),
        ]),
        el('div', { class: 'week__day-body' }, [
          ...(dayTasks.length === 0
            ? [el('span', { class: 'muted', 'data-day-empty': 'true', text: 'Sem serviços' })]
            : dayTasks.map((task) => (cardRenderer
              ? cardRenderer(task)
              : el('button', {
                class: `mini-task mini-task--${task.service_kind || 'extra'}${task.protected_date ? ' mini-task--protected' : ''}`,
                type: 'button',
                'data-kind': task.service_kind || 'extra',
                'data-protected': task.protected_date ? 'true' : 'false',
                'data-task-id': String(task.id),
                'aria-label': `${task.title}, ${timeLabel(task)}, ${WEEKDAYS_LONG[dow]} ${formatMedium(day)}`,
                onClick: () => onSelect?.(task),
              }, [
                el('span', { class: 'mini-task__time', text: task.start_time ? timeLabel(task) : 'A confirmar' }),
                el('span', { class: 'mini-task__body' }, [
                  el('span', { class: 'mini-task__title' }, [
                    task.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }) : null,
                    el('span', { text: task.title }),
                  ]),
                  el('span', { class: 'task-card__people' }, (task.employees || []).length
                    ? (task.employees || []).map((person) => personChip(person))
                    : [el('span', { class: 'pending-note', 'data-unassigned': 'true', text: '⚠️ Sem responsável' })]),
                ]),
              ])))),
          onAddDay ? el('button', {
            class: 'day-add',
            type: 'button',
            'data-action': 'add-day',
            'data-date': day,
            text: '+ Agendar',
            onClick: () => onAddDay(day),
          }) : null,
        ]),
      ]),
    );
  }
  container.append(week);

  if (tasks.length === 0) {
    container.append(richEmpty({
      title: 'Nenhum serviço nesta semana.',
      text: nextDate
        ? `A agenda tem serviços em outras semanas. O próximo é ${formatCardDate(nextDate)}.`
        : 'Use Semana, Mês ou o seletor de data para consultar outros períodos.',
      actionLabel: nextDate ? `Ir para ${formatMedium(nextDate)}` : null,
      onAction: nextDate ? () => onGoNext?.(nextDate) : null,
    }));
  }
}

/* -------------------------------------------------- semana por funcionário */

/**
 * Modo "Por funcionário" da agenda semanal: uma linha por funcionário real com
 * serviços atribuídos, horários ocupados, horários livres CONFIRMADOS, ausências,
 * conflitos e jornada não informada. Jornada desconhecida nunca vira espaço livre.
 */
export function renderWeekStaff(container, { grid, tasks = [], onSelect = null, onPickDay = null }) {
  clear(container);
  const employees = grid?.employees || [];
  const byId = new Map(tasks.map((t) => [Number(t.id), t]));

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: `Semana por funcionário — ${formatRange(grid?.from, grid?.to)}` }),
      el('span', { class: 'cal-head__meta', text: `${employees.length} funcionário(s)` }),
    ]),
  );

  if (employees.length === 0) {
    container.append(emptyState('Nenhum funcionário ativo para exibir.'));
    return;
  }

  const wrap = el('div', { class: 'week-staff' });
  for (const entry of employees) {
    const days = el('div', { class: 'staff-days' });
    let assigned = 0;
    let freeMinutes = 0;

    for (const day of entry.days) {
      const label = AVAILABILITY_LABELS[day.status] || day.status;
      if (day.services?.length) assigned += day.services.length;
      freeMinutes += day.free_minutes || 0;

      const cell = el('div', {
        class: `staff-day staff-day--${day.status}`,
        'data-date': day.date,
        'data-status': day.status,
        'data-hours-known': String(day.hours_known),
      }, [
        el('div', { class: 'staff-day__head' }, [
          el('span', { class: 'staff-day__name', text: formatDayHeader(day.date) }),
          el('span', { class: 'staff-day__status', text: label }),
        ]),
      ]);

      if (day.services?.length) {
        cell.append(el('div', { class: 'staff-day__services' }, day.services.map((svc) => el('button', {
          class: `staff-svc${svc.service_kind === 'extra' ? ' staff-svc--extra' : ''}${!svc.time_confirmed ? ' staff-svc--pending' : ''}`,
          type: 'button',
          'data-task-id': String(svc.id),
          'data-kind': svc.service_kind || 'extra',
          onClick: () => {
            const full = byId.get(Number(svc.id));
            if (full && onSelect) onSelect(full);
            else if (onPickDay) onPickDay(day.date);
          },
        }, [
          el('span', { class: 'staff-svc__title' }, [
            svc.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }) : null,
            el('span', { text: svc.title }),
          ]),
          el('span', { class: 'staff-svc__time', text: svc.start_time ? `${svc.start_time}–${svc.end_time}` : 'A confirmar' }),
        ]))));
      }

      /* Horário livre só quando a jornada é conhecida e confirmada. */
      if (day.free?.length) {
        cell.append(el('p', {
          class: 'staff-day__free',
          'data-free': 'true',
          text: `Livre: ${day.free.map((f) => `${f.start_time}–${f.end_time}`).join(', ')}`,
        }));
      }
      if (day.time_off?.length) {
        const allDay = day.time_off.some((o) => o.all_day);
        cell.append(el('p', {
          class: 'staff-day__off',
          'data-time-off': 'true',
          text: allDay ? 'Ausência no dia todo' : 'Ausência em parte do dia',
        }));
      }
      if (!day.hours_known) {
        cell.append(el('p', {
          class: 'staff-day__unknown',
          'data-unknown': 'true',
          text: 'Jornada não informada — não é espaço livre',
        }));
      }
      if (day.conflict) {
        cell.append(el('p', { class: 'svc__state svc__state--conflict', 'data-conflict': 'true', text: '⚠️ Conflito de horário' }));
      }
      days.append(cell);
    }

    wrap.append(
      el('section', {
        class: 'staff-row',
        'data-employee': entry.employee.name,
        'data-employee-id': String(entry.employee.id),
        'data-hours-known': String(entry.hours_known),
      }, [
        el('div', { class: 'staff-row__head' }, [
          el('span', { class: 'staff-row__name' }, [personChip(entry.employee)]),
          el('span', {
            class: 'staff-row__summary',
            text: `${assigned} serviço(s) · ${freeMinutes ? `${Math.round((freeMinutes / 60) * 10) / 10}h livres confirmadas` : 'sem horário livre confirmado'}${entry.hours_known ? '' : ' · jornada não informada'}`,
          }),
        ]),
        days,
      ]),
    );
  }
  container.append(wrap);
}

/* ------------------------------------------------------------- vista Mês */

export function renderMonth(container, { date, tasks, privileged = false, onSelect = null, onPickDay = null, onAddDay = null }) {
  clear(container);
  const cells = monthMatrix(date);
  const grouped = groupByDate(tasks);
  const currentMonth = monthOf(date);

  container.append(
    el('header', { class: 'cal-head' }, [
      el('h2', { class: 'cal-head__title', text: formatMonthYear(date) }),
      el('span', { class: 'cal-head__meta', text: `${tasks.length} serviço(s) no mês` }),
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
      'data-date': day,
      'aria-label': `${formatLong(day)} — ${dayTasks.length} serviço(s). Abrir dia.`,
      onClick: () => (onPickDay ? onPickDay(day) : null),
      onDblClick: () => (onAddDay ? onAddDay(day) : null),
    }, [
      el('span', { class: 'month__num', text: String(dayNumber(day)) }),
      el('span', { class: 'month__chips' }, visible.map((task) => {
        const color = task.employees?.[0]?.color || '#10b981';
        return el('span', {
          class: `month__chip month__chip--${task.service_kind || 'extra'}${task.protected_date ? ' month__chip--protected' : ''}`,
          style: { borderLeftColor: color },
          'data-kind': task.service_kind || 'extra',
          'data-protected': task.protected_date ? 'true' : 'false',
          title: `${privileged ? clientLabel(task) : task.title} (${timeLabel(task)})`,
        }, [el('span', { text: `${task.protected_date ? '🔒 ' : ''}${task.start_time || '—'} ${privileged ? clientLabel(task) : task.title}` })]);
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
  // V1.1 — semana de segunda a domingo.
  if (mode === 'week' || mode === 'availability') return { from: startOfWeekMonday(date), to: endOfWeekMonday(date) };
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
  if (mode === 'week') return `Semana de ${formatRange(startOfWeekMonday(date), endOfWeekMonday(date))}`;
  if (mode === 'availability') return `Disponibilidade — semana de ${formatRange(startOfWeekMonday(date), endOfWeekMonday(date))}`;
  return formatMonthYear(date);
}

export function render(container, options) {
  const { mode } = options;
  if (mode === 'week') return renderWeek(container, options);
  if (mode === 'month') return renderMonth(container, options);
  return renderDay(container, options);
}

/* Mantidos por compatibilidade com as suítes de V1.0. */
export { startOfWeek, endOfWeek };

export { taskCard, serviceBadges, timeLabel, durationLabel, clientLabel, clientNames, richEmpty, MONTHS_LONG };
