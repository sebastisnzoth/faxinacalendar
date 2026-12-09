// Faxina Calendar — orquestração do frontend.
// Vista pública (somente leitura) + painel administrativo autenticado.

import { api, ApiError } from './api.js';
import { el, qs, clear, toast, openModal, closeModal, personChip, spinner } from './dom.js';
import * as dates from './dates.js';
import { render as renderCalendar, renderAvailability, rangeFor, shiftDate, periodLabel, serviceBadges, timeLabel } from './calendar.js';
import { loadConfig, refreshSession, getSession, onChange, openLoginModal, openActivationModal, openPasswordModal, renderLoginView } from './auth.js';
import { renderOverview, renderEmployees, renderTasks, renderAdminCalendar, renderClients, renderRequests, renderAvailabilityAdmin, handleLogout, errorMessage } from './admin.js';

const dom = {
  status: qs('#status-conexao'),
  statusLabel: qs('#status-conexao .pill__label'),
  adminButton: qs('#btn-admin'),
  publicView: qs('#view-publico'),
  adminView: qs('#view-admin'),
  loginView: qs('#view-login'),
  loginSlot: qs('#login-slot'),
  calendar: qs('#calendario'),
  periodLabel: qs('#rotulo-periodo'),
  dateInput: qs('#input-data'),
  todayButton: qs('#btn-hoje'),
  prevButton: qs('#btn-anterior'),
  nextButton: qs('#btn-seguinte'),
  employeeSelect: qs('#select-funcionario'),
  employeeChips: qs('#chips-funcionarios'),
  emptyNotice: qs('#aviso-vazio'),
  errorNotice: qs('#aviso-erro'),
  lastUpdate: qs('#ultima-atualizacao'),
  tabs: qs('.tabs'),
  panels: {
    overview: qs('#panel-overview'),
    employees: qs('#panel-employees'),
    clients: qs('#panel-clients'),
    tasks: qs('#panel-tasks'),
    requests: qs('#panel-requests'),
    availability: qs('#panel-availability'),
    calendar: qs('#panel-calendar'),
  },
  adminUser: qs('#admin-usuario'),
  adminExpires: qs('#admin-expira'),
  adminMsg: qs('#admin-msg'),
  backToPublic: qs('#btn-voltar-publico'),
};

const state = {
  mode: 'day',
  date: dates.todayISO(),
  employeeId: '',
  tasks: [],
  employees: [],
  lastSync: null,
  connection: 'idle',
  refreshSeconds: 60,
  adminPanel: 'overview',
  refreshing: false,
  availability: null,
};

/* ------------------------------------------------------ status de conexão */

function setStatus(kind, label) {
  state.connection = kind;
  dom.status.className = `pill pill--${kind}`;
  dom.statusLabel.textContent = label;
}

function markSynced() {
  state.lastSync = Date.now();
  setStatus('ok', navigator.onLine ? 'Conectado' : 'Sem conexão');
  paintLastUpdate();
}

function paintLastUpdate() {
  if (!state.lastSync) {
    dom.lastUpdate.textContent = 'Aguardando primeira sincronização';
    return;
  }
  dom.lastUpdate.textContent = `Última atualização: ${dates.relativeTime(new Date(state.lastSync).toISOString())} (${new Date(state.lastSync).toLocaleTimeString(dates.LOCALE)})`;
}

globalThis.setInterval(paintLastUpdate, 15000);

globalThis.addEventListener('online', () => {
  setStatus('loading', 'Reconectando…');
  loadPublic(true);
});

globalThis.addEventListener('offline', () => setStatus('offline', 'Sem conexão'));

/* --------------------------------------------------------- vista pública */

function paintToolbar() {
  dom.periodLabel.textContent = periodLabel(state.mode, state.date);
  dom.dateInput.value = state.date;
  for (const button of document.querySelectorAll('.seg__btn[data-view]')) {
    const active = button.dataset.view === state.mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
}

function paintEmployees() {
  clear(dom.employeeSelect);
  dom.employeeSelect.append(el('option', { value: '', text: 'Todos os funcionários' }));
  clear(dom.employeeChips);

  for (const employee of state.employees) {
    dom.employeeSelect.append(el('option', {
      value: String(employee.id),
      text: employee.name,
      selected: String(employee.id) === state.employeeId,
    }));

    dom.employeeChips.append(el('button', {
      class: `chip${String(employee.id) === state.employeeId ? ' is-active' : ''}${employee.active ? '' : ' chip--off'}`,
      type: 'button',
      'aria-pressed': String(String(employee.id) === state.employeeId),
      onClick: () => {
        state.employeeId = String(employee.id) === state.employeeId ? '' : String(employee.id);
        paintEmployees();
        loadPublic();
      },
    }, [
      el('span', { class: 'chip__dot', style: { background: employee.color } }),
      el('span', { text: employee.name }),
    ]));
  }
}

function showTaskDetail(task) {
  openModal({
    title: task.title,
    body: el('div', { class: 'grid' }, [
      el('div', { class: 'task-card__badges' }, serviceBadges(task)),
      el('p', {}, [el('strong', { text: 'Data: ' }), el('span', { text: dates.formatLong(task.date) })]),
      el('p', {}, [el('strong', { text: 'Horário: ' }), el('span', { text: timeLabel(task) })]),
      task.protected_date
        ? el('p', { class: 'alert alert--warn', role: 'note', text: task.protected_reason || '🔒 Data protegida: compromisso fixo do cliente. Alterações exigem confirmação do administrador.' })
        : null,
      task.occurrence
        ? el('p', { class: 'muted', text: `Ocorrência de um serviço recorrente (origem em ${dates.formatLong(task.anchor_date)}).` })
        : null,
      task.location
        ? el('p', {}, [el('strong', { text: 'Local: ' }), el('span', { text: task.location })])
        : el('p', { class: 'muted', text: 'Local não informado publicamente.' }),
      el('div', {}, [
        el('strong', { text: 'Responsáveis:' }),
        el('div', { class: 'task-card__people', style: { marginTop: '6px' } },
          (task.employees || []).length
            ? (task.employees || []).map((person) => personChip(person))
            : [el('span', { class: 'muted', 'data-pending': 'responsaveis', text: 'A confirmar — nenhum funcionário informado.' })]),
      ]),
      task.description ? el('p', {}, [el('strong', { text: 'Descrição: ' }), el('span', { text: task.description })]) : null,
      task.notes ? el('p', {}, [el('strong', { text: 'Observações: ' }), el('span', { text: task.notes })]) : null,
    ]),
    footer: el('button', { class: 'btn btn--primary btn--block', type: 'button', text: 'Fechar', onClick: closeModal }),
  });
}

async function loadPublic(silent = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  if (!silent) {
    setStatus('loading', 'Carregando…');
    dom.calendar.setAttribute('aria-busy', 'true');
    if (state.tasks.length === 0) {
      clear(dom.calendar);
      dom.calendar.append(spinner());
    }
  }
  dom.errorNotice.hidden = true;

  try {
    if (state.mode === 'availability') {
      const weekRange = rangeFor('availability', state.date);
      const [grid, employees] = await Promise.all([
        api.availability({ from: weekRange.from, to: weekRange.to, employee_id: state.employeeId || null }),
        state.employees.length ? Promise.resolve({ employees: state.employees }) : api.employees({}),
      ]);
      if (employees?.employees) state.employees = employees.employees;
      state.availability = grid;
      state.refreshSeconds = grid.refresh_seconds || state.refreshSeconds;
      paintToolbar();
      paintEmployees();
      dom.calendar.setAttribute('aria-busy', 'false');
      renderAvailability(dom.calendar, {
        grid,
        onPickDay: (day) => { state.date = day; state.mode = 'day'; loadPublic(); },
      });
      dom.emptyNotice.hidden = true;
      markSynced();
      return;
    }

    const range = rangeFor(state.mode, state.date);
    const [calendar, employees] = await Promise.all([
      api.calendar({ from: range.from, to: range.to, employee_id: state.employeeId || null }),
      state.employees.length ? Promise.resolve({ employees: state.employees }) : api.employees({}),
    ]);

    state.tasks = calendar.tasks || [];
    if (employees?.employees) state.employees = employees.employees;
    state.refreshSeconds = calendar.refresh_seconds || state.refreshSeconds;

    paintToolbar();
    paintEmployees();
    dom.calendar.setAttribute('aria-busy', 'false');

    renderCalendar(dom.calendar, {
      mode: state.mode,
      date: state.date,
      tasks: state.tasks,
      privileged: false,
      onSelect: showTaskDetail,
      onPickDay: (day) => {
        state.date = day;
        state.mode = 'day';
        loadPublic();
      },
    });

    dom.emptyNotice.hidden = state.tasks.length > 0;
    markSynced();
  } catch (err) {
    dom.calendar.setAttribute('aria-busy', 'false');
    if (err instanceof ApiError && err.status === 0) {
      setStatus(navigator.onLine ? 'error' : 'offline', navigator.onLine ? 'Erro de conexão' : 'Sem conexão');
      dom.errorNotice.textContent = navigator.onLine
        ? 'Não foi possível conectar à agenda. Nova tentativa em instantes.'
        : 'Você está sem conexão. Mostrando os últimos dados carregados.';
    } else {
      setStatus('error', 'Erro');
      dom.errorNotice.textContent = err instanceof ApiError ? err.message : 'Erro inesperado ao carregar a agenda.';
    }
    dom.errorNotice.hidden = false;
    if (state.tasks.length === 0) {
      clear(dom.calendar);
      dom.calendar.append(el('p', { class: 'empty', text: 'Agenda indisponível no momento.' }));
    }
  } finally {
    state.refreshing = false;
  }
}

/* -------------------------------------------------------------- navegação */

function setMode(mode) {
  state.mode = mode;
  loadPublic();
}

dom.todayButton.addEventListener('click', () => { state.date = dates.todayISO(); loadPublic(); });
dom.prevButton.addEventListener('click', () => { state.date = shiftDate(state.mode, state.date, -1); loadPublic(); });
dom.nextButton.addEventListener('click', () => { state.date = shiftDate(state.mode, state.date, 1); loadPublic(); });
dom.dateInput.addEventListener('change', () => { if (dom.dateInput.value) { state.date = dom.dateInput.value; loadPublic(); } });
dom.employeeSelect.addEventListener('change', () => { state.employeeId = dom.employeeSelect.value; paintEmployees(); loadPublic(); });

for (const button of document.querySelectorAll('.seg__btn[data-view]')) {
  button.addEventListener('click', () => setMode(button.dataset.view));
}

/* ------------------------------------------------------------ painel admin */

function showView(name) {
  dom.publicView.hidden = name !== 'public';
  dom.adminView.hidden = name !== 'admin';
  dom.loginView.hidden = name !== 'login';
  dom.adminButton.hidden = name === 'admin';
  if (name === 'public') {
    globalThis.location.hash = '';
    loadPublic();
  } else if (name === 'admin') {
    globalThis.location.hash = '#admin';
  } else {
    globalThis.location.hash = '#login';
  }
}

function requireAuth() {
  renderLoginView(dom.loginSlot, { onDone: enterAdmin });
  showView('login');
}

async function selectPanel(panel) {
  state.adminPanel = panel;
  for (const button of dom.tabs.querySelectorAll('.tabs__btn')) {
    const active = button.dataset.panel === panel;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  }
  for (const [name, node] of Object.entries(dom.panels)) node.hidden = name !== panel;

  if (panel === 'logout') {
    await handleLogout({ onLoggedOut: () => showView('public') });
    selectPanel('overview');
    return;
  }

  const node = dom.panels[panel];
  try {
    if (panel === 'overview') await renderOverview(node);
    else if (panel === 'employees') renderEmployees(node, { onRequireAuth: requireAuth });
    else if (panel === 'clients') renderClients(node, { onRequireAuth: requireAuth });
    else if (panel === 'tasks') renderTasks(node, { onRequireAuth: requireAuth });
    else if (panel === 'requests') renderRequests(node, { onRequireAuth: requireAuth });
    else if (panel === 'availability') renderAvailabilityAdmin(node, { onRequireAuth: requireAuth });
    else if (panel === 'calendar') renderAdminCalendar(node, { onRequireAuth: requireAuth });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) requireAuth();
  }
}

function enterAdmin() {
  const session = getSession();
  if (!session) {
    requireAuth();
    return;
  }
  dom.adminUser.textContent = session.username;
  dom.adminExpires.textContent = session.expires_at ? ` • sessão até ${new Date(session.expires_at).toLocaleString(dates.LOCALE)}` : '';
  showView('admin');
  selectPanel(state.adminPanel || 'overview');
}

dom.adminButton.addEventListener('click', async () => {
  const session = getSession() || (await refreshSession());
  if (session) enterAdmin();
  else requireAuth();
});

dom.backToPublic.addEventListener('click', () => showView('public'));

for (const button of dom.tabs.querySelectorAll('.tabs__btn')) {
  button.addEventListener('click', () => selectPanel(button.dataset.panel));
}

/* --------------------------------------------------------------- bootstrap */

async function init() {
  const config = await loadConfig();
  state.refreshSeconds = config.refresh_seconds || 60;

  onChange(({ session }) => {
    if (session && dom.adminView.hidden && dom.loginView.hidden === false) enterAdmin();
    if (!session && !dom.adminView.hidden) requireAuth();
  });

  paintToolbar();
  await refreshSession();

  if (getSession()) {
    enterAdmin();
  } else if (dom.loginView.hidden) {
    // A vista inicial só se decide enquanto o visitante ainda não abriu o acesso
    // administrativo. Se ele clicou em "Admin" enquanto a configuração carregava,
    // forçar `showView('public')` esconderia o formulário —e com ele a mensagem de
    // erro de um login inválido— dentro de um antepassado com `hidden`; e chamar
    // `requireAuth()` outra vez reconstruiria o formulário, perdendo o que já foi
    // digitado. As duas coisas aconteceram de verdade (E2E de navegador).
    if (globalThis.location.hash === '#admin' || globalThis.location.hash === '#login') {
      requireAuth();
    } else {
      showView('public');
    }
  }

  // Atualização automática da agenda pública (padrão: 60 s).
  globalThis.setInterval(() => {
    if (dom.publicView.hidden) return;
    if (document.visibilityState !== 'visible') return;
    loadPublic(true);
  }, state.refreshSeconds * 1000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !dom.publicView.hidden) loadPublic(true);
  });

  // Acesso rápido para o proprietário ativar a conta na primeira visita.
  if (config && config.admin_activated === false) {
    const notice = el('div', { class: 'alert alert--warn', role: 'status' }, [
      el('strong', { text: 'Instalação não ativada. ' }),
      'A administração permanece bloqueada até o proprietário definir a senha com o token de ativação temporário. ',
    ]);
    notice.append(el('button', {
      class: 'btn btn--outline btn--sm',
      type: 'button',
      text: 'Ativar agora',
      onClick: () => openActivationModal({ onDone: () => loadPublic(true) }),
    }));
    dom.publicView.prepend(notice);
  }
}

init().catch((err) => {
  console.error('[faxina] falha na inicialização', err);
  setStatus('error', 'Erro');
  dom.errorNotice.textContent = 'Falha ao iniciar o aplicativo. Recarregue a página.';
  dom.errorNotice.hidden = false;
});

export { showTaskDetail, loadPublic };
