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

/* ============ 左上角小提示(MVU 变量更新通知):单行不换行、可点 × 关闭 ============ */

interface UpdToastItem {
  el: HTMLElement;
  timer: ReturnType<typeof setTimeout> | null;
}
const MAX_UPD_TOASTS = 4;
const updActive: UpdToastItem[] = [];

function findUpdToastHost(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const appHost = document.getElementById('bbs-app-host');
  const root = appHost?.shadowRoot?.querySelector('.bbs-root') as HTMLElement | null;
  if (!root) return null;
  let host = root.querySelector('.bbs-upd-toast-host') as HTMLElement | null;
  if (!host) {
    host = document.createElement('div');
    host.className = 'bbs-upd-toast-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    root.appendChild(host);
  }
  return host;
}

function removeUpdToast(item: UpdToastItem): void {
  if (item.timer) clearTimeout(item.timer);
  const idx = updActive.indexOf(item);
  if (idx >= 0) updActive.splice(idx, 1);
  item.el.classList.remove('is-show');
  setTimeout(() => item.el.remove(), 200);
}

/**
 * 页面左上角的小提示(精致小巧、单行不换行、带关闭按钮)。
 * 用于「每次变量更新弹窗」:成功 / 失败都用它,内容过长时省略号截断(悬停可看全文)。
 */
export function toastUpdate(message: string, type: ToastType = 'info', onClick?: () => void): void {
  try {
    const host = findUpdToastHost();
    if (!host) {
      console.log('[柏宝书]', message);
      return;
    }
    while (updActive.length >= MAX_UPD_TOASTS) removeUpdToast(updActive[0]);

    const el = document.createElement('div');
    el.className = `bbs-upd-toast bbs-upd-toast-${type}${onClick ? ' is-clickable' : ''}`;
    el.title = onClick ? `${String(message ?? '')} · 点击查看变量变化` : String(message ?? '');

    const dot = document.createElement('span');
    dot.className = 'bbs-upd-toast-dot';
    const text = document.createElement('span');
    text.className = 'bbs-upd-toast-msg';
    text.textContent = String(message ?? '');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'bbs-upd-toast-x';
    close.setAttribute('aria-label', '关闭');
    close.title = '关闭';
    close.textContent = '×';

    const item: UpdToastItem = { el, timer: null };
    close.addEventListener('click', e => {
      e.stopPropagation();
      removeUpdToast(item);
    });
    if (onClick) {
      el.addEventListener('click', () => {
        try {
          onClick();
        } catch {
          /* ignore */
        }
        removeUpdToast(item);
      });
    }

    el.appendChild(dot);
    el.appendChild(text);
    el.appendChild(close);
    host.appendChild(el);

    updActive.push(item);
    requestAnimationFrame(() => el.classList.add('is-show'));
    const ms = type === 'error' ? 5200 : type === 'warning' ? 4200 : 3200;
    item.timer = setTimeout(() => removeUpdToast(item), ms);
  } catch {
    console.log('[柏宝书]', message);
  }
}
