// Autenticação administrativa real (servidor + Neon). Não há sessão simulada:
// o token vem da API e cada requisição administrativa é revalidada no servidor.

import { api, ApiError, getToken, setToken } from './api.js';
import { el, qs, clear, toast, openModal, closeModal, field } from './dom.js';

const state = {
  config: null,
  session: null,
  listeners: new Set(),
};

export function onChange(fn) {
  state.listeners.add(fn);
  return () => state.listeners.delete(fn);
}

function emit() {
  for (const fn of state.listeners) {
    try {
      fn({ config: state.config, session: state.session });
    } catch (err) {
      console.error('[auth] listener falhou', err);
    }
  }
}

export function getSession() {
  return state.session;
}

export function getConfig() {
  return state.config;
}

export async function loadConfig() {
  try {
    state.config = await api.config();
  } catch (err) {
    state.config = { admin_user: 'adminfaxina', admin_activated: null, bootstrap_available: null, refresh_seconds: 60 };
  }
  return state.config;
}

export async function refreshSession() {
  if (!getToken()) {
    state.session = null;
    emit();
    return null;
  }
  try {
    const session = await api.session();
    state.session = session.authenticated ? session : null;
    if (!session.authenticated) setToken(null);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) setToken(null);
    state.session = null;
  }
  emit();
  return state.session;
}

export async function doLogin(username, password) {
  const result = await api.login(username.trim(), password);
  setToken(result.token);
  state.session = { authenticated: true, username: result.username, expires_at: result.expires_at, session_id: result.session_id };
  emit();
  return result;
}

export async function doLogout() {
  try {
    await api.logout();
  } catch (err) {
    // Mesmo se a rede falhar, a sessão local é descartada.
    console.warn('[auth] logout remoto falhou', err);
  }
  setToken(null);
  state.session = null;
  emit();
}

/* ------------------------------------------------------- formulário login */

export function loginForm({ onDone } = {}) {
  const usernameInput = el('input', { class: 'input', id: 'login-usuario', type: 'text', autocomplete: 'username', required: true, value: state.config?.admin_user || 'adminfaxina' });
  const passwordInput = el('input', { class: 'input', id: 'login-senha', type: 'password', autocomplete: 'current-password', required: true });
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary btn--block', type: 'submit', text: 'Entrar' });

  const form = el('form', { class: 'grid', novalidate: true }, [
    field({ label: 'Usuário', control: usernameInput, forId: 'login-usuario' }),
    field({
      label: 'Senha',
      control: passwordInput,
      forId: 'login-senha',
      hint: state.config?.admin_activated === false
        ? 'A senha ainda não foi definida pelo proprietário.'
        : 'Apenas o administrador possui acesso. Não existe cadastro público.',
    }),
    errorBox,
    submit,
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    submit.disabled = true;
    submit.textContent = 'Verificando…';
    try {
      await doLogin(usernameInput.value, passwordInput.value);
      toast('Sessão administrativa iniciada.', 'ok');
      closeModal();
      onDone?.();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Falha ao entrar.';
      errorBox.textContent = err.status === 423
        ? `${message}`
        : err.status === 429
          ? `${message} (${err.details?.retry_after_minutes || 15} minutos)`
          : message;
      if (err.details?.remaining_attempts !== undefined) {
        errorBox.textContent += ` Tentativas restantes: ${err.details.remaining_attempts}.`;
      }
      errorBox.hidden = false;
      passwordInput.value = '';
      passwordInput.focus();
    } finally {
      submit.disabled = false;
      submit.textContent = 'Entrar';
    }
  });

  return form;
}

/* --------------------------------------------- ativação por token único */

export function activationForm({ onDone } = {}) {
  const tokenInput = el('input', { class: 'input', id: 'ativ-token', type: 'text', autocomplete: 'one-time-code', spellcheck: 'false', required: true, placeholder: 'FXN-…' });
  const passInput = el('input', { class: 'input', id: 'ativ-senha', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const confirmInput = el('input', { class: 'input', id: 'ativ-confirmar', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary btn--block', type: 'submit', text: 'Ativar conta' });

  const form = el('form', { class: 'grid', novalidate: true }, [
    el('div', { class: 'alert alert--warn' }, [
      el('strong', { text: 'Ativação única. ' }),
      'Defina a senha do administrador com o token temporário entregue pelo canal privado. O token é de um só uso e expira; depois de ativado, ninguém mais consegue usá-lo.',
    ]),
    field({ label: 'Token de ativação', control: tokenInput, forId: 'ativ-token' }),
    field({
      label: 'Nova senha',
      control: passInput,
      forId: 'ativ-senha',
      hint: 'Mínimo 10 caracteres, com letras e números, sem espaços.',
    }),
    field({ label: 'Confirmar senha', control: confirmInput, forId: 'ativ-confirmar' }),
    errorBox,
    submit,
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    if (passInput.value !== confirmInput.value) {
      errorBox.textContent = 'As senhas não conferem.';
      errorBox.hidden = false;
      return;
    }
    submit.disabled = true;
    submit.textContent = 'Ativando…';
    try {
      await api.bootstrap(tokenInput.value.trim(), passInput.value);
      toast('Conta ativada. Entre com a nova senha.', 'ok');
      closeModal();
      state.config = await loadConfig();
      emit();
      onDone?.();
    } catch (err) {
      errorBox.textContent = err instanceof ApiError ? err.message : 'Falha ao ativar a conta.';
      errorBox.hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = 'Ativar conta';
    }
  });

  return form;
}

/* ------------------------------------------------ troca de senha (logado) */

export function passwordForm({ onDone } = {}) {
  const current = el('input', { class: 'input', id: 'senha-atual', type: 'password', autocomplete: 'current-password', required: true });
  const next = el('input', { class: 'input', id: 'senha-nova', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const confirm = el('input', { class: 'input', id: 'senha-confirmar', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 });
  const errorBox = el('p', { class: 'alert alert--error', hidden: true, role: 'alert' });
  const submit = el('button', { class: 'btn btn--primary', type: 'submit', text: 'Atualizar senha' });

  const form = el('form', { class: 'grid', novalidate: true }, [
    el('p', { class: 'muted', text: 'Ao trocar a senha, todas as sessões abertas são encerradas.' }),
    field({ label: 'Senha atual', control: current, forId: 'senha-atual' }),
    field({ label: 'Nova senha', control: next, forId: 'senha-nova', hint: 'Mínimo 10 caracteres, com letras e números, sem espaços.' }),
    field({ label: 'Confirmar nova senha', control: confirm, forId: 'senha-confirmar' }),
    errorBox,
    submit,
  ]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    if (next.value !== confirm.value) {
      errorBox.textContent = 'As senhas não conferem.';
      errorBox.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      await api.changePassword(current.value, next.value);
      toast('Senha atualizada. Entre novamente.', 'ok');
      setToken(null);
      state.session = null;
      emit();
      closeModal();
      onDone?.();
    } catch (err) {
      errorBox.textContent = err instanceof ApiError ? err.message : 'Falha ao atualizar a senha.';
      errorBox.hidden = false;
      submit.disabled = false;
    }
  });

  return form;
}

export function openLoginModal({ onDone } = {}) {
  openModal({
    title: 'Acesso administrativo',
    body: loginForm({ onDone }),
  });
}

export function openActivationModal({ onDone } = {}) {
  openModal({
    title: 'Ativar conta administrativa',
    body: activationForm({ onDone }),
  });
}

export function openPasswordModal({ onDone } = {}) {
  openModal({
    title: 'Trocar senha',
    body: passwordForm({ onDone }),
  });
}

export function renderLoginView(container, { onDone } = {}) {
  clear(container);
  const status = el('p', { class: 'alert alert--warn', role: 'status' });
  container.append(loginForm({ onDone }));

  api.adminStatus()
    .then((info) => {
      if (!info.activated) {
        status.textContent = 'Esta instalação ainda não foi ativada. Use o token de ativação temporário para definir a senha do administrador.';
        const activate = el('button', {
          class: 'btn btn--outline btn--block',
          type: 'button',
          text: 'Ativar conta com token',
          onClick: () => openActivationModal({ onDone }),
        });
        container.prepend(el('div', { class: 'grid' }, [status, activate]));
      }
    })
    .catch(() => {
      status.textContent = 'Não foi possível consultar o estado da conta administrativa.';
      container.append(status);
    });
}

export { qs };
