'use strict';

/* Faxina Reservas — aplicación de escritura de Bertha.
   El código privado abre UNA sesión (cookie HttpOnly); nunca se guarda en
   localStorage/sessionStorage/URL. Ninguna función administrativa aquí. */

const API_BASE = location.hostname.endsWith('github.io') ? 'https://faxinacalendar-backend.vercel.app' : '';
const CSRF = { 'X-Requested-With': 'XMLHttpRequest' };

const viewAcesso = document.querySelector('#view-acesso');
const viewApp = document.querySelector('#view-app');
const viewSucesso = document.querySelector('#view-sucesso');
const formAcesso = document.querySelector('#form-acesso');
const acessoStatus = document.querySelector('#acesso-status');
const form = document.querySelector('#reserva');
const statusEl = document.querySelector('#status');
const chipsBox = document.querySelector('#responsaveis');
const botaoSair = document.querySelector('#sair');

let pendingId = null;
let pendingBody = null;
let sending = false;
let employees = [];

function show(view) {
  for (const candidate of [viewAcesso, viewApp, viewSucesso]) candidate.hidden = candidate !== view;
  botaoSair.hidden = view !== viewApp;
}

function setStatus(el, text, kind) {
  el.textContent = text || '';
  el.classList.toggle('status--error', kind === 'error');
  el.classList.toggle('status--ok', kind === 'ok');
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers['Content-Type'] = 'application/json';
  if (options.method && options.method !== 'GET') Object.assign(headers, CSRF);
  const response = await fetch(API_BASE + path, { credentials: 'include', ...options, headers });
  let payload = null;
  try { payload = await response.json(); } catch (_) { /* cuerpo no-JSON */ }
  return { response, payload };
}

/* ------------------------------------------------------------ sesión */

async function refreshSession() {
  try {
    const { response, payload } = await api('/api/reservas/session');
    if (response.ok) {
      show(viewApp);
      loadEmployees();
      return true;
    }
    show(viewAcesso);
    if (response.status === 401 && acessoStatus.textContent === '') {
      setStatus(acessoStatus, payload?.error || 'Informe o código de acesso.', null);
    }
    return false;
  } catch (_) {
    show(viewAcesso);
    setStatus(acessoStatus, 'Sem conexão para verificar a sessão. Tente novamente.', 'error');
    return false;
  }
}

formAcesso.addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = document.querySelector('#codigo').value.trim();
  if (!key) { setStatus(acessoStatus, 'Informe o código de acesso.', 'error'); return; }
  const button = formAcesso.querySelector('button[type="submit"]');
  button.disabled = true;
  setStatus(acessoStatus, 'Entrando…', null);
  try {
    const { response, payload } = await api('/api/reservas/session', {
      method: 'POST',
      body: JSON.stringify({ key }),
    });
    if (!response.ok) throw new Error(payload?.error || 'Não foi possível entrar.');
    document.querySelector('#codigo').value = '';
    setStatus(acessoStatus, '', null);
    show(viewApp);
    loadEmployees();
  } catch (err) {
    setStatus(acessoStatus, err.message, 'error');
  } finally {
    button.disabled = false;
  }
});

botaoSair.addEventListener('click', async () => {
  try { await api('/api/reservas/logout', { method: 'POST' }); } catch (_) { /* melhor esforço */ }
  show(viewAcesso);
});

/* -------------------------------------------------- responsáveis reais */

async function loadEmployees() {
  if (employees.length) return;
  try {
    const { response, payload } = await api('/api/employees');
    if (!response.ok) throw new Error(payload?.error || 'resposta inválida');
    employees = (payload.employees || []).filter((employee) => employee.active);
  } catch (_) {
    employees = [];
  }
  chipsBox.textContent = '';
  if (!employees.length) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Funcionários indisponíveis agora; você pode enviar sem sugestões.';
    chipsBox.append(hint);
    return;
  }
  for (const employee of employees) {
    const label = document.createElement('label');
    label.className = 'chip';
    label.setAttribute('aria-pressed', 'false');
    label.style.color = employee.color || 'currentColor';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = String(employee.id);
    box.dataset.employeeName = employee.name;
    box.addEventListener('change', () => label.setAttribute('aria-pressed', String(box.checked)));
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.style.color = 'var(--ink)';
    name.textContent = employee.name;
    label.append(box, dot, name);
    chipsBox.append(label);
  }
}

function selectedEmployees() {
  return [...chipsBox.querySelectorAll('input:checked')].map((box) => ({
    id: Number(box.value),
    name: box.dataset.employeeName,
  }));
}

/* ---------------------------------------------------------- formulário */

function formData() {
  const data = Object.fromEntries(new FormData(form));
  data.responsaveis = selectedEmployees();
  return data;
}

function whatsappText(data) {
  const date = data.data ? data.data.split('-').reverse().join('/') : 'A confirmar';
  return [
    'NOVA RESERVA — BERTHA',
    'Cliente: ' + data.cliente.trim(),
    'Data: ' + date,
    'Início: ' + (data.inicio || 'A confirmar'),
    'Fim: ' + (data.fim || 'A confirmar'),
    'Endereço: ' + (data.endereco.trim() || 'A confirmar'),
    'Tipo: ' + data.tipo,
    'Responsáveis sugeridos: ' + (data.responsaveis.length ? data.responsaveis.map((item) => item.name).join(', ') : 'A confirmar'),
    'Estado: Pendente de confirmação',
    'Observações: ' + (data.obs.trim() || '—'),
  ].join('\n');
}

function validate(data) {
  if (!data.cliente.trim()) return 'Informe o nome do cliente.';
  if (Boolean(data.inicio) !== Boolean(data.fim)) return 'Informe os dois horários ou deixe ambos em branco.';
  if (data.inicio && data.fim && data.fim <= data.inicio) return 'O horário final deve ser posterior ao inicial.';
  return null;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (sending) return; // T12: doble clic → un único envío
  const data = formData();
  const problem = validate(data);
  if (problem) { setStatus(statusEl, problem, 'error'); return; }
  const snapshot = JSON.stringify(data);
  if (pendingBody !== snapshot) {
    pendingId = crypto.randomUUID();
    pendingBody = snapshot;
  }
  sending = true;
  const button = form.querySelector('#enviar');
  button.disabled = true;
  setStatus(statusEl, 'Enviando…', null);
  try {
    const { response, payload } = await api('/api/reservas', {
      method: 'POST',
      body: JSON.stringify({
        cliente: data.cliente.trim(),
        data: data.data || null,
        inicio: data.inicio || null,
        fim: data.fim || null,
        endereco: data.endereco.trim(),
        tipo: data.tipo,
        responsaveis: data.responsaveis.map((item) => item.id),
        obs: data.obs.trim(),
        request_id: pendingId,
      }),
    });
    if (response.status === 401) {
      setStatus(acessoStatus, payload?.error || 'Sessão expirada. Informe o código novamente.', 'error');
      show(viewAcesso);
      return;
    }
    if (!response.ok) throw new Error(payload?.error || 'Não foi possível enviar.');
    const detail = document.querySelector('#sucesso-detail');
    detail.textContent = `Nº ${payload.id} · ${data.cliente.trim()} · ${data.data ? data.data.split('-').reverse().join('/') : 'data a confirmar'}. O administrador verá a reserva em Pendências.`;
    pendingId = null;
    pendingBody = null;
    form.reset();
    for (const box of chipsBox.querySelectorAll('input:checked')) {
      box.checked = false;
      box.closest('.chip')?.setAttribute('aria-pressed', 'false');
    }
    setStatus(statusEl, '', null);
    show(viewSucesso);
  } catch (err) {
    // Falha de rede: o formulário e o request_id se conservam (reintento seguro).
    setStatus(statusEl, 'Envio não confirmado. ' + err.message + ' Consulte o administrador antes de repetir.', 'error');
  } finally {
    sending = false;
    button.disabled = false;
  }
});

document.querySelector('#outra').addEventListener('click', () => {
  show(viewApp);
  document.querySelector('#f-cliente').focus();
});

document.querySelector('#whatsapp').addEventListener('click', () => {
  const data = formData();
  const problem = validate(data);
  if (problem) { setStatus(statusEl, problem, 'error'); return; }
  setStatus(statusEl, 'Confirme o envio no WhatsApp. A agenda não foi atualizada automaticamente.', null);
  window.location.assign('https://wa.me/?text=' + encodeURIComponent(whatsappText(data)));
});

document.querySelector('#copiar').addEventListener('click', async () => {
  const data = formData();
  const problem = validate(data);
  if (problem) { setStatus(statusEl, problem, 'error'); return; }
  try {
    await navigator.clipboard.writeText(whatsappText(data));
    setStatus(statusEl, 'Reserva copiada. Cole a mensagem no WhatsApp.', 'ok');
  } catch (_) {
    setStatus(statusEl, 'Não foi possível copiar. Use Enviar pelo WhatsApp.', 'error');
  }
});

/* Service Worker mínimo: sólo la carcasa pública de /reservas/ (los navegadores
   móviles lo exigen para ofrecer «Instalar aplicación»). Jamás intercepta la API
   ni guarda credenciales; el alcance no toca la agenda. */
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      /* Sin SW la aplicación sigue funcionando: sólo cambia el aviso de instalación. */
    });
  });
}

refreshSession();
