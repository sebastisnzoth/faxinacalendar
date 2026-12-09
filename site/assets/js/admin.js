// Painel administrativo: Visão geral, Funcionários, Tarefas, Calendário e Sair.
// Toda persistência é atômica no Neon via API autenticada.

import { api, ApiError } from './api.js';
import { el, clear, qs, toast, openModal, closeModal, confirmDialog, spinner, emptyState, personChip, field } from './dom.js';
import * as dates from './dates.js';
import { render as renderCalendar, renderAvailability, rangeFor, shiftDate, periodLabel } from './calendar.js';
import { openPasswordModal, doLogout, getSession } from './auth.js';

const PALETTE = [
  '#10b981', '#0ea5e9', '#8b5cf6', '#f59e0b', '#ef4444',
  '#14b8a6', '#6366f1', '#ec4899', '#84cc16', '#f97316', '#06b6d4', '#a855f7',
];

function errorMessage(err) {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Sessão expirada. Entre novamente.';
    return err.message;
  }
  return 'Falha inesperada ao comunicar com o servidor.';
}

function notify(container, message, ok = true) {
  if (!container) return;
  container.textContent = message;
  container.className = `admin-msg ${ok ? 'is-ok' : 'is-error'}`;
  globalThis.setTimeout(() => {
    if (container.textContent === message) {
      container.textContent = '';
      container.className = 'admin-msg';
    }
  }, 6000);
}

/* ----------------------------------------------------------- visão geral */

export async function renderOverview(container) {
  clear(container);
  container.append(spinner());
  try {
    const data = await api.overview();
    clear(container);

    const stats = el('div', { class: 'grid grid--2' }, [
      stat('Funcionários ativos', `${data.employees.active}`, `${data.employees.total} cadastrados`),
      stat('Tarefas hoje', `${data.tasks.today}`, `${data.tasks.upcoming} futuras`),
      stat('Agendamentos no total', `${data.tasks.total}`, `${data.tasks.past} já realizados`),
      stat('Atribuições', `${data.assignments.total}`, 'vínculos serviço ↔ funcionário'),
      stat('Clientes', `${data.clients?.total ?? 0}`, `${data.clients?.fixed ?? 0} fixos · ${data.clients?.extra ?? 0} extras`),
      stat('🔒 Datas protegidas', `${data.services?.protected_dates ?? 0}`, `${data.services?.fixed ?? 0} serviço(s) fixo(s)`),
      stat('Pendências', `${data.requests?.total ?? 0}`, `${data.requests?.new ?? 0} nova(s) · ${data.requests?.in_review ?? 0} em análise`),
      stat('Horários a confirmar', `${data.services?.time_pending ?? 0}`, 'serviços sem horário informado'),
      stat('Jornadas cadastradas', `${data.availability?.employees_with_schedule ?? 0}`, `${data.availability?.employees_unknown ?? 0} funcionário(s) sem jornada conhecida`),
    ]);

    const nextBlock = el('section', { class: 'card' }, [
      el('h2', { class: 'card__title', text: 'Próximos agendamentos' }),
      data.next_tasks.length === 0
        ? emptyState('Nenhuma tarefa futura agendada.')
        : el('div', { class: 'list' }, data.next_tasks.map((task) => el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__main' }, [
            el('span', { class: 'row-item__dot', style: { background: task.employees?.[0]?.color || '#10b981' } }),
            el('div', {}, [
              el('div', { class: 'row-item__title' }, [
            task.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', text: '🔒' }) : null,
            el('span', { text: task.title }),
            kindBadge(task.service_kind),
          ]),
              el('div', { class: 'row-item__meta' }, [
                el('span', { text: `${dates.formatMedium(task.date)} • ${task.start_time && task.end_time ? `${task.start_time}–${task.end_time}` : 'horário a confirmar'}` }),
                el('span', { text: task.location ? task.location : 'Endereço não informado' }),
              ]),
            ]),
          ]),
          el('div', { class: 'task-card__people' }, (task.employees || []).map((person) => personChip(person))),
        ]))),
    ]);

    const conflictsBlock = el('section', { class: 'card' }, [
      el('h2', { class: 'card__title', text: 'Conflitos de horário futuros' }),
      data.conflicts.length === 0
        ? el('p', { class: 'alert alert--ok', text: 'Nenhum conflito detectado.' })
        : el('div', { class: 'list' }, data.conflicts.map((conflict) => el('div', { class: 'alert alert--warn', text: `${dates.formatMedium(conflict.date)} — ${conflict.employee_name} está nas tarefas #${conflict.task_a} e #${conflict.task_b} em horários sobrepostos.` }))),
    ]);

    const auditBlock = el('section', { class: 'card' }, [
      el('h2', { class: 'card__title', text: 'Atividade recente' }),
      data.recent_audit.length === 0
        ? el('p', { class: 'muted', text: 'Sem registros.' })
        : el('ul', { class: 'list' }, data.recent_audit.map((entry) => el('li', { class: 'row-item' }, [
          el('div', { class: 'row-item__title', text: entry.action }),
          el('div', { class: 'row-item__meta', text: `${entry.actor} • ${new Date(entry.created_at).toLocaleString(dates.LOCALE)} ${entry.entity_id ? `• ${entry.entity} #${entry.entity_id}` : ''}` }),
        ]))),
    ]);

    container.append(stats, nextBlock, conflictsBlock, auditBlock);
    container.append(el('p', { class: 'muted', text: `Hora do servidor: ${new Date(data.server_time).toLocaleString(dates.LOCALE)}` }));
  } catch (err) {
    clear(container);
    container.append(el('p', { class: 'alert alert--error', role: 'alert', text: errorMessage(err) }));
    throw err;
  }
}

function stat(label, value, note) {
  return el('div', { class: 'stat' }, [
    el('div', { class: 'stat__label', text: label }),
    el('div', { class: 'stat__value', text: value }),
    note ? el('div', { class: 'stat__note', text: note }) : null,
  ]);
}

/* --------------------------------------------------------- funcionários */

export function renderEmployees(container, { onRequireAuth } = {}) {
  clear(container);
  const searchInput = el('input', { class: 'input', id: 'busca-funcionario', type: 'search', placeholder: 'Pesquisar por nome…' });
  const includeInactive = el('input', { type: 'checkbox', id: 'incluir-inativos', checked: true });
  const list = el('div', { class: 'list' });
  const newButton = el('button', { class: 'btn btn--primary', type: 'button', text: '+ Cadastrar funcionário' });

  async function load() {
    clear(list);
    list.append(spinner());
    try {
      const data = await api.listEmployees({ search: searchInput.value.trim(), include_inactive: includeInactive.checked });
      clear(list);
      if (data.employees.length === 0) {
        list.append(emptyState('Nenhum funcionário encontrado.'));
        return;
      }
      for (const employee of data.employees) list.append(employeeRow(employee, load));
    } catch (err) {
      clear(list);
      list.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  newButton.addEventListener('click', () => employeeModal({ onSaved: load }));
  let timer = null;
  searchInput.addEventListener('input', () => {
    globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(load, 250);
  });
  includeInactive.addEventListener('change', load);

  container.append(
    el('div', { class: 'panel__head' }, [
      el('h2', { class: 'panel__title', text: 'Funcionários' }),
      newButton,
    ]),
    el('div', { class: 'card searchbar' }, [
      field({ label: 'Pesquisar', control: searchInput, forId: 'busca-funcionario' }),
      el('label', { class: 'check' }, [includeInactive, el('span', { text: 'Incluir desativados' })]),
    ]),
    list,
  );

  load();
  return { reload: load };
}

function employeeRow(employee, reload) {
  const actions = el('div', { class: 'row-item__actions' });

  actions.append(el('button', {
    class: 'btn btn--outline btn--sm',
    type: 'button',
    text: 'Editar',
    onClick: () => employeeModal({ employee, onSaved: reload }),
  }));

  actions.append(el('button', {
    class: 'btn btn--outline btn--sm',
    type: 'button',
    text: 'Tarefas',
    onClick: async () => {
      openModal({
        title: `Tarefas de ${employee.name}`,
        body: await employeeTasksBody(employee),
        size: 'wide',
      });
    },
  }));

  actions.append(el('button', {
    class: 'btn btn--outline btn--sm',
    type: 'button',
    text: employee.active ? 'Desativar' : 'Ativar',
    onClick: async () => {
      try {
        await api.updateEmployee(employee.id, { active: !employee.active });
        toast(employee.active ? 'Funcionário desativado.' : 'Funcionário ativado.', 'ok');
        reload();
      } catch (err) {
        toast(errorMessage(err), 'error');
      }
    },
  }));

  actions.append(el('button', {
    class: 'btn btn--danger btn--sm',
    type: 'button',
    text: 'Excluir',
    onClick: async () => {
      const ok = await confirmDialog({
        title: 'Excluir funcionário',
        message: `Excluir "${employee.name}"? Só é possível quando não há tarefas atribuídas no histórico. Caso contrário, use Desativar.`,
        confirmLabel: 'Excluir',
        danger: true,
      });
      if (!ok) return;
      try {
        await api.deleteEmployee(employee.id);
        toast('Funcionário excluído.', 'ok');
        reload();
      } catch (err) {
        toast(errorMessage(err), 'error');
        if (err instanceof ApiError && err.status === 409) reload();
      }
    },
  }));

  return el('div', { class: 'row-item' }, [
    el('div', { class: 'row-item__main' }, [
      el('span', { class: 'row-item__dot', style: { background: employee.color } }),
      el('div', {}, [
        el('div', { class: 'row-item__title', text: employee.name }),
        el('div', { class: 'row-item__meta' }, [
          el('span', { text: `#${employee.id} • cor ${employee.color}` }),
          employee.notes ? el('span', { text: employee.notes }) : null,
        ]),
      ]),
      el('span', { class: `badge ${employee.active ? 'badge--on' : 'badge--off'}`, text: employee.active ? 'Ativo' : 'Desativado' }),
    ]),
    actions,
  ]);
}

async function employeeTasksBody(employee) {
  const box = el('div', { class: 'grid' }, [spinner()]);
  try {
    const data = await api.employeeTasks(employee.id, {});
    clear(box);
    if (data.tasks.length === 0) {
      box.append(emptyState('Nenhuma tarefa atribuída.'));
      return box;
    }
    box.append(el('p', { class: 'muted', text: `${data.tasks.length} tarefa(s) atribuída(s) a ${employee.name}.` }));
    for (const task of data.tasks) {
      box.append(el('div', { class: 'row-item' }, [
        el('div', { class: 'row-item__title', text: task.title }),
        el('div', { class: 'row-item__meta', text: `${dates.formatMedium(task.date)} • ${task.start_time}–${task.end_time}${task.location ? ` • ${task.location}` : ''}` }),
        el('div', { class: 'task-card__people' }, (task.employees || []).map((person) => personChip(person))),
      ]));
    }
  } catch (err) {
    clear(box);
    box.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
  }
  return box;
}

function employeeModal({ employee = null, onSaved } = {}) {
  const nameInput = el('input', { class: 'input', id: 'emp-nome', type: 'text', maxlength: 100, required: true, value: employee?.name || '' });
  const colorInput = el('input', { class: 'input', id: 'emp-cor', type: 'color', value: employee?.color || PALETTE[0] });
  const notesInput = el('textarea', { class: 'input', id: 'emp-notas', maxlength: 500 }, []);
  notesInput.value = employee?.notes || '';
  const activeInput = el('input', { type: 'checkbox', id: 'emp-ativo', checked: employee ? employee.active : true });
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: employee ? 'Salvar alterações' : 'Cadastrar' });

  const swatches = el('div', { class: 'chips' }, PALETTE.map((color) => el('button', {
    class: 'chip',
    type: 'button',
    'aria-label': `Usar a cor ${color}`,
    onClick: () => { colorInput.value = color; },
  }, [el('span', { class: 'chip__dot', style: { background: color } })])));

  const form = el('form', { class: 'grid', novalidate: true }, [
    field({ label: 'Nome completo', control: nameInput, forId: 'emp-nome' }),
    field({ label: 'Cor de identificação', control: colorInput, forId: 'emp-cor', hint: 'Usada no calendário público para identificar as tarefas.' }),
    swatches,
    field({ label: 'Observações internas (opcional)', control: notesInput, forId: 'emp-notas', hint: 'Não aparecem na agenda pública.' }),
    el('label', { class: 'check' }, [activeInput, el('span', { text: 'Funcionário ativo' })]),
    errorBox,
    el('div', { class: 'modal__foot' }, [
      el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
      submit,
    ]),
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    submit.disabled = true;
    const payload = {
      name: nameInput.value.trim(),
      color: colorInput.value,
      notes: notesInput.value,
      active: activeInput.checked,
    };
    try {
      if (employee) await api.updateEmployee(employee.id, payload);
      else await api.createEmployee(payload);
      toast(employee ? 'Funcionário atualizado.' : 'Funcionário cadastrado.', 'ok');
      closeModal();
      onSaved?.();
    } catch (err) {
      errorBox.textContent = errorMessage(err);
      errorBox.hidden = false;
      submit.disabled = false;
    }
  });

  openModal({ title: employee ? `Editar ${employee.name}` : 'Novo funcionário', body: form });
}

/* ---------------------------------------------------------------- tarefas */

export function renderTasks(container, { onRequireAuth } = {}) {
  clear(container);
  const today = dates.todayISO();
  const fromInput = el('input', { class: 'input', id: 'task-from', type: 'date', value: dates.addDays(today, -7) });
  const toInput = el('input', { class: 'input', id: 'task-to', type: 'date', value: dates.addDays(today, 60) });
  const employeeSelect = el('select', { class: 'input', id: 'task-employee' }, [el('option', { value: '', text: 'Todos os funcionários' })]);
  const list = el('div', { class: 'list' });
  const newButton = el('button', { class: 'btn btn--primary', type: 'button', text: '+ Nova tarefa' });
  let employees = [];

  async function loadEmployees() {
    try {
      const data = await api.listEmployees({ include_inactive: true });
      employees = data.employees;
      clear(employeeSelect);
      employeeSelect.append(el('option', { value: '', text: 'Todos os funcionários' }));
      for (const employee of employees) {
        employeeSelect.append(el('option', { value: String(employee.id), text: employee.name }));
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function load() {
    clear(list);
    list.append(spinner());
    try {
      const data = await api.listTasks({
        from: fromInput.value,
        to: toInput.value,
        employee_id: employeeSelect.value || null,
        service_kind: kindSelect.value || null,
        status: statusSelect.value || null,
        expand: expandCheck.checked ? 'series' : null,
      });
      clear(list);
      if (data.tasks.length === 0) {
        list.append(emptyState('Nenhum agendamento no período.'));
        return;
      }
      for (const task of data.tasks) list.append(taskRow(task, load));
    } catch (err) {
      clear(list);
      list.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  newButton.addEventListener('click', async () => {
    if (employees.length === 0) await loadEmployees();
    taskModal({ employees, onSaved: load });
  });
  newButton.textContent = '+ Novo agendamento';
  fromInput.addEventListener('change', load);
  toInput.addEventListener('change', load);
  employeeSelect.addEventListener('change', load);

  const kindSelect = el('select', { class: 'input', id: 'task-kind-filter' }, [
    el('option', { value: '', text: 'Todos os tipos' }),
    el('option', { value: 'fixo', text: 'Serviços fixos' }),
    el('option', { value: 'extra', text: 'Serviços extras' }),
  ]);
  const statusSelect = el('select', { class: 'input', id: 'task-status-filter' }, [
    el('option', { value: '', text: 'Todas as situações' }),
    el('option', { value: 'confirmado', text: 'Confirmados' }),
    el('option', { value: 'pendente', text: 'Pendentes' }),
    el('option', { value: 'cancelado', text: 'Cancelados' }),
  ]);
  const expandCheck = el('input', { type: 'checkbox', id: 'task-expand-series' });
  kindSelect.addEventListener('change', load);
  statusSelect.addEventListener('change', load);
  expandCheck.addEventListener('change', load);

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Agendamentos' }), newButton]),
    el('div', { class: 'card searchbar' }, [
      field({ label: 'De', control: fromInput, forId: 'task-from' }),
      field({ label: 'Até', control: toInput, forId: 'task-to' }),
      field({ label: 'Funcionário', control: employeeSelect, forId: 'task-employee' }),
      field({ label: 'Tipo', control: kindSelect, forId: 'task-kind-filter' }),
      field({ label: 'Situação', control: statusSelect, forId: 'task-status-filter' }),
      el('label', { class: 'check' }, [expandCheck, el('span', { text: 'Expandir recorrências confirmadas no período' })]),
    ]),
    list,
  );

  loadEmployees().then(load);
  return { reload: load };
}

function taskRow(task, reload) {
  const clients = task.clients || [];
  return el('div', { class: `row-item row-item--${task.service_kind || 'extra'}${task.protected_date ? ' row-item--protected' : ''}`, 'data-kind': task.service_kind || 'extra', 'data-protected': task.protected_date ? 'true' : 'false' }, [
    el('div', { class: 'row-item__main' }, [
      el('span', { class: 'row-item__dot', style: { background: task.employees?.[0]?.color || (task.service_kind === 'fixo' ? '#0ea5e9' : '#f97316') } }),
      el('div', {}, [
        el('div', { class: 'row-item__title' }, [
          task.protected_date ? el('span', { class: 'lock', 'aria-hidden': 'true', title: 'Data protegida', text: '🔒' }) : null,
          el('span', { text: task.title }),
          task.occurrence ? el('span', { class: 'badge badge--occurrence', text: `Recorrência (origem ${dates.formatMedium(task.anchor_date)})` }) : null,
        ]),
        el('div', { class: 'row-item__meta' }, [
          el('span', { text: `${dates.formatMedium(task.date)} • ${task.start_time && task.end_time ? `${task.start_time}–${task.end_time}` : 'horário a confirmar'}` }),
          clients.length ? el('span', { text: `Cliente(s): ${clients.map((c) => c.name).join(', ')}` }) : null,
          el('span', { text: task.location ? `${task.location_public ? '' : '(privado) '}${task.location}` : 'Endereço não informado' }),
          task.recurrence ? el('span', { text: `Recorrência: ${task.recurrence}${task.recurrence_confirmed ? ' (confirmada)' : ' (a confirmar)'}` }) : null,
          task.description ? el('span', { text: task.description }) : null,
          task.notes ? el('span', { text: `Observações: ${task.notes}` }) : null,
          (task.pending_confirmations || []).length ? el('span', { class: 'pending-note', text: `Pendente de confirmação: ${task.pending_confirmations.join(', ')}` }) : null,
        ]),
      ]),
      el('div', { class: 'row-item__badges' }, [
        kindBadge(task.service_kind),
        protectedBadge(task),
        pendingBadge(task),
        task.status && task.status !== 'confirmado' ? el('span', { class: 'badge badge--pending', text: task.status }) : null,
        el('span', { class: `badge ${task.location_public ? 'badge--on' : 'badge--off'}`, text: task.location_public ? 'Local público' : 'Local privado' }),
        el('span', { class: `badge ${task.title_public === false ? 'badge--off' : 'badge--on'}`, text: task.title_public === false ? 'Título privado' : 'Título público' }),
      ]),
    ]),
    el('div', { class: 'task-card__people' }, (task.employees || []).length
      ? (task.employees || []).map((person) => personChip(person))
      : [el('span', { class: 'muted', text: 'Responsáveis a confirmar' })]),
    el('div', { class: 'row-item__actions' }, [
      el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Editar', onClick: () => taskModal({ task, onSaved: reload }) }),
      task.occurrence
        ? null
        : el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Reprogramar', onClick: () => rescheduleModal({ task, onSaved: reload }) }),
      el('button', {
        class: 'btn btn--danger btn--sm',
        type: 'button',
        text: 'Eliminar',
        onClick: async () => {
          const ok = await confirmDialog({
            title: task.protected_date ? '🔒 Eliminar data protegida' : 'Eliminar agendamento',
            message: task.protected_date
              ? `"${task.title}" (${dates.formatMedium(task.date)}) é um compromisso fixo protegido. Eliminar exige registrar o motivo da exceção.`
              : `Eliminar "${task.title}" de ${dates.formatMedium(task.date)}? Esta ação remove também as atribuições.`,
            confirmLabel: 'Eliminar',
            danger: true,
          });
          if (!ok) return;
          try {
            if (task.protected_date) {
              const reason = await promptReason({
                title: 'Motivo da exceção',
                message: '🔒 Data protegida: registre por que este compromisso fixo está sendo excluído. O motivo fica na trilha de auditoria.',
              });
              if (!reason) return;
              await api.deleteTask(task.id, { confirm_unlock: true, unlock_reason: reason });
            } else {
              await api.deleteTask(task.id);
            }
            toast('Agendamento eliminado.', 'ok');
            reload();
          } catch (err) {
            if (err instanceof ApiError && err.status === 423) {
              toast('Data protegida: confirme o motivo da exceção para eliminar.', 'error');
              return;
            }
            toast(errorMessage(err), 'error');
          }
        },
      }),
    ]),
  ]);
}

/** Pede um motivo auditável (usado para exceções em datas protegidas). */
function promptReason({ title, message, label = 'Motivo', confirmLabel = 'Confirmar' }) {
  return new Promise((resolve) => {
    const input = el('input', { class: 'input', id: 'prompt-reason', type: 'text', maxlength: 300 });
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, text: 'Informe um motivo com pelo menos 3 caracteres.' });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    openModal({
      title,
      body: el('div', { class: 'grid' }, [
        el('p', { text: message }),
        field({ label, control: input, forId: 'prompt-reason' }),
        errorBox,
      ]),
      footer: [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: () => finish(null) }),
        el('button', {
          class: 'btn btn--danger-solid',
          type: 'button',
          text: confirmLabel,
          onClick: () => {
            const value = input.value.trim();
            if (value.length < 3) {
              errorBox.hidden = false;
              input.focus();
              return;
            }
            finish(value);
          },
        }),
      ],
      onClose: () => finish(null),
    });
    input.focus();
  });
}

async function loadClientsSafe() {
  try {
    const data = await api.listClients({ include_inactive: false });
    return data.clients || [];
  } catch (_) {
    return [];
  }
}

function kindBadge(kind) {
  return el('span', { class: `badge badge--${kind === 'fixo' ? 'fixo' : 'extra'}`, 'data-kind': kind || 'extra', text: kind === 'fixo' ? 'Fixo' : 'Extra' });
}

function protectedBadge(task) {
  if (!task?.protected_date) return null;
  return el('span', { class: 'badge badge--protected', 'data-protected': 'true', title: task.protected_reason || 'Data protegida' }, [
    el('span', { 'aria-hidden': 'true', text: '🔒' }),
    el('span', { text: 'Protegida' }),
  ]);
}

function pendingBadge(task) {
  if (task?.time_confirmed && task?.start_time) return null;
  return el('span', { class: 'badge badge--pending', 'data-pending': 'horario', text: 'Horário a confirmar' });
}

async function loadEmployeesSafe() {
  try {
    const data = await api.listEmployees({ include_inactive: true });
    return data.employees;
  } catch (_) {
    return [];
  }
}

function employeePicker(employees, selectedIds) {
  const chosen = new Set(selectedIds.map(Number));
  const box = el('div', { class: 'chips', role: 'group', 'aria-label': 'Funcionários responsáveis' });

  function repaint() {
    clear(box);
    for (const employee of employees) {
      const active = chosen.has(employee.id);
      box.append(el('button', {
        class: `chip${active ? ' is-active' : ''}${employee.active ? '' : ' chip--off'}`,
        type: 'button',
        'aria-pressed': String(active),
        onClick: () => {
          if (active) chosen.delete(employee.id);
          else chosen.add(employee.id);
          repaint();
        },
      }, [
        el('span', { class: 'chip__dot', style: { background: employee.color } }),
        el('span', { text: employee.name }),
        employee.active ? null : el('span', { text: '(desativado)' }),
      ]));
    }
    if (employees.length === 0) box.append(el('span', { class: 'muted', text: 'Cadastre funcionários antes de criar tarefas.' }));
  }

  repaint();
  return { node: box, selected: () => [...chosen] };
}

function conflictBox() {
  const box = el('div', { class: 'grid', hidden: true });
  return {
    node: box,
    show(conflicts) {
      clear(box);
      box.append(el('p', { class: 'alert alert--warn' }, [
        el('strong', { text: 'Conflito de horário detectado. ' }),
        'Um ou mais funcionários já possuem tarefa neste intervalo:',
      ]));
      for (const conflict of conflicts) {
        box.append(el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__title', text: `${conflict.start_time}–${conflict.end_time} • ${conflict.title}` }),
          el('div', { class: 'task-card__people' }, (conflict.employees || []).map((person) => personChip(person))),
        ]));
      }
      box.hidden = false;
    },
    hide() {
      clear(box);
      box.hidden = true;
    },
  };
}

function taskModal({ task = null, employees = null, onSaved } = {}) {
  const build = async () => {
    const list = employees || (await loadEmployeesSafe());
    const titleInput = el('input', { class: 'input', id: 'task-titulo', type: 'text', maxlength: 200, required: true, value: task?.title || '' });
    const descInput = el('textarea', { class: 'input', id: 'task-descricao', maxlength: 2000 }, []);
    descInput.value = task?.description || '';
    const locInput = el('input', { class: 'input', id: 'task-local', type: 'text', maxlength: 200, value: task?.location || '' });
    const locPublic = el('input', { type: 'checkbox', id: 'task-local-publico', checked: Boolean(task?.location_public) });
    const dateInput = el('input', { class: 'input', id: 'task-data', type: 'date', required: true, value: task?.date || dates.todayISO() });
    const startInput = el('input', { class: 'input', id: 'task-inicio', type: 'time', value: task?.start_time || '' });
    const endInput = el('input', { class: 'input', id: 'task-fim', type: 'time', value: task?.end_time || '' });
    const hasTimes = task ? Boolean(task.time_confirmed && task.start_time) : true;
    const timeKnown = el('input', { type: 'checkbox', id: 'task-horario-confirmado', checked: hasTimes });

    /* --- tipo de serviço, cliente, proteção de data e recorrência --- */
    const kindSelect = el('select', { class: 'input', id: 'task-tipo' }, [
      el('option', { value: 'extra', text: 'Serviço extra (pontual) — laranja' }),
      el('option', { value: 'fixo', text: 'Serviço fixo (cliente recorrente) — azul' }),
    ]);
    kindSelect.value = task?.service_kind || 'extra';

    const statusSelect = el('select', { class: 'input', id: 'task-status' }, [
      el('option', { value: 'confirmado', text: 'Confirmado' }),
      el('option', { value: 'pendente', text: 'Pendente' }),
      el('option', { value: 'cancelado', text: 'Cancelado' }),
    ]);
    statusSelect.value = task?.status || 'confirmado';

    const clients = await loadClientsSafe();
    const clientSelect = el('select', { class: 'input', id: 'task-cliente' }, [
      el('option', { value: '', text: clients.length ? 'Sem cliente vinculado' : 'Nenhum cliente cadastrado' }),
      ...clients.map((client) => el('option', { value: String(client.id), text: `${client.name} (${client.kind})` })),
    ]);
    clientSelect.value = task?.client_id ? String(task.client_id) : (task?.clients?.[0] ? String(task.clients[0].id) : '');

    const titlePublic = el('input', { type: 'checkbox', id: 'task-titulo-publico', checked: task ? task.title_public !== false : true });
    const protectedCheck = el('input', { type: 'checkbox', id: 'task-protegida', checked: Boolean(task?.protected_date) });
    const protectedReason = el('input', { class: 'input', id: 'task-protegida-motivo', type: 'text', maxlength: 300, value: task?.protected_reason || '' });
    const recurrenceSelect = el('select', { class: 'input', id: 'task-recorrencia' }, [
      el('option', { value: '', text: 'Sem recorrência / não informada' }),
      el('option', { value: 'daily', text: 'Diária' }),
      el('option', { value: 'weekly', text: 'Semanal' }),
      el('option', { value: 'biweekly', text: 'Quinzenal' }),
      el('option', { value: 'monthly', text: 'Mensal' }),
      el('option', { value: 'annual', text: 'Anual' }),
    ]);
    recurrenceSelect.value = task?.recurrence || '';
    const recurrenceConfirmed = el('input', { type: 'checkbox', id: 'task-recorrencia-confirmada', checked: Boolean(task?.recurrence_confirmed) });
    const recurrenceNote = el('input', { class: 'input', id: 'task-recorrencia-nota', type: 'text', maxlength: 500, value: task?.recurrence_note || '' });
    const unlockBox = el('div', { class: 'alert alert--warn', hidden: true }, [
      el('p', { text: '🔒 Esta data está protegida. Para alterar é preciso registrar o motivo da exceção.' }),
      field({
        label: 'Motivo do desbloqueio',
        forId: 'task-unlock-reason',
        control: el('input', { class: 'input', id: 'task-unlock-reason', type: 'text', maxlength: 300, placeholder: 'Ex.: cliente pediu para adiar' }),
      }),
    ]);
    const unlockReasonInput = unlockBox.querySelector('#task-unlock-reason');
    // Si el agendamento YA está protegido, el motivo se pide desde el principio:
    // cualquier cambio de agenda exige confirm_unlock (423 si falta).
    let unlockRequested = Boolean(task?.protected_date);
    if (unlockRequested) {
      unlockBox.hidden = false;
      unlockBox.querySelector('p').textContent =
        '🔒 Data protegida: qualquer alteração de agenda será registrada como exceção, com o motivo abaixo.';
    }

    function syncTimeInputs() {
      const enabled = timeKnown.checked;
      startInput.disabled = !enabled;
      endInput.disabled = !enabled;
      if (!enabled) {
        startInput.value = '';
        endInput.value = '';
      } else if (!startInput.value) {
        startInput.value = '08:00';
        endInput.value = '10:00';
      }
    }
    timeKnown.addEventListener('change', syncTimeInputs);
    syncTimeInputs();
    const notesInput = el('textarea', { class: 'input', id: 'task-notas', maxlength: 2000 }, []);
    notesInput.value = task?.notes || '';
    const picker = employeePicker(list, task?.employees?.map((e) => e.id) || []);
    const conflicts = conflictBox();
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: task ? 'Salvar alterações' : 'Criar tarefa' });
    const overrideButton = el('button', { class: 'btn btn--danger', type: 'button', text: 'Salvar mesmo assim', hidden: true });

    function payload(ignoreConflicts = false) {
      const confirmed = timeKnown.checked && startInput.value && endInput.value;
      const body = {
        title: titleInput.value.trim(),
        description: descInput.value,
        location: locInput.value.trim(),
        location_public: locPublic.checked,
        title_public: titlePublic.checked,
        notes: notesInput.value,
        date: dateInput.value,
        start_time: confirmed ? startInput.value : null,
        end_time: confirmed ? endInput.value : null,
        time_confirmed: Boolean(confirmed),
        service_kind: kindSelect.value,
        status: statusSelect.value,
        client_id: clientSelect.value ? Number(clientSelect.value) : null,
        protected_date: protectedCheck.checked,
        protected_reason: protectedReason.value.trim(),
        recurrence: recurrenceSelect.value || null,
        recurrence_confirmed: recurrenceConfirmed.checked,
        recurrence_note: recurrenceNote.value.trim(),
        employee_ids: picker.selected(),
        ignore_conflicts: ignoreConflicts,
      };
      if (unlockRequested) {
        body.confirm_unlock = true;
        body.unlock_reason = unlockReasonInput.value.trim();
      }
      return body;
    }

    async function save(ignoreConflicts) {
      errorBox.hidden = true;
      conflicts.hide();
      overrideButton.hidden = true;
      submit.disabled = true;
      try {
        if (task) await api.updateTask(task.id, payload(ignoreConflicts));
        else await api.createTask(payload(ignoreConflicts));
        toast(task ? 'Tarefa atualizada.' : 'Tarefa criada.', 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.details?.conflicts) {
          conflicts.show(err.details.conflicts);
          overrideButton.hidden = false;
          errorBox.textContent = 'Revise os horários ou confirme a sobreposição.';
          errorBox.hidden = false;
        } else if (err instanceof ApiError && err.status === 423 && err.details?.protected_date) {
          // Data protegida: exige confirmação explícita com motivo auditável.
          unlockBox.hidden = false;
          unlockRequested = true;
          errorBox.textContent = `${err.message} Registre o motivo abaixo e salve novamente.`;
          errorBox.hidden = false;
          unlockReasonInput.focus();
        } else {
          unlockBox.hidden = true;
          errorBox.textContent = errorMessage(err);
          errorBox.hidden = false;
        }
        submit.disabled = false;
      }
    }

    overrideButton.addEventListener('click', () => save(true));

    const form = el('form', { class: 'grid', novalidate: true }, [
      field({ label: 'Título', control: titleInput, forId: 'task-titulo' }),
      field({ label: 'Descrição', control: descInput, forId: 'task-descricao', hint: 'Visível apenas no painel administrativo.' }),
      field({ label: 'Local', control: locInput, forId: 'task-local', hint: 'Endereços privados não aparecem na agenda pública.' }),
      el('label', { class: 'check' }, [locPublic, el('span', { text: 'Exibir o local na agenda pública' })]),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Tipo de serviço', control: kindSelect, forId: 'task-tipo' }),
        field({ label: 'Situação', control: statusSelect, forId: 'task-status' }),
        field({ label: 'Cliente', control: clientSelect, forId: 'task-cliente', hint: 'O nome do cliente nunca aparece na agenda pública.' }),
        field({ label: 'Data', control: dateInput, forId: 'task-data' }),
        field({ label: 'Horário inicial', control: startInput, forId: 'task-inicio' }),
        field({ label: 'Horário final', control: endInput, forId: 'task-fim' }),
      ]),
      el('label', { class: 'check' }, [timeKnown, el('span', { text: 'Horário confirmado (desmarque se ainda falta combinar o horário)' })]),
      el('label', { class: 'check' }, [titlePublic, el('span', { text: 'Exibir o título na agenda pública' })]),
      el('label', { class: 'check' }, [protectedCheck, el('span', { text: '🔒 Data protegida (compromisso fixo: alterar exige confirmação)' })]),
      field({ label: 'Motivo da proteção', control: protectedReason, forId: 'task-protegida-motivo' }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Recorrência', control: recurrenceSelect, forId: 'task-recorrencia', hint: 'Só se repete no calendário quando a frequência estiver confirmada.' }),
        field({ label: 'Observação da recorrência', control: recurrenceNote, forId: 'task-recorrencia-nota' }),
      ]),
      el('label', { class: 'check' }, [recurrenceConfirmed, el('span', { text: 'Frequência confirmada pelo proprietário' })]),
      field({ label: 'Funcionários responsáveis', control: picker.node, hint: 'Selecione um ou mais. Conflitos de horário são detectados automaticamente. Sem horário confirmado, pode ficar vazio.' }),
      unlockBox,
      field({ label: 'Observações', control: notesInput, forId: 'task-notas', hint: 'Internas: nunca expostas na agenda pública.' }),
      conflicts.node,
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        overrideButton,
        submit,
      ]),
    ]);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      save(false);
    });

    openModal({ title: task ? `Editar agendamento #${task.id}` : 'Novo agendamento', body: form, size: 'wide' });
  };

  build();
}

function rescheduleModal({ task, onSaved }) {
  const dateInput = el('input', { class: 'input', id: 're-data', type: 'date', required: true, value: task.date });
  const startInput = el('input', { class: 'input', id: 're-inicio', type: 'time', required: true, value: task.start_time });
  const endInput = el('input', { class: 'input', id: 're-fim', type: 'time', required: true, value: task.end_time });
  const conflicts = conflictBox();
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Reprogramar' });
  const overrideButton = el('button', { class: 'btn btn--danger', type: 'button', text: 'Reprogramar mesmo assim', hidden: true });

  async function save(ignoreConflicts) {
    errorBox.hidden = true;
    conflicts.hide();
    overrideButton.hidden = true;
    submit.disabled = true;
    try {
      await api.rescheduleTask(task.id, {
        date: dateInput.value,
        start_time: startInput.value,
        end_time: endInput.value,
        ignore_conflicts: ignoreConflicts,
      });
      toast('Tarefa reprogramada.', 'ok');
      closeModal();
      onSaved?.();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.details?.conflicts) {
        conflicts.show(err.details.conflicts);
        overrideButton.hidden = false;
      } else {
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
      }
      submit.disabled = false;
    }
  }

  overrideButton.addEventListener('click', () => save(true));

  const form = el('form', { class: 'grid', novalidate: true }, [
    el('p', { class: 'muted', text: `Alterar data e horário de "${task.title}".` }),
    field({ label: 'Nova data', control: dateInput, forId: 're-data' }),
    field({ label: 'Novo horário inicial', control: startInput, forId: 're-inicio' }),
    field({ label: 'Novo horário final', control: endInput, forId: 're-fim' }),
    conflicts.node,
    errorBox,
    el('div', { class: 'modal__foot' }, [
      el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
      overrideButton,
      submit,
    ]),
  ]);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    save(false);
  });

  openModal({ title: 'Reprogramar tarefa', body: form });
}

/* ------------------------------------------------- calendário administativo */

export function renderAdminCalendar(container, { onRequireAuth } = {}) {
  clear(container);
  let mode = 'month';
  let date = dates.todayISO();
  const canvas = el('div', { class: 'calendar' });

  const prev = el('button', { class: 'btn btn--outline btn--icon', type: 'button', 'aria-label': 'Anterior', text: '‹' });
  const next = el('button', { class: 'btn btn--outline btn--icon', type: 'button', 'aria-label': 'Seguinte', text: '›' });
  const todayBtn = el('button', { class: 'btn btn--primary', type: 'button', text: 'Hoje' });
  const label = el('p', { class: 'toolbar__period', text: '' });
  const seg = el('div', { class: 'seg', role: 'group' }, ['day', 'week', 'month'].map((value) => el('button', {
    class: `seg__btn${value === mode ? ' is-active' : ''}`,
    type: 'button',
    dataset: { view: value },
    text: value === 'day' ? 'Dia' : value === 'week' ? 'Semana' : 'Mês',
    onClick: () => {
      mode = value;
      for (const button of seg.querySelectorAll('.seg__btn')) {
        button.classList.toggle('is-active', button.dataset.view === mode);
      }
      load();
    },
  })));

  prev.addEventListener('click', () => { date = shiftDate(mode, date, -1); load(); });
  next.addEventListener('click', () => { date = shiftDate(mode, date, 1); load(); });
  todayBtn.addEventListener('click', () => { date = dates.todayISO(); load(); });

  async function load() {
    label.textContent = periodLabel(mode, date);
    clear(canvas);
    canvas.append(spinner());
    const range = rangeFor(mode, date);
    try {
      const data = await api.listTasks({ from: range.from, to: range.to });
      renderCalendar(canvas, {
        mode,
        date,
        tasks: data.tasks,
        privileged: true,
        onSelect: (task) => taskModal({ task, employees: null, onSaved: load }),
        onPickDay: (day) => { date = day; mode = 'day'; for (const button of seg.querySelectorAll('.seg__btn')) button.classList.toggle('is-active', button.dataset.view === 'day'); load(); },
      });
    } catch (err) {
      clear(canvas);
      canvas.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Calendário administrativo' })]),
    el('div', { class: 'toolbar' }, [
      el('div', { class: 'toolbar__row' }, [todayBtn, seg]),
      el('div', { class: 'toolbar__row' }, [prev, next, label]),
    ]),
    canvas,
  );

  load();
  return { reload: load };
}

/* ------------------------------------------------------------------- sair */

export async function handleLogout({ onLoggedOut }) {
  const ok = await confirmDialog({
    title: 'Sair do painel',
    message: 'Encerrar a sessão administrativa? A agenda pública continua disponível.',
    confirmLabel: 'Sair',
    danger: true,
  });
  if (!ok) return;
  await doLogout();
  toast('Sessão encerrada.', 'ok');
  onLoggedOut?.();
}

/* --------------------------------------------------------------- clientes */

export function renderClients(container, { onRequireAuth } = {}) {
  clear(container);
  const searchInput = el('input', { class: 'input', id: 'client-search', type: 'search', placeholder: 'Pesquisar cliente…' });
  const kindSelect = el('select', { class: 'input', id: 'client-kind' }, [
    el('option', { value: '', text: 'Todos' }),
    el('option', { value: 'fixo', text: 'Clientes fixos' }),
    el('option', { value: 'extra', text: 'Clientes extras' }),
  ]);
  const includeInactive = el('input', { type: 'checkbox', id: 'client-inactive' });
  const list = el('div', { class: 'list' });
  const newButton = el('button', { class: 'btn btn--primary', type: 'button', text: '+ Novo cliente' });

  async function load() {
    clear(list);
    list.append(spinner());
    try {
      const data = await api.listClients({
        search: searchInput.value.trim(),
        kind: kindSelect.value || null,
        include_inactive: includeInactive.checked,
      });
      clear(list);
      if (data.clients.length === 0) {
        list.append(emptyState('Nenhum cliente encontrado. Cadastre os clientes fixos e extras.'));
        return;
      }
      for (const client of data.clients) list.append(clientRow(client, load));
    } catch (err) {
      clear(list);
      list.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  newButton.addEventListener('click', () => clientModal({ onSaved: load }));
  let timer = null;
  searchInput.addEventListener('input', () => {
    globalThis.clearTimeout(timer);
    timer = globalThis.setTimeout(load, 250);
  });
  kindSelect.addEventListener('change', load);
  includeInactive.addEventListener('change', load);

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Clientes' }), newButton]),
    el('p', { class: 'muted', text: 'Clientes fixos aparecem em azul no calendário; extras em laranja. Contato, endereço e observações são privados: nunca vão para a agenda pública.' }),
    el('div', { class: 'card searchbar' }, [
      field({ label: 'Pesquisar', control: searchInput, forId: 'client-search' }),
      field({ label: 'Tipo', control: kindSelect, forId: 'client-kind' }),
      el('label', { class: 'check' }, [includeInactive, el('span', { text: 'Incluir desativados' })]),
    ]),
    list,
  );

  load();
  return { reload: load };
}

function clientRow(client, reload) {
  return el('div', { class: `row-item row-item--${client.kind}${client.active ? '' : ' row-item--off'}`, 'data-kind': client.kind }, [
    el('div', { class: 'row-item__main' }, [
      el('span', { class: 'row-item__dot', style: { background: client.kind === 'fixo' ? '#0ea5e9' : '#f97316' } }),
      el('div', {}, [
        el('div', { class: 'row-item__title', text: client.name }),
        el('div', { class: 'row-item__meta' }, [
          el('span', { text: client.contact ? `Contato: ${client.contact}` : 'Contato não informado' }),
          el('span', { text: client.address ? `${client.address_public ? '' : '(privado) '}${client.address}` : 'Endereço não informado' }),
          el('span', { text: `${client.services_count || 0} serviço(s) · ${client.linked_services || 0} vínculo(s)` }),
          client.notes ? el('span', { text: `Observações: ${client.notes}` }) : null,
          client.confirmation_pending
            ? el('span', { class: 'pending-note', 'data-pending': 'cliente', text: `A confirmar: ${client.confirmation_pending}` })
            : null,
        ]),
      ]),
      el('div', { class: 'row-item__badges' }, [
        kindBadge(client.kind),
        el('span', { class: `badge ${client.active ? 'badge--on' : 'badge--off'}`, text: client.active ? 'Ativo' : 'Desativado' }),
        client.address_public ? el('span', { class: 'badge badge--on', text: 'Endereço público' }) : null,
      ]),
    ]),
    el('div', { class: 'row-item__actions' }, [
      el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Editar', onClick: () => clientModal({ client, onSaved: reload }) }),
      el('button', {
        class: 'btn btn--outline btn--sm',
        type: 'button',
        text: client.active ? 'Desativar' : 'Reativar',
        onClick: async () => {
          try {
            await api.updateClient(client.id, { active: !client.active });
            toast(client.active ? 'Cliente desativado (histórico preservado).' : 'Cliente reativado.', 'ok');
            reload();
          } catch (err) {
            toast(errorMessage(err), 'error');
          }
        },
      }),
      el('button', {
        class: 'btn btn--danger btn--sm',
        type: 'button',
        text: 'Eliminar',
        onClick: async () => {
          const ok = await confirmDialog({
            title: 'Eliminar cliente',
            message: `Eliminar "${client.name}"? Clientes com histórico não podem ser apagados: use Desativar para preservar os dados.`,
            confirmLabel: 'Eliminar',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.deleteClient(client.id);
            toast('Cliente eliminado.', 'ok');
            reload();
          } catch (err) {
            toast(errorMessage(err), 'error');
          }
        },
      }),
    ]),
  ]);
}

function clientModal({ client = null, onSaved } = {}) {
  const nameInput = el('input', { class: 'input', id: 'client-nome', type: 'text', maxlength: 200, required: true, value: client?.name || '' });
  const kindSelect = el('select', { class: 'input', id: 'client-tipo' }, [
    el('option', { value: 'fixo', text: 'Cliente fixo (recorrente)' }),
    el('option', { value: 'extra', text: 'Cliente extra (pontual)' }),
  ]);
  kindSelect.value = client?.kind || 'fixo';
  const contactInput = el('input', { class: 'input', id: 'client-contato', type: 'text', maxlength: 200, value: client?.contact || '' });
  const addressInput = el('input', { class: 'input', id: 'client-endereco', type: 'text', maxlength: 200, value: client?.address || '' });
  const addressPublic = el('input', { type: 'checkbox', id: 'client-endereco-publico', checked: Boolean(client?.address_public) });
  const notesInput = el('textarea', { class: 'input', id: 'client-notas', maxlength: 2000 }, []);
  notesInput.value = client?.notes || '';
  const pendingInput = el('input', { class: 'input', id: 'client-pendente', type: 'text', maxlength: 500, value: client?.confirmation_pending || '' });
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: client ? 'Salvar alterações' : 'Cadastrar cliente' });

  const form = el('form', { class: 'grid', novalidate: true }, [
    field({ label: 'Nome', control: nameInput, forId: 'client-nome' }),
    field({ label: 'Tipo', control: kindSelect, forId: 'client-tipo' }),
    field({ label: 'Contato', control: contactInput, forId: 'client-contato', hint: 'Privado: não aparece na agenda pública.' }),
    field({ label: 'Endereço', control: addressInput, forId: 'client-endereco', hint: 'Privado por padrão.' }),
    el('label', { class: 'check' }, [addressPublic, el('span', { text: 'Exibir o endereço na agenda pública' })]),
    field({ label: 'Observações', control: notesInput, forId: 'client-notas' }),
    field({ label: 'O que falta confirmar', control: pendingInput, forId: 'client-pendente', hint: 'Ex.: confirmar se são dois clientes ou um casal.' }),
    errorBox,
    el('div', { class: 'modal__foot' }, [
      el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
      submit,
    ]),
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    submit.disabled = true;
    const body = {
      name: nameInput.value.trim(),
      kind: kindSelect.value,
      contact: contactInput.value.trim(),
      address: addressInput.value.trim(),
      address_public: addressPublic.checked,
      notes: notesInput.value,
      confirmation_pending: pendingInput.value.trim(),
    };
    try {
      if (client) await api.updateClient(client.id, body);
      else await api.createClient(body);
      toast(client ? 'Cliente atualizado.' : 'Cliente cadastrado.', 'ok');
      closeModal();
      onSaved?.();
    } catch (err) {
      errorBox.textContent = errorMessage(err);
      errorBox.hidden = false;
      submit.disabled = false;
    }
  });

  openModal({ title: client ? `Editar cliente #${client.id}` : 'Novo cliente', body: form, size: 'wide' });
}

/* ------------------------------------------------------------- pendências */

const REQUEST_STATUS_LABELS = {
  novo: 'Nova',
  em_analise: 'Em análise',
  agendado: 'Agendada',
  recusado: 'Recusada',
  arquivado: 'Arquivada',
};

export function renderRequests(container, { onRequireAuth } = {}) {
  clear(container);
  const statusSelect = el('select', { class: 'input', id: 'request-status' }, [
    el('option', { value: '', text: 'Pendentes (não agendadas)' }),
    ...Object.entries(REQUEST_STATUS_LABELS).map(([value, label]) => el('option', { value, text: label })),
  ]);
  const list = el('div', { class: 'list' });
  const newButton = el('button', { class: 'btn btn--primary', type: 'button', text: '+ Nova solicitação' });

  async function load() {
    clear(list);
    list.append(spinner());
    try {
      const data = await api.listRequests({ status: statusSelect.value || null, include_scheduled: true });
      clear(list);
      if (data.requests.length === 0) {
        list.append(emptyState('Nenhuma solicitação pendente.'));
        return;
      }
      for (const item of data.requests) list.append(requestRow(item, load));
    } catch (err) {
      clear(list);
      list.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  newButton.addEventListener('click', () => requestModal({ onSaved: load }));
  statusSelect.addEventListener('change', load);

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Pendências' }), newButton]),
    el('p', { class: 'muted', text: 'Solicitações aparecem em amarelo. Use "Converter" para transformá-las em serviço agendado; o que ainda não se sabe fica marcado como pendente de confirmação.' }),
    el('div', { class: 'card searchbar' }, [
      field({ label: 'Situação', control: statusSelect, forId: 'request-status' }),
    ]),
    list,
  );

  load();
  return { reload: load };
}

function requestRow(item, reload) {
  const when = item.preferred_date
    ? `${dates.formatMedium(item.preferred_date)}${item.preferred_start ? ` • ${item.preferred_start}–${item.preferred_end}` : ' • horário a confirmar'}`
    : 'Sem data preferida';
  return el('div', { class: 'row-item row-item--pendente', 'data-status': item.status }, [
    el('div', { class: 'row-item__main' }, [
      el('span', { class: 'row-item__dot', style: { background: '#f59e0b' } }),
      el('div', {}, [
        el('div', { class: 'row-item__title', text: item.description || item.contact_name || `Solicitação #${item.id}` }),
        el('div', { class: 'row-item__meta' }, [
          el('span', { text: when }),
          item.client_name ? el('span', { text: `Cliente: ${item.client_name}` }) : null,
          item.contact_name ? el('span', { text: `Contato: ${item.contact_name}` }) : null,
          item.duration_minutes ? el('span', { text: `Duração estimada: ${item.duration_minutes} min` }) : null,
          item.notes ? el('span', { text: `Observações: ${item.notes}` }) : null,
          item.converted_task_id ? el('span', { text: `Convertida no agendamento #${item.converted_task_id}` }) : null,
        ]),
      ]),
      el('div', { class: 'row-item__badges' }, [
        el('span', { class: 'badge badge--pending', text: REQUEST_STATUS_LABELS[item.status] || item.status }),
        el('span', { class: `badge badge--priority-${item.priority}`, text: `Prioridade: ${item.priority}` }),
      ]),
    ]),
    el('div', { class: 'row-item__actions' }, [
      item.status === 'agendado'
        ? null
        : el('button', { class: 'btn btn--primary btn--sm', type: 'button', text: 'Converter', onClick: () => convertModal({ request: item, onSaved: reload }) }),
      el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Editar', onClick: () => requestModal({ request: item, onSaved: reload }) }),
      el('button', {
        class: 'btn btn--danger btn--sm',
        type: 'button',
        text: 'Eliminar',
        onClick: async () => {
          const ok = await confirmDialog({
            title: 'Eliminar solicitação',
            message: `Eliminar a solicitação #${item.id}?`,
            confirmLabel: 'Eliminar',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.deleteRequest(item.id);
            toast('Solicitação eliminada.', 'ok');
            reload();
          } catch (err) {
            toast(errorMessage(err), 'error');
          }
        },
      }),
    ]),
  ]);
}

function requestModal({ request = null, onSaved } = {}) {
  const build = async () => {
    const clients = await loadClientsSafe();
    const descInput = el('textarea', { class: 'input', id: 'request-descricao', maxlength: 2000 }, []);
    descInput.value = request?.description || '';
    const contactInput = el('input', { class: 'input', id: 'request-contato', type: 'text', maxlength: 200, value: request?.contact_name || '' });
    const clientSelect = el('select', { class: 'input', id: 'request-cliente' }, [
      el('option', { value: '', text: 'Sem cliente vinculado' }),
      ...clients.map((client) => el('option', { value: String(client.id), text: client.name })),
    ]);
    clientSelect.value = request?.client_id ? String(request.client_id) : '';
    const dateInput = el('input', { class: 'input', id: 'request-data', type: 'date', value: request?.preferred_date || '' });
    const startInput = el('input', { class: 'input', id: 'request-inicio', type: 'time', value: request?.preferred_start || '' });
    const endInput = el('input', { class: 'input', id: 'request-fim', type: 'time', value: request?.preferred_end || '' });
    const durationInput = el('input', { class: 'input', id: 'request-duracao', type: 'number', min: 15, max: 1440, step: 15, value: request?.duration_minutes || '' });
    const prioritySelect = el('select', { class: 'input', id: 'request-prioridade' }, ['baixa', 'normal', 'alta', 'urgente'].map((value) => el('option', { value, text: value })));
    prioritySelect.value = request?.priority || 'normal';
    const notesInput = el('textarea', { class: 'input', id: 'request-notas', maxlength: 2000 }, []);
    notesInput.value = request?.notes || '';
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: request ? 'Salvar alterações' : 'Registrar solicitação' });

    const form = el('form', { class: 'grid', novalidate: true }, [
      field({ label: 'Descrição do serviço pedido', control: descInput, forId: 'request-descricao' }),
      field({ label: 'Nome de contato', control: contactInput, forId: 'request-contato' }),
      field({ label: 'Cliente', control: clientSelect, forId: 'request-cliente' }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Data preferida', control: dateInput, forId: 'request-data', hint: 'Deixe em branco se ainda não foi combinada.' }),
        field({ label: 'Prioridade', control: prioritySelect, forId: 'request-prioridade' }),
        field({ label: 'Horário preferido (início)', control: startInput, forId: 'request-inicio' }),
        field({ label: 'Horário preferido (fim)', control: endInput, forId: 'request-fim' }),
        field({ label: 'Duração estimada (min)', control: durationInput, forId: 'request-duracao' }),
      ]),
      field({ label: 'Observações', control: notesInput, forId: 'request-notas' }),
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        submit,
      ]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      submit.disabled = true;
      const body = {
        description: descInput.value,
        contact_name: contactInput.value.trim(),
        client_id: clientSelect.value ? Number(clientSelect.value) : null,
        preferred_date: dateInput.value || null,
        preferred_start: startInput.value || null,
        preferred_end: endInput.value || null,
        duration_minutes: durationInput.value ? Number(durationInput.value) : null,
        priority: prioritySelect.value,
        notes: notesInput.value,
      };
      try {
        if (request) await api.updateRequest(request.id, body);
        else await api.createRequest(body);
        toast(request ? 'Solicitação atualizada.' : 'Solicitação registrada como pendência.', 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
        submit.disabled = false;
      }
    });

    openModal({ title: request ? `Editar solicitação #${request.id}` : 'Nova solicitação', body: form, size: 'wide' });
  };
  build();
}

function convertModal({ request, onSaved }) {
  const build = async () => {
    const [employees, clients] = await Promise.all([loadEmployeesSafe(), loadClientsSafe()]);
    const dateInput = el('input', { class: 'input', id: 'convert-data', type: 'date', required: true, value: request.preferred_date || dates.todayISO() });
    const startInput = el('input', { class: 'input', id: 'convert-inicio', type: 'time', value: request.preferred_start || '' });
    const endInput = el('input', { class: 'input', id: 'convert-fim', type: 'time', value: request.preferred_end || '' });
    const timeKnown = el('input', { type: 'checkbox', id: 'convert-horario', checked: Boolean(request.preferred_start && request.preferred_end) });
    const kindSelect = el('select', { class: 'input', id: 'convert-tipo' }, [
      el('option', { value: 'extra', text: 'Serviço extra (laranja)' }),
      el('option', { value: 'fixo', text: 'Serviço fixo (azul)' }),
    ]);
    const clientSelect = el('select', { class: 'input', id: 'convert-cliente' }, [
      el('option', { value: '', text: 'Sem cliente vinculado' }),
      ...clients.map((client) => el('option', { value: String(client.id), text: client.name })),
    ]);
    clientSelect.value = request.client_id ? String(request.client_id) : '';
    const protectedCheck = el('input', { type: 'checkbox', id: 'convert-protegida' });
    const picker = employeePicker(employees, []);
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Converter em agendamento' });

    function syncTimes() {
      startInput.disabled = !timeKnown.checked;
      endInput.disabled = !timeKnown.checked;
      if (!timeKnown.checked) {
        startInput.value = '';
        endInput.value = '';
      }
    }
    timeKnown.addEventListener('change', syncTimes);
    syncTimes();

    const form = el('form', { class: 'grid', novalidate: true }, [
      el('p', { class: 'muted', text: `Solicitação #${request.id}: ${request.description || request.contact_name || 'sem descrição'}` }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Data do serviço', control: dateInput, forId: 'convert-data' }),
        field({ label: 'Tipo de serviço', control: kindSelect, forId: 'convert-tipo' }),
        field({ label: 'Horário inicial', control: startInput, forId: 'convert-inicio' }),
        field({ label: 'Horário final', control: endInput, forId: 'convert-fim' }),
        field({ label: 'Cliente', control: clientSelect, forId: 'convert-cliente' }),
      ]),
      el('label', { class: 'check' }, [timeKnown, el('span', { text: 'Horário já combinado (senão o serviço fica com horário a confirmar)' })]),
      el('label', { class: 'check' }, [protectedCheck, el('span', { text: '🔒 Marcar como data protegida' })]),
      field({ label: 'Funcionários responsáveis', control: picker.node, hint: 'Obrigatórios quando o horário está confirmado.' }),
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        submit,
      ]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      submit.disabled = true;
      const confirmed = timeKnown.checked && startInput.value && endInput.value;
      try {
        const result = await api.convertRequest(request.id, {
          date: dateInput.value,
          start_time: confirmed ? startInput.value : null,
          end_time: confirmed ? endInput.value : null,
          employee_ids: picker.selected(),
          service_kind: kindSelect.value,
          client_id: clientSelect.value ? Number(clientSelect.value) : null,
          protected_date: protectedCheck.checked,
        });
        toast(`Solicitação convertida no agendamento #${result.task.id}.`, 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
        submit.disabled = false;
      }
    });

    openModal({ title: 'Converter pendência em agendamento', body: form, size: 'wide' });
  };
  build();
}

/* -------------------------------------------------------- disponibilidade */

export function renderAvailabilityAdmin(container, { onRequireAuth } = {}) {
  clear(container);
  const today = dates.todayISO();
  const gridContainer = el('div', { class: 'calendar' });
  const windowsList = el('div', { class: 'list' });
  const offsList = el('div', { class: 'list' });
  const prevButton = el('button', { class: 'btn btn--outline btn--icon', type: 'button', 'aria-label': 'Semana anterior', text: '‹' });
  const nextButton = el('button', { class: 'btn btn--outline btn--icon', type: 'button', 'aria-label': 'Semana seguinte', text: '›' });
  const todayButton = el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Esta semana' });
  const newWindowButton = el('button', { class: 'btn btn--primary btn--sm', type: 'button', text: '+ Jornada semanal' });
  const newOffButton = el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: '+ Folga/indisponibilidade' });
  let anchor = today;

  async function loadGrid() {
    clear(gridContainer);
    gridContainer.append(spinner());
    const range = rangeFor('availability', anchor);
    try {
      const grid = await api.availabilityGrid({ from: range.from, to: range.to });
      clear(gridContainer);
      renderAvailability(gridContainer, { grid });
    } catch (err) {
      clear(gridContainer);
      gridContainer.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  async function loadWindows() {
    clear(windowsList);
    windowsList.append(spinner());
    try {
      const data = await api.listAvailability({ include_inactive: false });
      clear(windowsList);
      if (data.availability.length === 0) {
        windowsList.append(emptyState('Nenhuma jornada cadastrada. Enquanto isso, espaços vazios NÃO aparecem como disponíveis.'));
        return;
      }
      for (const window of data.availability) {
        windowsList.append(el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__main' }, [
            el('div', { class: 'row-item__title', text: `${window.employee_name || `#${window.employee_id}`} — ${window.weekday_label}` }),
            el('div', { class: 'row-item__meta' }, [
              el('span', { text: `${window.start_time}–${window.end_time}` }),
              window.valid_from || window.valid_until
                ? el('span', { text: `Válida de ${window.valid_from || '…'} até ${window.valid_until || '…'}` })
                : null,
              window.notes ? el('span', { text: window.notes }) : null,
            ]),
          ]),
          el('div', { class: 'row-item__actions' }, [
            el('button', {
              class: 'btn btn--danger btn--sm',
              type: 'button',
              text: 'Eliminar',
              onClick: async () => {
                try {
                  await api.deleteAvailability(window.id);
                  toast('Janela removida.', 'ok');
                  loadWindows();
                  loadGrid();
                } catch (err) {
                  toast(errorMessage(err), 'error');
                }
              },
            }),
          ]),
        ]));
      }
    } catch (err) {
      clear(windowsList);
      windowsList.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
    }
  }

  async function loadOffs() {
    clear(offsList);
    offsList.append(spinner());
    const range = rangeFor('availability', anchor);
    try {
      const data = await api.listTimeOff({ from: range.from, to: range.to });
      clear(offsList);
      if (data.time_off.length === 0) {
        offsList.append(emptyState('Nenhuma folga registrada nesta semana.'));
        return;
      }
      for (const off of data.time_off) {
        offsList.append(el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__main' }, [
            el('div', { class: 'row-item__title', text: `${off.employee_name || `#${off.employee_id}`} — ${dates.formatMedium(off.date)}` }),
            el('div', { class: 'row-item__meta' }, [
              el('span', { text: off.all_day ? 'Dia inteiro' : `${off.start_time}–${off.end_time}` }),
              off.reason ? el('span', { text: `Motivo: ${off.reason}` }) : null,
            ]),
          ]),
          el('div', { class: 'row-item__actions' }, [
            el('button', {
              class: 'btn btn--danger btn--sm',
              type: 'button',
              text: 'Eliminar',
              onClick: async () => {
                try {
                  await api.deleteTimeOff(off.id);
                  toast('Indisponibilidade removida.', 'ok');
                  loadOffs();
                  loadGrid();
                } catch (err) {
                  toast(errorMessage(err), 'error');
                }
              },
            }),
          ]),
        ]));
      }
    } catch (err) {
      clear(offsList);
      offsList.append(el('p', { class: 'alert alert--error', text: errorMessage(err) }));
    }
  }

  function reloadAll() {
    loadGrid();
    loadWindows();
    loadOffs();
  }

  prevButton.addEventListener('click', () => { anchor = shiftDate('availability', anchor, -1); reloadAll(); });
  nextButton.addEventListener('click', () => { anchor = shiftDate('availability', anchor, 1); reloadAll(); });
  todayButton.addEventListener('click', () => { anchor = today; reloadAll(); });
  newWindowButton.addEventListener('click', () => availabilityModal({ onSaved: reloadAll }));
  newOffButton.addEventListener('click', () => timeOffModal({ onSaved: reloadAll }));

  container.append(
    el('div', { class: 'panel__head' }, [
      el('h2', { class: 'panel__title', text: 'Disponibilidade' }),
      el('div', { class: 'nav-arrows' }, [prevButton, todayButton, nextButton]),
    ]),
    el('p', { class: 'muted', text: 'Verde = disponibilidade confirmada. Cinza = jornada não informada (não é espaço livre). Vermelho = conflito de horário.' }),
    el('section', { class: 'card' }, [el('h3', { class: 'card__title', text: periodLabel('availability', anchor) }), gridContainer]),
    el('section', { class: 'card' }, [
      el('div', { class: 'panel__head' }, [el('h3', { class: 'card__title', text: 'Jornada semanal por funcionário' }), newWindowButton]),
      windowsList,
    ]),
    el('section', { class: 'card' }, [
      el('div', { class: 'panel__head' }, [el('h3', { class: 'card__title', text: 'Folgas e indisponibilidades' }), newOffButton]),
      offsList,
    ]),
  );

  reloadAll();
  return { reload: reloadAll };
}

const WEEKDAY_OPTIONS = [
  { value: 0, label: 'Domingo' }, { value: 1, label: 'Segunda' }, { value: 2, label: 'Terça' },
  { value: 3, label: 'Quarta' }, { value: 4, label: 'Quinta' }, { value: 5, label: 'Sexta' }, { value: 6, label: 'Sábado' },
];

function availabilityModal({ onSaved }) {
  const build = async () => {
    const employees = await loadEmployeesSafe();
    const employeeSelect = el('select', { class: 'input', id: 'avail-funcionario' },
      employees.map((employee) => el('option', { value: String(employee.id), text: employee.name })));
    const weekdaySelect = el('select', { class: 'input', id: 'avail-dia' },
      WEEKDAY_OPTIONS.map((option) => el('option', { value: String(option.value), text: option.label })));
    weekdaySelect.value = '1';
    const startInput = el('input', { class: 'input', id: 'avail-inicio', type: 'time', value: '08:00' });
    const endInput = el('input', { class: 'input', id: 'avail-fim', type: 'time', value: '12:00' });
    const notesInput = el('input', { class: 'input', id: 'avail-notas', type: 'text', maxlength: 300, value: '' });
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Cadastrar jornada' });

    if (employees.length === 0) {
      openModal({
        title: 'Jornada semanal',
        body: el('p', { class: 'alert alert--warn', text: 'Cadastre primeiro os funcionários para informar a jornada.' }),
        footer: el('button', { class: 'btn btn--outline', type: 'button', text: 'Fechar', onClick: closeModal }),
      });
      return;
    }

    const form = el('form', { class: 'grid', novalidate: true }, [
      field({ label: 'Funcionário', control: employeeSelect, forId: 'avail-funcionario' }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Dia da semana', control: weekdaySelect, forId: 'avail-dia' }),
        field({ label: 'Início', control: startInput, forId: 'avail-inicio' }),
        field({ label: 'Fim', control: endInput, forId: 'avail-fim' }),
      ]),
      field({ label: 'Observações', control: notesInput, forId: 'avail-notas' }),
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        submit,
      ]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      submit.disabled = true;
      try {
        await api.createAvailability({
          employee_id: Number(employeeSelect.value),
          weekday: Number(weekdaySelect.value),
          start_time: startInput.value,
          end_time: endInput.value,
          notes: notesInput.value.trim(),
        });
        toast('Jornada cadastrada.', 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
        submit.disabled = false;
      }
    });

    openModal({ title: 'Nova jornada semanal', body: form });
  };
  build();
}

function timeOffModal({ onSaved }) {
  const build = async () => {
    const employees = await loadEmployeesSafe();
    const employeeSelect = el('select', { class: 'input', id: 'off-funcionario' },
      employees.map((employee) => el('option', { value: String(employee.id), text: employee.name })));
    const dateInput = el('input', { class: 'input', id: 'off-data', type: 'date', required: true, value: dates.todayISO() });
    const allDay = el('input', { type: 'checkbox', id: 'off-dia-inteiro', checked: true });
    const startInput = el('input', { class: 'input', id: 'off-inicio', type: 'time', disabled: true });
    const endInput = el('input', { class: 'input', id: 'off-fim', type: 'time', disabled: true });
    const reasonInput = el('input', { class: 'input', id: 'off-motivo', type: 'text', maxlength: 200, value: '' });
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Registrar' });

    allDay.addEventListener('change', () => {
      startInput.disabled = allDay.checked;
      endInput.disabled = allDay.checked;
    });

    if (employees.length === 0) {
      openModal({
        title: 'Folga/indisponibilidade',
        body: el('p', { class: 'alert alert--warn', text: 'Cadastre primeiro os funcionários.' }),
        footer: el('button', { class: 'btn btn--outline', type: 'button', text: 'Fechar', onClick: closeModal }),
      });
      return;
    }

    const form = el('form', { class: 'grid', novalidate: true }, [
      field({ label: 'Funcionário', control: employeeSelect, forId: 'off-funcionario' }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Data', control: dateInput, forId: 'off-data' }),
        field({ label: 'Início', control: startInput, forId: 'off-inicio' }),
        field({ label: 'Fim', control: endInput, forId: 'off-fim' }),
      ]),
      el('label', { class: 'check' }, [allDay, el('span', { text: 'Dia inteiro' })]),
      field({ label: 'Motivo (privado)', control: reasonInput, forId: 'off-motivo', hint: 'Nunca é exibido na agenda pública.' }),
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        submit,
      ]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      submit.disabled = true;
      try {
        await api.createTimeOff({
          employee_id: Number(employeeSelect.value),
          date: dateInput.value,
          all_day: allDay.checked,
          start_time: allDay.checked ? null : startInput.value,
          end_time: allDay.checked ? null : endInput.value,
          reason: reasonInput.value.trim(),
        });
        toast('Indisponibilidade registrada.', 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
        submit.disabled = false;
      }
    });

    openModal({ title: 'Nova folga/indisponibilidade', body: form });
  };
  build();
}

export { openPasswordModal, getSession, errorMessage };
