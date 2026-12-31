/**
 * 柏宝书诊断日志:内存环形缓冲 + localStorage 持久化(刷新/重开后仍在),供用户一键复制反馈。
 *
 * 设计目标:
 *  - 只记「关键决策点」而不是流水账:摘要成败、MVU 写回/跳过原因、卡引擎检测结果、世界书写回等;
 *  - 每条带时间/级别/模块/摘要,可选 detail(截断到 2000 字),最多保留 MAX 条;
 *  - 同时镜像到控制台(带 [柏宝书][scope] 前缀),不改变原有 console 行为;
 *  - 不依赖任何业务模块(业务模块单向依赖它),环境信息由 registerDiagEnvProvider 注入。
 */

export type DiagLevel = 'info' | 'warn' | 'error';

export interface DiagEntry {
  /** 时间戳(ms) */
  at: number;
  level: DiagLevel;
  /** 模块:summary / mvu / worldbook / chat / engine / ui ... */
  scope: string;
  msg: string;
  /** 附加细节(已截断) */
  detail?: string;
}

const STORAGE_KEY = 'bbs.diag.log.v1';
const MAX_ENTRIES = 300;
const MAX_DETAIL_CHARS = 2000;

let entries: DiagEntry[] = [];
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let envProvider: (() => string[]) | null = null;

function clipDetail(detail: unknown): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  let text: string;
  if (typeof detail === 'string') text = detail;
  else {
    try {
      text = JSON.stringify(detail);
    } catch {
      text = String(detail);
    }
  }
  if (!text) return undefined;
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…(已截断,共 ${text.length} 字)` : text;
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return;
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return;
    entries = arr
      .filter((e): e is DiagEntry => !!e && typeof e === 'object' && typeof (e as DiagEntry).msg === 'string')
      .slice(-MAX_ENTRIES)
      .map(e => ({
        at: Number(e.at) || 0,
        level: e.level === 'error' || e.level === 'warn' ? e.level : 'info',
        scope: String(e.scope ?? ''),
        msg: String(e.msg ?? ''),
        ...(e.detail ? { detail: String(e.detail) } : {}),
      }));
  } catch {
    /* 存储损坏/不可用:当作空日志 */
  }
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
    } catch {
      /* 配额满/不可用:忽略,内存日志仍在 */
    }
  }, 400);
}

/** 追加一条日志(同时镜像到控制台) */
export function diag(level: DiagLevel, scope: string, msg: string, detail?: unknown): void {
  ensureLoaded();
  const entry: DiagEntry = {
    at: Date.now(),
    level,
    scope,
    msg: String(msg ?? ''),
    ...(clipDetail(detail) ? { detail: clipDetail(detail) } : {}),
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  schedulePersist();
  try {
    const tag = `[柏宝书][${scope}]`;
    if (level === 'error') console.error(tag, msg, detail ?? '');
    else if (level === 'warn') console.warn(tag, msg, detail ?? '');
    else console.log(tag, msg, detail ?? '');
  } catch {
    /* ignore */
  }
}

export function diagInfo(scope: string, msg: string, detail?: unknown): void {
  diag('info', scope, msg, detail);
}
export function diagWarn(scope: string, msg: string, detail?: unknown): void {
  diag('warn', scope, msg, detail);
}
export function diagError(scope: string, msg: string, detail?: unknown): void {
  diag('error', scope, msg, detail);
}

/** 当前全部日志(旧 → 新) */
export function getDiagEntries(): DiagEntry[] {
  ensureLoaded();
  return entries.slice();
}

/** 清空日志 */
export function clearDiagLog(): void {
  ensureLoaded();
  entries = [];
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/** 注册环境信息提供者(版本、引擎检测、角色等),用于复制出的诊断报告头部 */
export function registerDiagEnvProvider(fn: () => string[]): void {
  envProvider = fn;
}

function fmtTime(at: number): string {
  const d = new Date(at);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtEntry(e: DiagEntry): string {
  const lv = e.level === 'error' ? 'ERR' : e.level === 'warn' ? 'WRN' : 'INF';
  const head = `${fmtTime(e.at)} [${lv}] [${e.scope}] ${e.msg}`;
  return e.detail ? `${head}\n    ${e.detail.replace(/\n/g, '\n    ')}` : head;
}

/** 最近 N 条日志的紧凑文本(给内置对话 AI 读) */
export function recentDiagText(count = 12, minLevel: DiagLevel = 'info'): string {
  ensureLoaded();
  const order: Record<DiagLevel, number> = { info: 0, warn: 1, error: 2 };
  const list = entries.filter(e => order[e.level] >= order[minLevel]).slice(-count);
  if (!list.length) return '';
  return list.map(fmtEntry).join('\n');
}

/** 完整诊断报告文本(环境头 + 全部日志,旧 → 新),直接复制发给 AI/作者 */
export function formatDiagLog(extraHeader: string[] = []): string {
  ensureLoaded();
  const lines: string[] = ['===== 柏宝书诊断日志 =====', `生成时间: ${fmtTime(Date.now())}`];
  try {
    if (envProvider) lines.push(...envProvider());
  } catch {
    /* 环境信息取不到不影响日志 */
  }
  lines.push(...extraHeader);
  lines.push(`日志条数: ${entries.length}`);
  lines.push('---------------------------');
  if (!entries.length) lines.push('(暂无日志)');
  else lines.push(...entries.map(fmtEntry));
  return lines.join('\n');
}
