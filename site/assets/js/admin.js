// Módulos administrativos da V1.1: Agenda, Funcionários, Clientes, Pendências e
// Configurações. Toda persistência é atômica no Neon via API autenticada; nada é
// gravado no navegador.
//
// As funções de V1.0 (taskModal, rescheduleModal, convertModal, employeeModal,
// clientModal, requestModal, availabilityModal, timeOffModal) continuam a ser a
// única forma de editar registros: a V1.1 acrescenta a agenda semanal, a atribuição
// direta de responsáveis, os indicadores e a separação de serviços agrupados.

import { api, ApiError } from './api.js';
import { el, clear, qs, toast, openModal, closeModal, confirmDialog, spinner, emptyState, personChip, field } from './dom.js';
import * as dates from './dates.js';
import {
  render as renderCalendar, renderAvailability, rangeFor, shiftDate, periodLabel,
  renderDay, renderWeek, renderMonth, renderWeekStaff, serviceCard, timeLabel,
} from './calendar.js';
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

  /*
   * V1.1 — as funcionalidades avançadas vivem DENTRO do módulo, não em painéis
   * separados: jornadas, horários livres confirmados e ausências ficam numa seção
   * recolhida que só consulta a API quando é aberta.
   */
  const availabilitySlot = el('div', { class: 'drawer__body' });
  let availabilityLoaded = false;
  const availabilityDrawer = el('details', { class: 'drawer', 'data-section': 'disponibilidade' }, [
    el('summary', { class: 'drawer__toggle' }, [
      el('span', { text: 'Jornadas, horários livres e ausências' }),
      el('span', { class: 'drawer__chevron', 'aria-hidden': 'true', text: '▾' }),
    ]),
    availabilitySlot,
  ]);
  availabilityDrawer.addEventListener('toggle', () => {
    if (availabilityDrawer.open && !availabilityLoaded) {
      availabilityLoaded = true;
      renderAvailabilityAdmin(availabilitySlot, { onRequireAuth });
    }
  });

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
    availabilityDrawer,
    el('p', {
      class: 'muted',
      text: 'A semana por funcionário (serviços, horários ocupados e livres confirmados) está na Agenda, em "Por funcionário".',
    }),
  );

  load();
  return { reload: load, openAvailability: () => { availabilityDrawer.open = true; } };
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

/**
 * V1.1 — seleção múltipla de CLIENTES.
 *
 * Um serviço pode atender vários clientes no mesmo horário (serviços agrupados).
 * A edição usava um <select> de um cliente só: ao guardar, os outros vínculos do
 * serviço eram perdidos em silêncio. Com botões de seleção os vínculos existentes
 * aparecem marcados e só saem se o administrador os desmarcar.
 */
function clientPicker(clients, selectedIds) {
  const chosen = new Set((selectedIds || []).map(Number));
  const box = el('div', { class: 'chips', role: 'group', 'aria-label': 'Clientes atendidos' });

  function repaint() {
    clear(box);
    for (const client of clients) {
      const active = chosen.has(Number(client.id));
      box.append(el('button', {
        class: `chip${active ? ' is-active' : ''}${client.active ? '' : ' chip--off'}`,
        type: 'button',
        'aria-pressed': String(active),
        'data-client-id': String(client.id),
        onClick: () => {
          if (active) chosen.delete(Number(client.id));
          else chosen.add(Number(client.id));
          repaint();
        },
      }, [
        el('span', { class: 'chip__dot', style: { background: client.kind === 'fixo' ? '#0ea5e9' : '#f97316' }, 'aria-hidden': 'true' }),
        el('span', { text: client.name }),
        client.active ? null : el('span', { text: '(inativo)' }),
      ]));
    }
    if (clients.length === 0) box.append(el('span', { class: 'muted', text: 'Nenhum cliente cadastrado.' }));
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
    const clientPick = clientPicker(
      clients,
      (task?.clients || []).map((c) => c.id).length
        ? (task?.clients || []).map((c) => c.id)
        : (task?.client_id ? [task.client_id] : []),
    );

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
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: task ? 'Salvar alterações' : 'Criar serviço' });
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
        client_ids: clientPick.selected(),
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
        toast(task ? 'Serviço atualizado.' : 'Serviço criado.', 'ok');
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

    /*
     * Excluir um serviço continua possível (estava na lista de agendamentos de V1.0,
     * agora recolhida dentro do módulo Agenda). Em data protegida pede motivo
     * auditável, exatamente como a API exige.
     */
    async function removeService() {
      const names = (task?.clients || []).map((c) => c.name).join(' e ') || task?.title || 'este serviço';
      const ok = await confirmDialog({
        title: 'Excluir serviço',
        message: `Excluir o serviço de ${names} em ${dates.formatCardDate(task.date)}? Esta ação não pode ser desfeita.`,
        confirmLabel: 'Excluir',
        danger: true,
      });
      if (!ok) { taskModal({ task, employees: list, onSaved }); return; }
      let unlock = null;
      if (task.protected_date) {
        const reason = await promptReason({
          title: '🔒 Data protegida',
          message: `${task.protected_reason || 'Este é um compromisso fixo do cliente.'} Para excluir é preciso registrar o motivo da exceção.`,
          label: 'Motivo da exclusão',
          confirmLabel: 'Excluir mesmo assim',
        });
        if (!reason) { taskModal({ task, employees: list, onSaved }); return; }
        unlock = { confirm_unlock: true, unlock_reason: reason };
      }
      try {
        await api.deleteTask(task.id, unlock);
        toast('Serviço excluído.', 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        toast(errorMessage(err), 'error');
        taskModal({ task, employees: list, onSaved });
      }
    }

    const deleteButton = task
      ? el('button', {
        class: 'btn btn--danger',
        type: 'button',
        'data-action': 'delete',
        text: 'Excluir serviço',
        onClick: removeService,
      })
      : null;

    const form = el('form', { class: 'grid', novalidate: true }, [
      field({ label: 'Título', control: titleInput, forId: 'task-titulo' }),
      field({ label: 'Descrição', control: descInput, forId: 'task-descricao', hint: 'Visível apenas para quem organiza a agenda.' }),
      field({ label: 'Local', control: locInput, forId: 'task-local', hint: 'Endereços privados não aparecem na agenda da equipe.' }),
      el('label', { class: 'check' }, [locPublic, el('span', { text: 'Exibir o local na agenda da equipe' })]),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Tipo de serviço', control: kindSelect, forId: 'task-tipo' }),
        field({ label: 'Situação', control: statusSelect, forId: 'task-status' }),
        field({ label: 'Clientes atendidos', control: clientPick.node, hint: 'Pode ser mais de um no mesmo horário. O nome do cliente nunca aparece na agenda da equipe.' }),
        field({ label: 'Data', control: dateInput, forId: 'task-data' }),
        field({ label: 'Horário inicial', control: startInput, forId: 'task-inicio' }),
        field({ label: 'Horário final', control: endInput, forId: 'task-fim' }),
      ]),
      el('label', { class: 'check' }, [timeKnown, el('span', { text: 'Horário confirmado (desmarque se ainda falta combinar o horário)' })]),
      el('label', { class: 'check' }, [titlePublic, el('span', { text: 'Exibir o nome do serviço na agenda da equipe' })]),
      el('label', { class: 'check' }, [protectedCheck, el('span', { text: '🔒 Data protegida (compromisso fixo: alterar exige confirmação)' })]),
      field({ label: 'Motivo da proteção', control: protectedReason, forId: 'task-protegida-motivo' }),
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Recorrência', control: recurrenceSelect, forId: 'task-recorrencia', hint: 'Só se repete no calendário quando a frequência estiver confirmada.' }),
        field({ label: 'Observação da recorrência', control: recurrenceNote, forId: 'task-recorrencia-nota' }),
      ]),
      el('label', { class: 'check' }, [recurrenceConfirmed, el('span', { text: 'Frequência confirmada pelo proprietário' })]),
      field({ label: 'Funcionários responsáveis', control: picker.node, hint: 'Selecione um ou mais. Conflitos de horário são detectados automaticamente. Sem horário confirmado, pode ficar vazio.' }),
      unlockBox,
      field({ label: 'Observações', control: notesInput, forId: 'task-notas', hint: 'Internas: nunca expostas na agenda da equipe.' }),
      conflicts.node,
      errorBox,
      el('div', { class: 'modal__foot' }, [
        deleteButton,
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        overrideButton,
        submit,
      ]),
    ]);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      save(false);
    });

    openModal({ title: task ? 'Editar serviço' : 'Novo serviço', body: form, size: 'wide' });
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
      toast('Horário alterado.', 'ok');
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
    el('p', { class: 'muted', text: `Alterar data e horário de "${(task.clients || []).map((c) => c.name).join(' e ') || task.title}".` }),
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

  openModal({ title: 'Alterar horário', body: form });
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
    el('p', { class: 'muted', text: 'Pendências aparecem em amarelo. Use "Agendar" para movê-las para o calendário escolhendo a data e um horário livre confirmado.' }),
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
  // data-request-id: identifica a linha (acessibilidade, automação e depuração).
  return el('div', {
    class: 'row-item row-item--pendente',
    'data-status': item.status,
    'data-request-id': String(item.id),
  }, [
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
        : el('button', {
          class: 'btn btn--primary btn--sm',
          type: 'button',
          'data-action': 'schedule-request',
          'data-request-id': String(item.id),
          text: 'Agendar',
          title: 'Mover esta pendência para o calendário escolhendo data e horário',
          onClick: () => convertModal({ request: item, onSaved: reload }),
        }),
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
    const slotBox = el('div', { class: 'grid', 'data-free-slots': 'true' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', 'data-action': 'schedule-request', text: 'Agendar' });
    const keepAnyway = el('button', {
      class: 'btn btn--danger',
      type: 'button',
      'data-action': 'ignore-conflicts',
      text: 'Manter mesmo assim',
      hidden: true,
    });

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

    /*
     * V1.1 — mover uma pendência para o calendário oferecendo apenas horários
     * LIVRES CONFIRMADOS. Jornada não informada nunca aparece como livre.
     */
    async function loadSlots() {
      const day = dateInput.value;
      clear(slotBox);
      if (!day || !timeKnown.checked) return;
      slotBox.append(el('p', { class: 'muted', text: 'Consultando horários livres confirmados…' }));
      try {
        const grid = await api.availabilityGrid({ from: day, to: day });
        clear(slotBox);
        const options = [];
        for (const entry of grid.employees || []) {
          for (const cell of entry.days || []) {
            for (const free of cell.free || []) {
              options.push({ employee: entry.employee, start: free.start_time, end: free.end_time });
            }
          }
        }
        if (options.length === 0) {
          slotBox.append(el('p', {
            class: 'assign-note',
            'data-no-slots': 'true',
            text: 'Nenhum horário livre confirmado para esta data. Pode agendar com o horário que já combinou; jornadas não informadas não aparecem como livres.',
          }));
          return;
        }
        slotBox.append(el('span', { class: 'field__label', text: 'Horários livres confirmados (toque para usar)' }));
        const chips = el('div', { class: 'chips' });
        for (const option of options.slice(0, 24)) {
          chips.append(el('button', {
            class: 'chip',
            type: 'button',
            'data-slot': `${option.start}-${option.end}`,
            'data-employee': option.employee.name,
            text: `${option.employee.name} · ${option.start}–${option.end}`,
            onClick: () => { startInput.value = option.start; endInput.value = option.end; },
          }));
        }
        slotBox.append(chips);
      } catch (_) {
        clear(slotBox);
      }
    }
    dateInput.addEventListener('change', loadSlots);
    timeKnown.addEventListener('change', loadSlots);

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
      slotBox,
      el('label', { class: 'check' }, [protectedCheck, el('span', { text: '🔒 Marcar como data protegida' })]),
      field({ label: 'Funcionários responsáveis', control: picker.node, hint: 'Obrigatórios quando o horário está confirmado.' }),
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        keepAnyway,
        submit,
      ]),
    ]);

    async function send(ignoreConflicts) {
      errorBox.hidden = true;
      submit.disabled = true;
      keepAnyway.disabled = true;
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
          ignore_conflicts: ignoreConflicts,
        });
        toast(`Pendência agendada: serviço #${result.task.id} no calendário.`, 'ok');
        closeModal();
        onSaved?.();
      } catch (err) {
        submit.disabled = false;
        keepAnyway.disabled = false;
        if (err instanceof ApiError && err.status === 409) {
          errorBox.textContent = `${err.message} Reveja o horário ou os responsáveis, ou confirme a exceção.`;
          keepAnyway.hidden = false;
        } else {
          errorBox.textContent = errorMessage(err);
          keepAnyway.hidden = true;
        }
        errorBox.hidden = false;
      }
    }

    form.addEventListener('submit', (event) => { event.preventDefault(); send(false); });
    keepAnyway.addEventListener('click', () => send(true));

    openModal({ title: 'Agendar pendência no calendário', body: form, size: 'wide' });
    loadSlots();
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

/* ==========================================================================
   V1.1 — Agenda de Faxinas
   A agenda é o centro do aplicativo: abre direto após o login, mostra a semana
   de segunda a domingo e permite atribuir responsáveis a partir de cada cartão.
   ========================================================================== */

const KIND_LABEL = { fixo: 'Serviço fixo', extra: 'Serviço extra' };
const RECURRENCE_LABEL = {
  daily: 'Diária', weekly: 'Semanal', biweekly: 'Quinzenal', monthly: 'Mensal', annual: 'Anual',
};

/* ------------------------------------------------------------- indicadores */

/**
 * Quatro indicadores operacionais, todos calculados sobre dados reais pela API.
 * Cada um é um atalho: ao tocar, abre exatamente os registros que conta.
 */
export function renderIndicators(container, { onOpen = null, onRequireAuth = null } = {}) {
  let latest = null;

  function paint(data) {
    latest = data;
    clear(container);
    container.dataset.nextDate = data.next_service_date || '';
    for (const item of data.indicators || []) {
      container.append(el('button', {
        class: `kpi kpi--${item.tone || 'info'}`,
        type: 'button',
        'data-key': item.key,
        'data-total': String(item.total),
        'aria-label': `${item.label}: ${item.total}. Abrir os registros.`,
        title: item.note || `Abrir os registros de "${item.label}"`,
        onClick: () => onOpen?.(item),
      }, [
        el('span', { class: 'kpi__value', text: String(item.total) }),
        el('span', { class: 'kpi__label', text: item.label }),
        item.key === 'free' ? el('span', { class: 'kpi__note', text: 'confirmados' }) : null,
      ]));
    }
  }

  async function load() {
    try {
      paint(await api.indicators({}));
    } catch (err) {
      clear(container);
      container.append(el('p', { class: 'alert alert--error', role: 'alert', text: errorMessage(err) }));
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  }

  load();
  return { reload: load, data: () => latest };
}

/* ------------------------------------------------------------ módulo Agenda */

/**
 * Módulo Agenda: visões Dia / Semana / Mês, agrupamento por data ou por
 * funcionário, filtros (funcionário, cliente, sem responsável) e criação de
 * serviços. Os cartões oferecem Atribuir funcionário / Alterar horário / Editar.
 */
export function renderAgenda(container, ctx = {}) {
  const { onRequireAuth = null, onChanged = null } = ctx;
  const state = {
    mode: ctx.mode || 'week',
    group: ctx.group || 'date',
    date: ctx.date || dates.todayISO(),
    employeeId: ctx.employeeId ? String(ctx.employeeId) : '',
    clientId: ctx.clientId ? String(ctx.clientId) : '',
    unassigned: Boolean(ctx.unassigned),
    tasks: [],
    employees: [],
    clients: [],
    grid: null,
    nextDate: null,
    loading: false,
  };

  clear(container);
  const body = el('div', { class: 'panel', 'data-agenda-body': 'true' });
  const errorBox = el('p', { class: 'alert alert--error', role: 'alert', hidden: true });

  /* ------------------------------------------------------------- controlos */
  const modeButtons = new Map();
  const groupButtons = new Map();
  const dateInput = el('input', { class: 'input', id: 'agenda-data', type: 'date', 'aria-label': 'Data' });
  const employeeSelect = el('select', { class: 'input', id: 'agenda-funcionario' });
  const clientSelect = el('select', { class: 'input', id: 'agenda-cliente' });
  const unassignedToggle = el('button', {
    class: 'filter-toggle',
    type: 'button',
    'data-filter': 'unassigned',
    'aria-pressed': String(state.unassigned),
    text: '⚠️ Sem responsável',
    onClick: () => { state.unassigned = !state.unassigned; syncControls(); load(); },
  });
  const newButton = el('button', {
    class: 'btn btn--primary',
    type: 'button',
    'data-action': 'new-service',
    text: '+ Novo agendamento',
    onClick: () => openNewServiceModal({ date: state.date, clients: state.clients, employees: state.employees, onSaved: afterChange }),
  });

  function modeButton(value, label) {
    const button = el('button', {
      class: 'seg__btn',
      type: 'button',
      'data-view': value,
      'aria-pressed': 'false',
      text: label,
      onClick: () => { state.mode = value; syncControls(); load(); },
    });
    modeButtons.set(value, button);
    return button;
  }

  function groupButton(value, label) {
    const button = el('button', {
      class: 'seg__btn',
      type: 'button',
      'data-group': value,
      'aria-pressed': 'false',
      text: label,
      onClick: () => { state.group = value; syncControls(); load(); },
    });
    groupButtons.set(value, button);
    return button;
  }

  const bar = el('div', { class: 'agenda-bar' }, [
    el('div', { class: 'agenda-bar__row' }, [
      el('button', {
        class: 'btn btn--outline',
        type: 'button',
        'data-action': 'today',
        text: 'Hoje',
        onClick: () => { state.date = dates.todayISO(); syncControls(); load(); },
      }),
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Modo de visualização' }, [
        modeButton('day', 'Dia'),
        modeButton('week', 'Semana'),
        modeButton('month', 'Mês'),
      ]),
      el('div', { class: 'nav-arrows', role: 'group', 'aria-label': 'Período anterior e seguinte' }, [
        el('button', {
          class: 'btn btn--outline btn--icon',
          type: 'button',
          'data-action': 'prev',
          'aria-label': 'Período anterior',
          text: '‹',
          onClick: () => { state.date = shiftDate(state.mode, state.date, -1); syncControls(); load(); },
        }),
        el('button', {
          class: 'btn btn--outline btn--icon',
          type: 'button',
          'data-action': 'next',
          'aria-label': 'Período seguinte',
          text: '›',
          onClick: () => { state.date = shiftDate(state.mode, state.date, 1); syncControls(); load(); },
        }),
      ]),
      dateInput,
    ]),
    el('div', { class: 'agenda-bar__row agenda-bar__row--grow' }, [
      el('div', { class: 'seg', role: 'group', 'aria-label': 'Agrupamento da semana' }, [
        groupButton('date', 'Por data'),
        groupButton('employee', 'Por funcionário'),
      ]),
      employeeSelect,
      clientSelect,
      unassignedToggle,
      newButton,
    ]),
    el('p', { class: 'toolbar__period', 'data-period': 'true', 'aria-live': 'polite', text: '—' }),
  ]);

  dateInput.addEventListener('change', () => {
    if (dateInput.value) { state.date = dateInput.value; syncControls(); load(); }
  });
  employeeSelect.addEventListener('change', () => { state.employeeId = employeeSelect.value; load(); });
  clientSelect.addEventListener('change', () => { state.clientId = clientSelect.value; load(); });

  function syncControls() {
    dateInput.value = state.date;
    for (const [value, button] of modeButtons) {
      const active = value === state.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    for (const [value, button] of groupButtons) {
      const active = value === state.group;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      // O agrupamento só faz sentido na semana (dia/mês são sempre por data).
      button.disabled = state.mode !== 'week';
    }
    unassignedToggle.setAttribute('aria-pressed', String(state.unassigned));
    employeeSelect.value = state.employeeId;
    clientSelect.value = state.clientId;
    const range = rangeFor(state.mode, state.date);
    container.querySelector('[data-period]').textContent =
      `${periodLabel(state.mode, state.date)} · ${state.group === 'employee' && state.mode === 'week' ? 'por funcionário' : 'por data'} · ${range.from} a ${range.to}`;
  }

  function paintSelects() {
    const keepEmployee = state.employeeId;
    const keepClient = state.clientId;
    clear(employeeSelect);
    employeeSelect.append(el('option', { value: '', text: 'Funcionário: todos' }));
    for (const employee of state.employees) {
      employeeSelect.append(el('option', { value: String(employee.id), text: employee.name }));
    }
    clear(clientSelect);
    clientSelect.append(el('option', { value: '', text: 'Cliente: todos' }));
    for (const client of state.clients) {
      clientSelect.append(el('option', { value: String(client.id), text: client.name }));
    }
    state.employeeId = keepEmployee;
    state.clientId = keepClient;
  }

  /* ------------------------------------------------------------- cartões */

  function card(task) {
    return serviceCard(task, {
      privileged: true,
      onAssign: (item) => openAssignModal(item, { employees: state.employees, onSaved: afterChange }),
      onReschedule: (item) => rescheduleModal({ task: item, onSaved: afterChange }),
      onEdit: (item) => taskModal({ task: item, employees: state.employees, onSaved: afterChange }),
      onSplit: (item) => openSplitModal(item, { onSaved: afterChange }),
      onSelect: (item) => taskModal({ task: item, employees: state.employees, onSaved: afterChange }),
    });
  }

  function afterChange() {
    load();
    onChanged?.();
  }

  function onAddDay(day) {
    openNewServiceModal({ date: day, clients: state.clients, employees: state.employees, onSaved: afterChange });
  }

  function goNext(nextDate) {
    if (!nextDate) return;
    state.date = nextDate;
    state.mode = 'day';
    syncControls();
    load();
  }

  /* --------------------------------------------------------------- cargas */

  async function load() {
    if (state.loading) {
      // Recarga pedida no meio de outra em curso: não se descarta (mudar de
      // vista/data/filtro durante um fetch tem de ter efeito imediato a seguir).
      state.reloadWanted = true;
      return;
    }
    state.loading = true;
    errorBox.hidden = true;
    clear(body);
    body.append(spinner());
    const range = rangeFor(state.mode, state.date);
    try {
      const params = { from: range.from, to: range.to };
      if (state.employeeId) params.employee_id = state.employeeId;
      if (state.clientId) params.client_id = state.clientId;
      if (state.unassigned) params.unassigned = 'true';

      const [tasksRes, indicators] = await Promise.all([
        api.listTasks(params),
        api.indicators({}).catch(() => null),
      ]);
      state.tasks = tasksRes.tasks || [];
      state.nextDate = indicators?.next_service_date || null;

      if (state.employees.length === 0 || state.clients.length === 0) {
        const [employees, clients] = await Promise.all([loadEmployeesSafe(), loadClientsSafe()]);
        if (employees.length) state.employees = employees;
        if (clients.length) state.clients = clients;
        paintSelects();
      }

      clear(body);
      const common = { nextDate: state.nextDate, onGoNext: goNext };

      if (state.mode === 'week' && state.group === 'employee') {
        state.grid = await api.availabilityGrid({
          from: range.from,
          to: range.to,
          employee_id: state.employeeId || null,
        });
        renderWeekStaff(body, {
          grid: state.grid,
          tasks: state.tasks,
          onSelect: (task) => openServiceSheet(task),
          onPickDay: (day) => { state.date = day; state.mode = 'day'; state.group = 'date'; syncControls(); load(); },
        });
      } else if (state.mode === 'week') {
        renderWeek(body, {
          date: state.date,
          tasks: state.tasks,
          privileged: true,
          cardRenderer: card,
          onAddDay,
          ...common,
        });
      } else if (state.mode === 'month') {
        renderMonth(body, {
          date: state.date,
          tasks: state.tasks,
          privileged: true,
          onPickDay: (day) => { state.date = day; state.mode = 'day'; syncControls(); load(); },
          onAddDay,
        });
      } else {
        renderDay(body, {
          date: state.date,
          tasks: state.tasks,
          privileged: true,
          cardRenderer: card,
          onAddDay,
          ...common,
        });
      }

      body.append(el('p', {
        class: 'day-summary',
        'data-count': String(state.tasks.length),
        text: `${state.tasks.length} serviço(s) no período${state.unassigned ? ' · apenas sem responsável' : ''}${state.employeeId ? ' · filtrado por funcionário' : ''}${state.clientId ? ' · filtrado por cliente' : ''}.`,
      }));
      syncControls();
    } catch (err) {
      clear(body);
      errorBox.textContent = errorMessage(err);
      errorBox.hidden = false;
      body.append(errorBox);
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    } finally {
      state.loading = false;
      if (state.reloadWanted) {
        state.reloadWanted = false;
        load();
      }
    }
  }

  /** Folha de detalhes de um serviço visto na semana por funcionário. */
  function openServiceSheet(task) {
    openModal({
      title: (task.clients || []).map((c) => c.name).join(' e ') || task.title,
      body: el('div', { class: 'grid' }, [
        el('div', { class: 'task-card__badges' }, [el('span', { class: `badge badge--${task.service_kind}`, text: KIND_LABEL[task.service_kind] || 'Serviço' })]),
        el('p', { text: dates.formatCardDate(task.date) }),
        el('p', { class: 'svc__time', text: timeLabel(task) }),
        el('div', { class: 'svc__people' }, (task.employees || []).length
          ? (task.employees || []).map((person) => personChip(person))
          : [el('span', { class: 'svc__state svc__state--none', text: '⚠️ Sem responsável' })]),
        task.notes ? el('p', { class: 'svc__notes', text: `Observações: ${task.notes}` }) : null,
      ]),
      footer: [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Fechar', onClick: closeModal }),
        el('button', {
          class: 'btn btn--primary',
          type: 'button',
          'data-action': 'assign',
          text: 'Atribuir funcionário',
          onClick: () => { closeModal(); openAssignModal(task, { employees: state.employees, onSaved: afterChange }); },
        }),
      ],
      size: 'wide',
    });
  }

  container.append(bar, body);
  syncControls();
  load();

  return {
    reload: load,
    state,
    /** Atalho dos indicadores: abre a vista filtrada que corresponde ao número. */
    applyIndicator(item) {
      const query = item?.action?.query || {};
      if (query.from) state.date = query.from;
      if (query.from && query.to && query.from === query.to) state.mode = 'day';
      else if (query.from && !query.to) state.mode = 'week';
      state.unassigned = query.unassigned === 'true';
      if (item?.action?.group === 'employee') { state.mode = 'week'; state.group = 'employee'; }
      syncControls();
      load();
    },
    focusDate(iso) { state.date = iso; syncControls(); load(); },
    nextDate: () => state.nextDate,
  };
}

/* ------------------------------------------------ atribuição de responsáveis */

/**
 * PRIORIDADE 1 da V1.1 — atribuir responsáveis diretamente do cartão.
 *
 * Seleção múltipla com caixas de seleção (adicionar, trocar e retirar), gravação
 * pela API autenticada no Neon e atualização imediata do cartão e dos indicadores.
 *
 * Regras cumpridas aqui:
 *   - os conflitos de horário são verificados antes de confirmar (409 → mostra o
 *     conflito e só grava por cima com confirmação explícita);
 *   - se o horário ainda não está definido, permite atribuir avisando que a
 *     validação de horários fica pendente;
 *   - mudar apenas os responsáveis NÃO exige desbloquear uma data protegida;
 *   - nunca se inventa uma atribuição inicial: as caixas partem do que está gravado.
 */
export function openAssignModal(task, { employees = null, onSaved = null } = {}) {
  const build = async () => {
    const list = employees && employees.length ? employees : await loadEmployeesSafe();
    const names = (task.clients || []).map((c) => c.name).join(' e ') || task.title;
    const boxes = new Map();
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const conflictBoxNode = el('div', { class: 'grid', hidden: true });

    const assignList = el('div', { class: 'assign-list', role: 'group', 'aria-label': 'Funcionários responsáveis' });
    for (const employee of list) {
      const id = Number(employee.id);
      const checked = (task.employees || []).some((person) => Number(person.id) === id);
      const input = el('input', {
        type: 'checkbox',
        id: `atribuir-${id}`,
        checked,
        'data-employee-id': String(id),
        'data-employee-name': employee.name,
      });
      boxes.set(id, input);
      input.addEventListener('change', () => { conflictBoxNode.hidden = true; errorBox.hidden = true; });
      assignList.append(el('label', { class: 'assign-option', for: `atribuir-${id}` }, [
        input,
        el('span', { class: 'assign-option__dot', style: { background: employee.color }, 'aria-hidden': 'true' }),
        el('span', { class: 'assign-option__name', text: employee.name }),
        employee.active ? null : el('span', { class: 'assign-option__meta', text: 'desativado' }),
      ]));
    }
    if (list.length === 0) {
      assignList.append(el('p', { class: 'muted', text: 'Nenhum funcionário cadastrado. Cadastre em Funcionários antes de atribuir.' }));
    }

    const notes = el('div', { class: 'grid' });
    if (!task.start_time || !task.end_time || !task.time_confirmed) {
      notes.append(el('p', {
        class: 'assign-note',
        'data-note': 'horario-pendente',
        text: 'O horário deste serviço ainda não está definido. Pode atribuir os responsáveis agora: a validação de horários fica pendente até o horário ser informado.',
      }));
    }
    if (task.protected_date) {
      notes.append(el('p', {
        class: 'assign-note assign-note--ok',
        'data-note': 'data-protegida',
        text: '🔒 Serviço fixo com data protegida: mudar apenas os responsáveis não exige desbloquear a data.',
      }));
    }

    const submit = el('button', { class: 'btn btn--primary', type: 'submit', 'data-action': 'save-assign', text: 'Salvar responsáveis' });
    const keepAnyway = el('button', {
      class: 'btn btn--danger',
      type: 'button',
      'data-action': 'ignore-conflicts',
      text: 'Manter mesmo assim',
      hidden: true,
    });

    function selectedIds() {
      return [...boxes.entries()].filter(([, input]) => input.checked).map(([id]) => id);
    }

    function showConflicts(conflicts) {
      clear(conflictBoxNode);
      conflictBoxNode.append(el('p', { class: 'alert alert--warn', 'data-conflicts': 'true' }, [
        el('strong', { text: 'Conflito de horário. ' }),
        'Estes funcionários já têm outro serviço no mesmo horário:',
      ]));
      for (const conflict of conflicts || []) {
        conflictBoxNode.append(el('div', { class: 'row-item' }, [
          el('div', { class: 'row-item__title', text: `${conflict.start_time || ''}${conflict.end_time ? `–${conflict.end_time}` : ''} · ${conflict.title || `serviço #${conflict.id || ''}`}` }),
          el('div', { class: 'task-card__people' }, (conflict.employees || []).map((person) => personChip(person))),
        ]));
      }
      conflictBoxNode.hidden = false;
      keepAnyway.hidden = false;
    }

    async function save(ignoreConflicts) {
      const ids = selectedIds();
      submit.disabled = true;
      keepAnyway.disabled = true;
      errorBox.hidden = true;
      try {
        const result = await api.updateTask(task.id, { employee_ids: ids, ignore_conflicts: ignoreConflicts });
        const saved = result.task || result;
        const assigned = (saved.employees || []).map((person) => person.name).join(', ');
        toast(assigned ? `Responsáveis salvos: ${assigned}.` : 'Serviço ficou sem responsável.', 'ok');
        closeModal();
        onSaved?.(saved);
      } catch (err) {
        submit.disabled = false;
        keepAnyway.disabled = false;
        if (err instanceof ApiError && err.status === 409) {
          showConflicts(err.details?.conflicts || []);
          errorBox.textContent = 'Conflito de horário detectado. Reveja os responsáveis ou confirme a exceção.';
          errorBox.hidden = false;
          return;
        }
        if (err instanceof ApiError && err.status === 423) {
          errorBox.textContent = `${err.message} Atribuir responsáveis não exige desbloqueio; esta mensagem aparece quando a alteração também toca na data ou no horário.`;
          errorBox.hidden = false;
          return;
        }
        errorBox.textContent = errorMessage(err);
        errorBox.hidden = false;
      }
    }

    keepAnyway.addEventListener('click', () => save(true));

    const form = el('form', { class: 'grid', novalidate: true }, [
      el('p', { class: 'muted', text: `${names} · ${dates.formatCardDate(task.date)} · ${timeLabel(task)}` }),
      notes,
      field({
        label: 'Quem faz este serviço?',
        hint: 'Marque um ou vários nomes. Desmarque para retirar.',
        control: assignList,
      }),
      conflictBoxNode,
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        keepAnyway,
        submit,
      ]),
    ]);
    form.addEventListener('submit', (event) => { event.preventDefault(); save(false); });

    openModal({ title: 'Atribuir funcionário', body: form, size: 'wide' });
  };
  build();
}

/* --------------------------------------------------- separar serviço agrupado */

/**
 * Ação administrativa para separar um serviço que atende vários clientes no mesmo
 * horário. Não altera dados reais por conta própria: cria um serviço novo com os
 * clientes escolhidos e mantém o original com os restantes. Nenhuma data se move.
 */
export function openSplitModal(task, { onSaved = null } = {}) {
  const clients = task.clients || [];
  if (clients.length < 2) {
    toast('Este serviço atende um único cliente: não há o que separar.', 'info');
    return;
  }
  const boxes = new Map();
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const list = el('div', { class: 'assign-list', role: 'group', 'aria-label': 'Clientes do serviço' });
  for (const client of clients) {
    const input = el('input', { type: 'checkbox', id: `separar-${client.id}`, 'data-client-id': String(client.id) });
    boxes.set(Number(client.id), input);
    list.append(el('label', { class: 'assign-option', for: `separar-${client.id}` }, [
      input,
      el('span', { class: 'assign-option__dot', 'aria-hidden': 'true' }),
      el('span', { class: 'assign-option__name', text: client.name }),
      el('span', { class: 'assign-option__meta', text: client.kind === 'fixo' ? 'cliente fixo' : 'cliente extra' }),
    ]));
  }

  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Separar clientes' });

  const form = el('form', { class: 'grid', novalidate: true }, [
    el('p', { class: 'muted', text: `${task.title} · ${dates.formatCardDate(task.date)} · ${timeLabel(task)}` }),
    el('p', {
      class: 'assign-note',
      text: 'Marque os clientes que vão para o NOVO serviço. O serviço atual conserva os restantes. A data e o horário não mudam, e o novo serviço nasce sem responsável para ser atribuído na agenda.',
    }),
    field({ label: 'Clientes para o novo serviço', control: list }),
    errorBox,
    el('div', { class: 'modal__foot' }, [
      el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
      submit,
    ]),
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const ids = [...boxes.entries()].filter(([, input]) => input.checked).map(([id]) => id);
    errorBox.hidden = true;
    if (ids.length === 0) {
      errorBox.textContent = 'Selecione ao menos um cliente para o novo serviço.';
      errorBox.hidden = false;
      return;
    }
    if (ids.length >= clients.length) {
      errorBox.textContent = 'O serviço atual precisa conservar ao menos um cliente.';
      errorBox.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      const result = await api.splitTask(task.id, { client_ids: ids });
      toast(`Serviço #${result.task.id} criado. ${(result.avisos || []).join(' ')}`.trim(), 'ok');
      closeModal();
      onSaved?.(result);
    } catch (err) {
      submit.disabled = false;
      errorBox.textContent = errorMessage(err);
      errorBox.hidden = false;
    }
  });

  openModal({ title: 'Separar serviço agrupado', body: form, size: 'wide' });
}

/* ------------------------------------------------------- novo agendamento */

/**
 * "+ Novo agendamento" (e "+ Agendar" em cada dia).
 *
 * Formulário pedido: Cliente, Data, Horário inicial, Horário final, Responsáveis,
 * Serviço fixo ou extra, Observações. Quando a data ou o horário ainda não se
 * sabem, cria uma PENDÊNCIA em vez de um serviço — nada de datas inventadas.
 * A recorrência fica numa seção avançada recolhida e desativada por padrão.
 */
export function openNewServiceModal({ date = null, clients = null, employees = null, onSaved = null } = {}) {
  const build = async () => {
    const [clientList, employeeList] = await Promise.all([
      clients && clients.length ? Promise.resolve(clients) : loadClientsSafe(),
      employees && employees.length ? Promise.resolve(employees) : loadEmployeesSafe(),
    ]);

    const clientSelect = el('select', { class: 'input', id: 'novo-cliente' }, [
      el('option', { value: '', text: 'Selecionar cliente…' }),
      ...clientList.map((client) => el('option', { value: String(client.id), text: client.name })),
    ]);
    const dateInput = el('input', { class: 'input', id: 'novo-data', type: 'date', value: date || dates.todayISO() });
    const startInput = el('input', { class: 'input', id: 'novo-inicio', type: 'time' });
    const endInput = el('input', { class: 'input', id: 'novo-fim', type: 'time' });
    const kindSelect = el('select', { class: 'input', id: 'novo-tipo' }, [
      el('option', { value: 'extra', text: 'Serviço extra (laranja)' }),
      el('option', { value: 'fixo', text: 'Serviço fixo (azul)' }),
    ]);
    const notesInput = el('textarea', { class: 'input', id: 'novo-observacoes', maxlength: 2000, rows: 3 });
    const asRequest = el('input', { type: 'checkbox', id: 'novo-pendencia' });
    const picker = employeePicker(employeeList, []);
    const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
    const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Salvar na agenda' });

    /* --- seção avançada (recolhida): recorrência preparada, nunca ativada só --- */
    const recurrenceSelect = el('select', { class: 'input', id: 'novo-recorrencia' }, [
      el('option', { value: '', text: 'Sem repetição' }),
      ...Object.entries(RECURRENCE_LABEL).map(([value, label]) => el('option', { value, text: label })),
    ]);
    const recurrenceConfirmed = el('input', { type: 'checkbox', id: 'novo-recorrencia-confirmada' });
    const recurrenceEnd = el('input', { class: 'input', id: 'novo-recorrencia-fim', type: 'date' });
    const protectedCheck = el('input', { type: 'checkbox', id: 'novo-protegida' });
    const titleInput = el('input', { class: 'input', id: 'novo-titulo', type: 'text', maxlength: 200, placeholder: 'Nome do cliente ou do serviço' });

    const advanced = el('details', { class: 'drawer' }, [
      el('summary', { class: 'drawer__toggle' }, [
        el('span', { text: 'Opções avançadas (repetição, data protegida, título)' }),
        el('span', { class: 'drawer__chevron', 'aria-hidden': 'true', text: '▾' }),
      ]),
      el('div', { class: 'drawer__body' }, [
        el('p', {
          class: 'assign-note',
          text: 'A repetição fica preparada, mas não é ativada sozinha: enquanto a frequência dos clientes fixos não estiver confirmada, marque "Sem repetição".',
        }),
        field({ label: 'Repetir', control: recurrenceSelect, forId: 'novo-recorrencia' }),
        el('label', { class: 'check' }, [recurrenceConfirmed, el('span', { text: 'Confirmar a repetição (só com frequência escolhida)' })]),
        field({ label: 'Repetir até', control: recurrenceEnd, forId: 'novo-recorrencia-fim', hint: 'Opcional.' }),
        el('label', { class: 'check' }, [protectedCheck, el('span', { text: '🔒 Data protegida (compromisso fixo do cliente)' })]),
        field({ label: 'Título interno', control: titleInput, forId: 'novo-titulo', hint: 'Se ficar vazio, usa o nome do cliente.' }),
      ]),
    ]);

    function syncMode() {
      const pending = asRequest.checked;
      dateInput.disabled = pending;
      startInput.disabled = pending;
      endInput.disabled = pending;
      picker.node.setAttribute('aria-disabled', String(pending));
      submit.textContent = pending ? 'Criar pendência' : 'Salvar na agenda';
    }
    asRequest.addEventListener('change', syncMode);
    syncMode();

    const form = el('form', { class: 'grid', novalidate: true }, [
      el('div', { class: 'grid grid--2' }, [
        field({ label: 'Cliente', control: clientSelect, forId: 'novo-cliente' }),
        field({ label: 'Data', control: dateInput, forId: 'novo-data' }),
        field({ label: 'Horário inicial', control: startInput, forId: 'novo-inicio' }),
        field({ label: 'Horário final', control: endInput, forId: 'novo-fim' }),
        field({ label: 'Tipo de serviço', control: kindSelect, forId: 'novo-tipo' }),
      ]),
      field({
        label: 'Responsáveis',
        hint: 'Marque um ou vários nomes. Sem horário definido, pode deixar para atribuir depois.',
        control: picker.node,
      }),
      field({ label: 'Observações', control: notesInput, forId: 'novo-observacoes' }),
      el('label', { class: 'check' }, [
        asRequest,
        el('span', { text: 'Ainda não sei a data ou o horário — criar como pendência (amarelo)' }),
      ]),
      advanced,
      errorBox,
      el('div', { class: 'modal__foot' }, [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: closeModal }),
        submit,
      ]),
    ]);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      const client = clientList.find((item) => String(item.id) === clientSelect.value) || null;
      const title = titleInput.value.trim() || (client ? client.name : (kindSelect.value === 'fixo' ? 'Serviço fixo' : 'Serviço extra'));
      const employeeIds = picker.selected();
      submit.disabled = true;

      try {
        if (asRequest.checked) {
          const created = await api.createRequest({
            client_id: client ? client.id : null,
            contact_name: client ? client.name : '',
            description: title,
            notes: notesInput.value.trim(),
            priority: 'normal',
            status: 'novo',
          });
          toast(`Pendência #${created.request.id} criada. Aparece em Pendências para ser agendada.`, 'ok');
          closeModal();
          onSaved?.(created);
          return;
        }

        const hasTime = Boolean(startInput.value && endInput.value);
        if (!hasTime && (startInput.value || endInput.value)) {
          throw new ApiError(422, 'Informe o horário inicial e o final juntos, ou deixe os dois em branco.');
        }
        const created = await api.createTask({
          title,
          date: dateInput.value,
          start_time: hasTime ? startInput.value : null,
          end_time: hasTime ? endInput.value : null,
          time_confirmed: hasTime,
          service_kind: kindSelect.value,
          status: hasTime ? 'confirmado' : 'pendente',
          client_id: client ? client.id : null,
          client_ids: client ? [client.id] : [],
          employee_ids: employeeIds,
          notes: notesInput.value.trim(),
          protected_date: protectedCheck.checked,
          protected_reason: protectedCheck.checked ? 'Compromisso fixo do cliente' : '',
          recurrence: recurrenceSelect.value || null,
          recurrence_confirmed: recurrenceConfirmed.checked && Boolean(recurrenceSelect.value),
          recurrence_end_date: recurrenceEnd.value || null,
        });
        toast(`Serviço #${created.task.id} salvo na agenda.`, 'ok');
        closeModal();
        onSaved?.(created);
      } catch (err) {
        submit.disabled = false;
        if (err instanceof ApiError && err.status === 409) {
          errorBox.textContent = `${err.message} Escolha outro horário ou outros responsáveis.`;
        } else {
          errorBox.textContent = errorMessage(err);
        }
        errorBox.hidden = false;
      }
    });

    openModal({ title: date ? `Novo agendamento — ${dates.formatCardDate(date)}` : 'Novo agendamento', body: form, size: 'wide' });
  };
  build();
}

/* -------------------------------------------------------- módulo Configurações */

/**
 * Configurações reúne o que não é operação diária: resumo dos dados reais,
 * atividade recente, sessão, senha, ativação da conta e saída. Substitui os
 * painéis técnicos de V1.0 (Visão geral / Calendário / Sair) sem perder função.
 */
export function renderSettings(container, ctx = {}) {
  const { onRequireAuth = null, onLoggedOut = null, onActivate = null, adminActivated = null } = ctx;
  clear(container);
  const session = getSession();
  const overviewSlot = el('div', { class: 'grid', 'data-settings-overview': 'true' });

  const actions = el('div', { class: 'row-item__actions' }, [
    el('button', {
      class: 'btn btn--outline',
      type: 'button',
      text: 'Alterar senha',
      onClick: () => openPasswordModal({ onRequireAuth }),
    }),
    adminActivated === false
      ? el('button', {
        class: 'btn btn--outline',
        type: 'button',
        'data-action': 'activate',
        text: 'Ativar conta com token',
        onClick: () => onActivate?.(),
      })
      : null,
    el('button', {
      class: 'btn btn--danger',
      type: 'button',
      'data-action': 'logout',
      text: 'Sair',
      onClick: async () => { await handleLogout({ onLoggedOut }); },
    }),
  ]);

  container.append(
    el('div', { class: 'panel__head' }, [el('h2', { class: 'panel__title', text: 'Configurações' })]),
    el('div', { class: 'card' }, [
      el('h3', { class: 'card__title', text: 'Sessão' }),
      el('p', { class: 'muted', text: session ? `Conectado como ${session.username}${session.expires_at ? ` · sessão até ${new Date(session.expires_at).toLocaleString(dates.LOCALE)}` : ''}` : 'Sem sessão ativa.' }),
      actions,
    ]),
    el('p', {
      class: 'muted',
      text: 'Resumo dos dados, próximos serviços, conflitos de horário e atividade recente.',
    }),
    overviewSlot,
  );

  // renderOverview já traz contadores, próximos serviços, conflitos e auditoria.
  (async () => {
    try {
      await renderOverview(overviewSlot);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onRequireAuth?.();
    }
  })();
}

/* Reexportados de auth.js: app.js e as suítes usam-nos a partir deste módulo. */
export { openPasswordModal, getSession, errorMessage };
