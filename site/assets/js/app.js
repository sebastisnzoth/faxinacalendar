// Agenda de Faxinas — orquestração do frontend (V1.1).
//
// Duas portas de entrada no mesmo aplicativo:
//   1. consulta da equipe (sem login, somente leitura) — começa por "Selecione seu nome";
//   2. administração — ao entrar abre DIRETO a agenda semanal, com indicadores e
//      atribuição de responsáveis a partir de cada cartão.
//
// Nada é gravado no navegador além do token de sessão (sessionStorage), que some
// ao fechar a aba.

import { api, ApiError } from './api.js';
import { el, qs, clear, toast, openModal, closeModal, personChip, spinner } from './dom.js';
import * as dates from './dates.js';
import { render as renderCalendar, renderAvailability, rangeFor, shiftDate, periodLabel, serviceBadges, timeLabel } from './calendar.js';
import { loadConfig, refreshSession, getSession, onChange, openActivationModal, renderLoginView } from './auth.js';
import {
  renderIndicators, renderAgenda, renderEmployees, renderClients, renderRequests, renderSettings,
  errorMessage,
} from './admin.js';

const dom = {
  status: qs('#status-conexao'),
  statusLabel: qs('#status-conexao .pill__label'),
  adminButton: qs('#btn-admin'),
  adminButtonLabel: qs('#btn-admin span'),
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
  picker: qs('#selecione-nome'),
  nextHint: qs('#proxima-data'),
  emptyNotice: qs('#aviso-vazio'),
  errorNotice: qs('#aviso-erro'),
  lastUpdate: qs('#ultima-atualizacao'),
  indicators: qs('#indicadores'),
  tabs: qs('.tabs'),
  panels: {
    agenda: qs('#panel-agenda'),
    employees: qs('#panel-employees'),
    clients: qs('#panel-clients'),
    requests: qs('#panel-requests'),
    settings: qs('#panel-settings'),
  },
  adminUser: qs('#admin-usuario'),
  adminExpires: qs('#admin-expira'),
  adminMsg: qs('#admin-msg'),
  backToPublic: qs('#btn-voltar-publico'),
};

const state = {
  mode: 'week',
  date: dates.todayISO(),
  employeeId: '',
  tasks: [],
  employees: [],
  lastSync: null,
  connection: 'idle',
  refreshSeconds: 60,
  adminPanel: 'agenda',
  refreshing: false,
  availability: null,
  nextPublicDate: null,
  nextPublicCheckedAt: 0,
  config: null,
};

/** Módulos da administração (V1.1): nada de painéis técnicos soltos. */
const PANELS = ['agenda', 'employees', 'clients', 'requests', 'settings'];
const panelControllers = {};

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

/**
 * "Selecione seu nome": a primeira coisa que a pessoa vê na consulta da equipe.
 * Todos | Mirna | Melisa | Naty | Tony — os nomes reais vindos da API.
 */
function paintEmployees() {
  clear(dom.employeeSelect);
  dom.employeeSelect.append(el('option', { value: '', text: 'Todos' }));
  clear(dom.employeeChips);

  dom.employeeChips.append(el('button', {
    class: `chip${state.employeeId === '' ? ' is-active' : ''}`,
    type: 'button',
    'data-employee': '',
    'aria-pressed': String(state.employeeId === ''),
    text: 'Todos',
    onClick: () => { state.employeeId = ''; paintEmployees(); loadPublic(); },
  }));

  for (const employee of state.employees) {
    const value = String(employee.id);
    dom.employeeSelect.append(el('option', {
      value,
      text: employee.name,
      selected: value === state.employeeId,
    }));

    dom.employeeChips.append(el('button', {
      class: `chip${value === state.employeeId ? ' is-active' : ''}${employee.active ? '' : ' chip--off'}`,
      type: 'button',
      'data-employee': value,
      'data-employee-name': employee.name,
      'aria-pressed': String(value === state.employeeId),
      onClick: () => {
        state.employeeId = value === state.employeeId ? '' : value;
        paintEmployees();
        loadPublic();
      },
    }, [
      el('span', { class: 'chip__dot', style: { background: employee.color }, 'aria-hidden': 'true' }),
      el('span', { text: employee.name }),
    ]));
  }

  dom.picker.hidden = false;
}

/**
 * Próxima data com serviços agendados. Serve de atalho quando o período
 * consultado está vazio, para que a tela nunca sugira "não há registros".
 */
async function refreshNextPublicDate(force = false) {
  const age = Date.now() - state.nextPublicCheckedAt;
  if (!force && state.nextPublicCheckedAt && age < 10 * 60 * 1000) return state.nextPublicDate;
  try {
    const from = dates.todayISO();
    const res = await api.calendar({ from, to: dates.addDays(from, 90) });
    const upcoming = (res.tasks || []).map((task) => task.date).sort();
    state.nextPublicDate = upcoming.length ? upcoming[0] : null;
    state.nextPublicCheckedAt = Date.now();
  } catch (_) {
    /* sem próxima data: os estados vazios continuam explicativos */
  }
  return state.nextPublicDate;
}

function paintNextHint(hasTasks) {
  const next = state.nextPublicDate;
  if (hasTasks || !next) {
    dom.nextHint.hidden = true;
    clear(dom.nextHint);
    return;
  }
  clear(dom.nextHint);
  dom.nextHint.append(
    el('span', { class: 'next-hint__text', text: `Nenhum serviço neste período. Próximo serviço: ${dates.formatCardDate(next)}.` }),
    el('button', {
      class: 'btn btn--primary',
      type: 'button',
      'data-action': 'go-next',
      text: `Ir para ${dates.formatMedium(next)}`,
      onClick: () => { state.date = next; state.mode = 'day'; loadPublic(); },
    }),
  );
  dom.nextHint.hidden = false;
}

function showTaskDetail(task) {
  openModal({
    title: task.title,
    body: el('div', { class: 'grid' }, [
      el('div', { class: 'task-card__badges' }, serviceBadges(task)),
      el('p', {}, [el('strong', { text: 'Data: ' }), el('span', { text: dates.formatCardDate(task.date) })]),
      el('p', {}, [el('strong', { text: 'Horário: ' }), el('span', { text: timeLabel(task) })]),
      task.protected_date
        ? el('p', { class: 'alert alert--warn', role: 'note', text: task.protected_reason || '🔒 Serviço fixo: a data deste cliente não muda.' })
        : null,
      task.occurrence
        ? el('p', { class: 'muted', text: `Ocorrência de um serviço recorrente (origem em ${dates.formatLong(task.anchor_date)}).` })
        : null,
      task.location
        ? el('p', {}, [el('strong', { text: 'Local: ' }), el('span', { text: task.location })])
        : el('p', { class: 'muted', text: 'Local não informado nesta consulta.' }),
      el('div', {}, [
        el('strong', { text: 'Responsáveis:' }),
        el('div', { class: 'task-card__people', style: { marginTop: '6px' } },
          (task.employees || []).length
            ? (task.employees || []).map((person) => personChip(person))
            : [el('span', { class: 'svc__state svc__state--none', 'data-unassigned': 'true' }, [
              el('span', { 'aria-hidden': 'true', text: '⚠️' }),
              el('span', { text: 'Sem responsável' }),
            ])]),
      ]),
      task.description ? el('p', {}, [el('strong', { text: 'Descrição: ' }), el('span', { text: task.description })]) : null,
      task.notes ? el('p', {}, [el('strong', { text: 'Observações: ' }), el('span', { text: task.notes })]) : null,
    ]),
    footer: el('button', { class: 'btn btn--primary btn--block', type: 'button', text: 'Fechar', onClick: closeModal }),
  });
}

async function loadPublic(silent = false) {
  if (state.refreshing) {
    // Já há uma recarga em curso: em vez de DESCARTAR o pedido do utilizador
    // (mudar de data ou de filtro no meio de um fetch ficava sem efeito até à
    // próxima ação), fica registado e executa-se assim que a recarga terminar.
    state.reloadWanted = true;
    return;
  }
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
      const [grid, employees, nextDate] = await Promise.all([
        api.availability({ from: weekRange.from, to: weekRange.to, employee_id: state.employeeId || null }),
        state.employees.length ? Promise.resolve({ employees: state.employees }) : api.employees({}),
        refreshNextPublicDate(),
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
      paintNextHint((grid.employees || []).length > 0);
      markSynced();
      return;
    }

    const range = rangeFor(state.mode, state.date);
    const [calendar, employees, nextDate] = await Promise.all([
      api.calendar({ from: range.from, to: range.to, employee_id: state.employeeId || null }),
      state.employees.length ? Promise.resolve({ employees: state.employees }) : api.employees({}),
      refreshNextPublicDate(),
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
      nextDate,
      onGoNext: (day) => { state.date = day; state.mode = 'day'; loadPublic(); },
      onPickDay: (day) => {
        state.date = day;
        state.mode = 'day';
        loadPublic();
      },
    });

    const selectedName = state.employees.find((e) => String(e.id) === state.employeeId)?.name || null;
    if (state.tasks.length === 0 && state.mode !== 'week') {
      dom.emptyNotice.textContent = selectedName
        ? `Nenhum serviço de ${selectedName} neste período.`
        : 'Nenhum serviço neste período.';
      dom.emptyNotice.hidden = false;
    } else {
      dom.emptyNotice.hidden = true;
    }
    paintNextHint(state.tasks.length > 0);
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
    if (state.reloadWanted) {
      state.reloadWanted = false;
      loadPublic(true);
    }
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

/* ------------------------------------------------------------ administração */

function showView(name) {
  dom.publicView.hidden = name !== 'public';
  dom.adminView.hidden = name !== 'admin';
  dom.loginView.hidden = name !== 'login';
  dom.adminButton.hidden = name === 'admin';
  if (dom.adminButtonLabel) {
    dom.adminButtonLabel.textContent = getSession() ? 'Administração' : 'Entrar';
  }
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

/** Indicadores: cada número é um atalho para os seus registros. */
function openIndicator(item) {
  if (!item) return;
  const view = item.action?.view;
  if (view === 'pendencias') {
    selectPanel('requests');
    return;
  }
  if (view === 'funcionarios') {
    selectPanel('employees');
    return;
  }
  selectPanel('agenda', { indicator: item });
}

async function selectPanel(panel, options = {}) {
  if (!PANELS.includes(panel)) panel = 'agenda';
  state.adminPanel = panel;
  for (const button of dom.tabs.querySelectorAll('.tabs__btn')) {
    const active = button.dataset.panel === panel;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  }
  for (const [name, node] of Object.entries(dom.panels)) node.hidden = name !== panel;

  const node = dom.panels[panel];
  try {
    if (panel === 'agenda') {
      // A agenda conserva o seu estado entre visitas ao mesmo módulo.
      if (!panelControllers.agenda) {
        panelControllers.agenda = renderAgenda(node, {
          onRequireAuth: requireAuth,
          onChanged: () => panelControllers.indicators?.reload(),
        });
      } else if (options.indicator) {
        panelControllers.agenda.applyIndicator(options.indicator);
      } else {
        panelControllers.agenda.reload();
      }
    } else if (panel === 'employees') {
      if (!panelControllers.employees) {
        panelControllers.employees = renderEmployees(node, { onRequireAuth: requireAuth });
      }
    } else if (panel === 'clients') {
      if (!panelControllers.clients) panelControllers.clients = renderClients(node, { onRequireAuth: requireAuth });
    } else if (panel === 'requests') {
      if (!panelControllers.requests) panelControllers.requests = renderRequests(node, { onRequireAuth: requireAuth });
      else panelControllers.requests.reload?.();
    } else if (panel === 'settings') {
      renderSettings(node, {
        onRequireAuth: requireAuth,
        onLoggedOut: () => { panelControllers.agenda = null; showView('public'); },
        onActivate: () => openActivationModal({ onDone: () => loadPublic(true) }),
        adminActivated: state.config ? state.config.admin_activated : null,
      });
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) requireAuth();
    else toast(errorMessage(err), 'error');
  }
}

/** Após o login abre-se DIRETO a agenda: sem painéis técnicos intermédios. */
function enterAdmin() {
  const session = getSession();
  if (!session) {
    requireAuth();
    return;
  }
  dom.adminUser.textContent = session.username;
  dom.adminExpires.textContent = session.expires_at ? ` • sessão até ${new Date(session.expires_at).toLocaleString(dates.LOCALE)}` : '';
  showView('admin');
  dom.indicators.hidden = false;
  if (!panelControllers.indicators) {
    panelControllers.indicators = renderIndicators(dom.indicators, { onOpen: openIndicator, onRequireAuth: requireAuth });
  } else {
    panelControllers.indicators.reload();
  }
  selectPanel('agenda');
}

dom.adminButton.addEventListener('click', async () => {
  const session = getSession() || (await refreshSession());
  if (session) enterAdmin();
  else requireAuth();
});

dom.backToPublic.addEventListener('click', () => {
  dom.indicators.hidden = true;
  showView('public');
});

for (const button of dom.tabs.querySelectorAll('.tabs__btn')) {
  button.addEventListener('click', () => selectPanel(button.dataset.panel));
}

/* --------------------------------------------------------------- bootstrap */

async function init() {
  const config = await loadConfig();
  state.config = config;
  state.refreshSeconds = config.refresh_seconds || 60;
  dom.indicators.hidden = true;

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
    // administrativo. Se ele clicou em "Entrar" enquanto a configuração carregava,
    // forçar `showView('public')` esconderia o formulário —e com ele a mensagem de
    // erro de um login inválido— dentro de um antepassado com `hidden`; e chamar
    // `requireAuth()` outra vez reconstruiria o formulário, perdendo o que já foi
    // digitado. As duas coisas aconteceram de verdade (E2E de navegador na V1.0).
    if (globalThis.location.hash === '#admin' || globalThis.location.hash === '#login') {
      requireAuth();
    } else {
      showView('public');
    }
  }

  // Atalho para a próxima data com serviços, mesmo antes de precisar dele.
  refreshNextPublicDate(true).then(() => {
    if (!dom.publicView.hidden) paintNextHint(state.tasks.length > 0);
  });

  // Atualização automática da agenda (padrão: 60 s).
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
      'data-action': 'activate',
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

export { showTaskDetail, loadPublic, selectPanel, state };
