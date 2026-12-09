// Cliente da API do Faxina Calendar.
// O frontend estático (GitHub Pages) nunca recebe credenciais do PostgreSQL:
// toda leitura/escrita passa pela API serverless, que autentica e valida.

const HOST = globalThis.location?.hostname || '';

// Sin atajos de configuración en el cliente: la URL de la API se deduce del origen.
// Existió un override por `localStorage('faxina.api')` que permitía apuntar la app a
// cualquier host; se retiró antes del release porque sólo servía para depurar y
// ampliaba el daño posible de un XSS (la CSP `connect-src` lo habría bloqueado, pero
// la superficie no aporta nada).
function resolveApiBase() {
  if (HOST.endsWith('github.io')) return 'https://faxinacalendar-backend.vercel.app/api';
  return '/api';
}

export const API_BASE = resolveApiBase();

const TOKEN_KEY = 'faxina.token';

export function getToken() {
  try {
    return globalThis.sessionStorage?.getItem(TOKEN_KEY) || null;
  } catch (_) {
    return null;
  }
}

export function setToken(token) {
  try {
    if (token) globalThis.sessionStorage?.setItem(TOKEN_KEY, token);
    else globalThis.sessionStorage?.removeItem(TOKEN_KEY);
  } catch (_) {}
}

export class ApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export async function request(path, { method = 'GET', body = null, auth = false, signal = null, query = null } = {}) {
  const url = new URL(`${API_BASE}${path}`, globalThis.location?.href || 'http://localhost');
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
  }

  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  let res;
  try {
    res = await fetch(url.toString(), {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
      credentials: 'omit', // o token viaja no cabeçalho Authorization
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(0, navigator.onLine === false
      ? 'Sem conexão com a internet.'
      : 'Não foi possível falar com o servidor.');
  }

  let payload = null;
  const text = await res.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch (_) {
      payload = { error: text.slice(0, 200) };
    }
  }

  if (!res.ok) {
    throw new ApiError(res.status, payload?.error || `Erro ${res.status}`, payload?.details || null);
  }
  return payload;
}

/* ------------------------------------------------------------ endpoints */

export const api = {
  config: () => request('/config'),
  health: () => request('/health'),
  calendar: (params) => request('/calendar', { query: params }),
  employees: (params) => request('/employees', { query: params }),
  availability: (params) => request('/availability', { query: params }),
  legend: () => request('/legend'),
  adminStatus: () => request('/admin/status'),

  bootstrap: (token, password) => request('/auth/bootstrap', { method: 'POST', body: { token, password } }),
  login: (username, password) => request('/auth/login', { method: 'POST', body: { username, password } }),
  logout: () => request('/auth/logout', { method: 'POST', auth: true }),
  session: () => request('/auth/session', { auth: true }),
  changePassword: (current_password, new_password) =>
    request('/auth/password', { method: 'POST', auth: true, body: { current_password, new_password } }),

  overview: () => request('/admin/overview', { auth: true }),
  indicators: (params) => request('/admin/indicators', { auth: true, query: params }),
  audit: (limit = 25) => request('/admin/audit', { auth: true, query: { limit } }),
  conflicts: (from, to) => request('/admin/conflicts', { auth: true, query: { from, to } }),

  listEmployees: (params) => request('/admin/employees', { auth: true, query: params }),
  createEmployee: (body) => request('/admin/employees', { method: 'POST', auth: true, body }),
  updateEmployee: (id, body) => request(`/admin/employees/${id}`, { method: 'PATCH', auth: true, body }),
  deleteEmployee: (id) => request(`/admin/employees/${id}`, { method: 'DELETE', auth: true }),
  employeeTasks: (id, params) => request(`/admin/employees/${id}/tasks`, { auth: true, query: params }),

  listTasks: (params) => request('/admin/tasks', { auth: true, query: params }),
  createTask: (body) => request('/admin/tasks', { method: 'POST', auth: true, body }),
  updateTask: (id, body) => request(`/admin/tasks/${id}`, { method: 'PATCH', auth: true, body }),
  deleteTask: (id, unlock = null) => request(`/admin/tasks/${id}`, {
    method: 'DELETE',
    auth: true,
    body: unlock,
    query: unlock ? { confirm_unlock: unlock.confirm_unlock, unlock_reason: unlock.unlock_reason } : null,
  }),
  rescheduleTask: (id, body) => request(`/admin/tasks/${id}/reschedule`, { method: 'POST', auth: true, body }),
  // V1.1 — separa um serviço que atende vários clientes no mesmo horário (ação administrativa).
  splitTask: (id, body) => request(`/admin/tasks/${id}/split`, { method: 'POST', auth: true, body }),

  /* ------------------------------------- módulos de serviços de limpeza */
  listClients: (params) => request('/admin/clients', { auth: true, query: params }),
  createClient: (body) => request('/admin/clients', { method: 'POST', auth: true, body }),
  getClient: (id) => request(`/admin/clients/${id}`, { auth: true }),
  updateClient: (id, body) => request(`/admin/clients/${id}`, { method: 'PATCH', auth: true, body }),
  deleteClient: (id) => request(`/admin/clients/${id}`, { method: 'DELETE', auth: true }),

  listRequests: (params) => request('/admin/requests', { auth: true, query: params }),
  createRequest: (body) => request('/admin/requests', { method: 'POST', auth: true, body }),
  updateRequest: (id, body) => request(`/admin/requests/${id}`, { method: 'PATCH', auth: true, body }),
  deleteRequest: (id) => request(`/admin/requests/${id}`, { method: 'DELETE', auth: true }),
  convertRequest: (id, body) => request(`/admin/requests/${id}/convert`, { method: 'POST', auth: true, body }),

  listAvailability: (params) => request('/admin/availability', { auth: true, query: params }),
  createAvailability: (body) => request('/admin/availability', { method: 'POST', auth: true, body }),
  updateAvailability: (id, body) => request(`/admin/availability/${id}`, { method: 'PATCH', auth: true, body }),
  deleteAvailability: (id) => request(`/admin/availability/${id}`, { method: 'DELETE', auth: true }),
  availabilityGrid: (params) => request('/admin/availability-grid', { auth: true, query: params }),

  listTimeOff: (params) => request('/admin/time-off', { auth: true, query: params }),
  createTimeOff: (body) => request('/admin/time-off', { method: 'POST', auth: true, body }),
  deleteTimeOff: (id) => request(`/admin/time-off/${id}`, { method: 'DELETE', auth: true }),
};
