/**
 * 插件自绘轻量 toast:挂在 shadow root 里的 .bbs-root 内,沿用 --bbs-* 主题变量。
 * 不再调用酒馆的 toastr(原生样式);找不到 UI 宿主时退回 console.log。
 */

export type ToastType = 'info' | 'success' | 'warning' | 'error';

interface ToastItem {
  el: HTMLElement;
  timer: ReturnType<typeof setTimeout> | null;
}

const MAX_TOASTS = 3;

function findToastHost(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const appHost = document.getElementById('bbs-app-host');
  const root = appHost?.shadowRoot?.querySelector('.bbs-root') as HTMLElement | null;
  if (!root) return null;
  let host = root.querySelector('.bbs-toast-host') as HTMLElement | null;
  if (!host) {
    host = document.createElement('div');
    host.className = 'bbs-toast-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    root.appendChild(host);
  }
  return host;
}

const active: ToastItem[] = [];

function removeToast(item: ToastItem): void {
  if (item.timer) clearTimeout(item.timer);
  const idx = active.indexOf(item);
  if (idx >= 0) active.splice(idx, 1);
  item.el.classList.remove('is-show');
  setTimeout(() => item.el.remove(), 220);
}

export function toast(message: string, type: ToastType = 'info'): void {
  try {
    const host = findToastHost();
    if (!host) {
      console.log('[柏宝书]', message);
      return;
    }
    while (active.length >= MAX_TOASTS) removeToast(active[0]);

    const el = document.createElement('div');
    el.className = `bbs-toast bbs-toast-${type}`;
    const dot = document.createElement('span');
    dot.className = 'bbs-toast-dot';
    const text = document.createElement('span');
    text.className = 'bbs-toast-msg';
    text.textContent = String(message ?? '');
    el.appendChild(dot);
    el.appendChild(text);
    host.appendChild(el);

    const item: ToastItem = { el, timer: null };
    active.push(item);
    requestAnimationFrame(() => el.classList.add('is-show'));
    const ms = type === 'error' ? 3600 : 2600;
    item.timer = setTimeout(() => removeToast(item), ms);
  } catch {
    console.log('[柏宝书]', message);
  }
}
