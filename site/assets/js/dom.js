// Utilidades de DOM. Todo texto dinâmico entra por textContent/createTextNode,
// nunca por innerHTML: é a defesa do cliente contra XSS (a API já valida e
// parametriza no servidor).

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'html') node.textContent = String(value); // nunca HTML cru
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value') node.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'selected') node[key] = Boolean(value);
    else node.setAttribute(key, String(value));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function qs(selector, root = document) {
  return root.querySelector(selector);
}

export function qsa(selector, root = document) {
  return [...root.querySelectorAll(selector)];
}

export function on(node, event, handler, options) {
  if (!node) return () => {};
  node.addEventListener(event, handler, options);
  return () => node.removeEventListener(event, handler, options);
}

/* ------------------------------------------------------------------ toast */

export function toast(message, kind = 'info', timeout = 3600) {
  const root = qs('#toast-root');
  if (!root) return;
  const node = el('div', { class: `toast toast--${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
  root.append(node);
  globalThis.setTimeout(() => node.remove(), timeout);
}

/* ------------------------------------------------------------------ modal */

let lastFocused = null;

export function closeModal() {
  const root = qs('#modal-root');
  if (!root) return;
  clear(root);
  document.body.style.overflow = '';
  if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
  lastFocused = null;
}

export function openModal({ title, body, footer, onClose, size = 'normal' }) {
  const root = qs('#modal-root');
  if (!root) return null;
  lastFocused = document.activeElement;
  clear(root);

  const titleId = `modal-title-${Date.now()}`;
  const panel = el('div', {
    class: 'modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    style: size === 'wide' ? { maxWidth: '920px' } : null,
  }, [
    el('div', { class: 'modal__head' }, [
      el('h2', { class: 'modal__title', id: titleId, text: title }),
      el('button', { class: 'modal__close', type: 'button', 'aria-label': 'Fechar', text: '×', onClick: () => { closeModal(); onClose?.(); } }),
    ]),
    el('div', { class: 'modal__body' }, [body]),
    footer ? el('div', { class: 'modal__foot' }, [footer]) : null,
  ]);

  const backdrop = el('div', { class: 'modal-backdrop' }, [panel]);
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) {
      closeModal();
      onClose?.();
    }
  });
  document.addEventListener('keydown', function onKey(event) {
    if (event.key === 'Escape') {
      document.removeEventListener('keydown', onKey);
      closeModal();
      onClose?.();
    }
    if (event.key === 'Tab') {
      const focusables = panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  root.append(backdrop);
  document.body.style.overflow = 'hidden';
  const firstInput = panel.querySelector('input:not([type=hidden]), select, textarea, button');
  if (firstInput) firstInput.focus();
  return panel;
}

export function confirmDialog({ title, message, confirmLabel = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    openModal({
      title,
      body: el('p', { text: message }),
      footer: [
        el('button', { class: 'btn btn--outline', type: 'button', text: 'Cancelar', onClick: () => finish(false) }),
        el('button', {
          class: `btn ${danger ? 'btn--danger-solid' : 'btn--primary'}`,
          type: 'button',
          text: confirmLabel,
          onClick: () => finish(true),
        }),
      ],
      onClose: () => finish(false),
    });
  });
}

/* ---------------------------------------------------------------- diversos */

export function spinner(label = 'Carregando…') {
  return el('div', { class: 'skeleton', 'aria-label': label, role: 'status' }, [
    el('span'), el('span'), el('span'), el('span'),
  ]);
}

export function emptyState(message) {
  return el('p', { class: 'empty', text: message });
}

export function personChip(person) {
  return el('span', { class: 'person' }, [
    el('span', { class: 'person__dot', style: { background: person.color || '#10b981' }, 'aria-hidden': 'true' }),
    el('span', { text: person.name }),
  ]);
}

/*
 * `<label>` só quando o campo envolve UM controle rotulável. Se o conteúdo é um grupo de
 * botões —o seletor de funcionários—, o `<label>` adota o primeiro botão como controle
 * rotulado e qualquer toque no texto do campo ("Funcionários responsáveis", na dica) marca
 * ou desmarca esse primeiro funcionário sozinho, sem que ninguém o tenha escolhido.
 * Defeito real encontrado pelas provas de navegador da V1.1.
 */
const LABELABLE = 'button, input, meter, output, progress, select, textarea';

export function field({ label, hint, error, control, forId }) {
  const single = Boolean(control) && typeof control.matches === 'function' && control.matches(LABELABLE);
  const tag = single ? 'label' : 'div';
  const attrs = single ? { class: 'field', for: forId ?? (control.id || null) } : { class: 'field' };
  return el(tag, attrs, [
    label ? el('span', { class: 'field__label', text: label }) : null,
    control,
    hint ? el('span', { class: 'field__hint', text: hint }) : null,
    error ? el('span', { class: 'field__error', text: error }) : null,
  ]);
}
