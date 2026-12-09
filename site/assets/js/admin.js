// Painel administrativo: Visão geral, Funcionários, Tarefas, Calendário e Sair.
// Toda persistência é atômica no Neon via API autenticada.

import { api, ApiError } from './api.js';
import { el, clear, qs, toast, openModal, closeModal, confirmDialog, spinner, emptyState, personChip, field } from './dom.js';
import * as dates from './dates.js';
import { render as renderCalendar, rangeFor, shiftDate, periodLabel } from './calendar.js';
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
      stat('Tarefas no total', `${data.tasks.total}`, `${data.tasks.past} já realizadas`),
      stat('Atribuições', `${data.assignments.total}`, 'vínculos tarefa ↔ funcionário'),
    ]);

    const nextBlock = el('section', { class: 'card' }, [
      el('h2', { class: 'card__title', text: 'Próximas tarefas' }),
      data.next_tasks.length === 0
        ? emptyState('Nenhuma tarefa futura agendada.')
        : el('div', { class: 'list' }, data.next_tasks.map((task) => el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__main' }, [
            el('span', { class: 'row-item__dot', style: { background: task.employees?.[0]?.color || '#10b981' } }),
            el('div', {}, [
              el('div', { class: 'row-item__title', text: task.title }),
              el('div', { class: 'row-item__meta' }, [
                el('span', { text: `${dates.formatMedium(task.date)} • ${task.start_time}–${task.end_time}` }),
                el('span', { text: task.location ? task.location : 'Local privado' }),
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
      const data = await api.listTasks({ from: fromInput.value, to: toInput.value, employee_id: employeeSelect.value || null });
      clear(list);
      if (data.tasks.length === 0) {
        list.append(emptyState('Nenhuma tarefa no período.'));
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
  fromInput.addEventListener('change', load);
  toInput.addEventListener('change', load);
  employeeSelect.addEventListener('change', load);

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Tarefas' }), newButton]),
    el('div', { class: 'card searchbar' }, [
      field({ label: 'De', control: fromInput, forId: 'task-from' }),
      field({ label: 'Até', control: toInput, forId: 'task-to' }),
      field({ label: 'Funcionário', control: employeeSelect, forId: 'task-employee' }),
    ]),
    list,
  );

  loadEmployees().then(load);
  return { reload: load };
}

function taskRow(task, reload) {
  return el('div', { class: 'row-item' }, [
    el('div', { class: 'row-item__main' }, [
      el('span', { class: 'row-item__dot', style: { background: task.employees?.[0]?.color || '#10b981' } }),
      el('div', {}, [
        el('div', { class: 'row-item__title', text: task.title }),
        el('div', { class: 'row-item__meta' }, [
          el('span', { text: `${dates.formatMedium(task.date)} • ${task.start_time}–${task.end_time}` }),
          el('span', { text: task.location ? `${task.location_public ? '' : '(privado) '}${task.location}` : 'Sem local informado' }),
          task.description ? el('span', { text: task.description }) : null,
          task.notes ? el('span', { text: `Observações: ${task.notes}` }) : null,
        ]),
      ]),
      el('span', { class: `badge ${task.location_public ? 'badge--on' : 'badge--off'}`, text: task.location_public ? 'Local público' : 'Local privado' }),
    ]),
    el('div', { class: 'task-card__people' }, (task.employees || []).map((person) => personChip(person))),
    el('div', { class: 'row-item__actions' }, [
      el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Editar', onClick: () => taskModal({ task, onSaved: reload }) }),
      el('button', { class: 'btn btn--outline btn--sm', type: 'button', text: 'Reprogramar', onClick: () => rescheduleModal({ task, onSaved: reload }) }),
      el('button', {
        class: 'btn btn--danger btn--sm',
        type: 'button',
        text: 'Eliminar',
        onClick: async () => {
          const ok = await confirmDialog({
            title: 'Eliminar tarefa',
            message: `Eliminar "${task.title}" de ${dates.formatMedium(task.date)}? Esta ação remove também as atribuições.`,
            confirmLabel: 'Eliminar',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.deleteTask(task.id);
            toast('Tarefa eliminada.', 'ok');
            reload();
          } catch (err) {
            toast(errorMessage(err), 'error');
          }
        },
      }),
    ]),
  ]);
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
    const startInput = el('input', { class: 'input', id: 'task-inicio', type: 'time', required: true, value: task?.start_time || '08:00' });
    const endInput = el('input', { class: 'input', id: 'task-fim', type: 'time', required: true, value: task?.end_time || '10:00' });
    const notesInput = el('textarea', { class: 'input', id: 'task-notas', maxlength: 2000 }, []);
    notesInput.value = task?.notes || '';
    const picker = employeePicker(list, task?.employees?.map((e) => e.id) || []);
    const conflicts = conflictBox();
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: task ? 'Salvar alterações' : 'Criar tarefa' });
    const overrideButton = el('button', { class: 'btn btn--danger', type: 'button', text: 'Salvar mesmo assim', hidden: true });

    function payload(ignoreConflicts = false) {
      return {
        title: titleInput.value.trim(),
        description: descInput.value,
        location: locInput.value.trim(),
        location_public: locPublic.checked,
        notes: notesInput.value,
        date: dateInput.value,
        start_time: startInput.value,
        end_time: endInput.value,
        employee_ids: picker.selected(),
        ignore_conflicts: ignoreConflicts,
      };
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
        } else {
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
        field({ label: 'Data', control: dateInput, forId: 'task-data' }),
        field({ label: 'Horário inicial', control: startInput, forId: 'task-inicio' }),
        field({ label: 'Horário final', control: endInput, forId: 'task-fim' }),
      ]),
      field({ label: 'Funcionários responsáveis', control: picker.node, hint: 'Selecione um ou mais. Conflitos de horário são detectados automaticamente.' }),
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

    openModal({ title: task ? `Editar tarefa #${task.id}` : 'Nova tarefa', body: form, size: 'wide' });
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

export { openPasswordModal, getSession, errorMessage };
