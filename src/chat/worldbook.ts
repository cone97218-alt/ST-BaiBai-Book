/**
 * 初始化模式用:读取当前角色绑定的完整世界书(主世界书与附加世界书,含禁用条目)。
 * 摘要链路只读「被激活的条目」;这里要给 AI 看整本,便于拆分变量规则与剧情字段。
 */
import { apiSettings } from '@/api/settings';
import { diffLines } from './diff';
import { getContext } from '@/st/context';
import { ttStoreGet, ttStoreSet } from '@/st/tauritavern';
import type { WorldbookEdit } from './types';

interface ThWorldbook {
  getCharWorldbookNames?: (name: 'current') => { primary?: string | null; additional?: string[] } | null;
  getGlobalWorldbookNames?: () => string[];
  getChatWorldbookName?: (name: 'current') => string | null;
  getWorldbook?: (name: string) => Promise<unknown[]> | unknown[];
  updateWorldbookWith?: (name: string, updater: (wb: unknown[]) => unknown[], options?: unknown) => Promise<unknown> | unknown;
  replaceWorldbook?: (name: string, worldbook: unknown[], options?: unknown) => Promise<unknown> | unknown;
}

export interface WorldbookEntry {
  world: string;
  name: string;
  enabled: boolean;
  content: string;
  /** 条目 uid(世界书内唯一):会话勾选/过滤用它做稳定键,标题改了也不影响 */
  uid?: number | string;
}

/** 会话勾选用的条目键:有 uid 时用 世界书::#uid(标题改了也不变),否则退回 世界书::条目名 */
export function worldbookEntryKey(world: string, name: string, uid?: number | string): string {
  const id = uid === undefined || uid === null ? '' : String(uid).trim();
  return id ? `${world}::#${id}` : `${world}::${name}`;
}

/** 去掉写回时程序加的【柏宝书】标题前缀 */
export function stripBaibaiTitlePrefix(title: string): string {
  return String(title ?? '').replace(/^【柏宝书】\s*/, '').trim();
}

/** 判断某条目是否在会话勾选范围内(兼容旧数据:世界书::原名 / 带前缀名 / 稳定 uid 键) */
export function worldbookEntryAllowed(
  filter: Iterable<string> | Set<string> | string[],
  world: string,
  name: string,
  uid?: number | string,
): boolean {
  const set = filter instanceof Set ? filter : new Set(filter);
  if (set.has(worldbookEntryKey(world, name, uid))) return true;
  const base = stripBaibaiTitlePrefix(name);
  if (set.has(`${world}::${name}`)) return true;
  if (base && base !== name && set.has(`${world}::${base}`)) return true;
  if (set.has(`${world}::【柏宝书】${base}`)) return true;
  return false;
}

export interface WorldbookDump {
  worlds: string[];
  entries: WorldbookEntry[];
  error?: string;
}

function getTh(): ThWorldbook | null {
  const th = (window as unknown as { TavernHelper?: ThWorldbook }).TavernHelper;
  return th && typeof th === 'object' ? th : null;
}

/** 只读当前角色绑定的世界书(主世界书 + 附加世界书),不读全局/聊天世界书 */
function characterWorldbookNames(th: ThWorldbook): string[] {
  const names: string[] = [];
  const push = (n: unknown): void => {
    if (typeof n === 'string' && n.trim()) names.push(n.trim());
  };
  try {
    if (typeof th.getCharWorldbookNames === 'function') {
      const cw = th.getCharWorldbookNames('current');
      if (cw && typeof cw === 'object') {
        push(cw.primary);
        if (Array.isArray(cw.additional)) cw.additional.forEach(push);
      }
    }
  } catch {
    /* ignore */
  }
  return [...new Set(names)];
}

export async function readFullWorldbooks(): Promise<WorldbookDump> {
  const th = getTh();
  if (!th || typeof th.getWorldbook !== 'function') {
    return { worlds: [], entries: [], error: '没检测到酒馆助手的世界书接口,无法读取世界书' };
  }
  const worlds = characterWorldbookNames(th);
  if (!worlds.length) return { worlds: [], entries: [], error: '当前角色没有绑定世界书' };
  const entries: WorldbookEntry[] = [];
  for (const world of worlds) {
    let rawEntries: unknown[] = [];
    try {
      rawEntries = (await th.getWorldbook(world)) ?? [];
    } catch {
      continue;
    }
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const name = String(r.comment ?? r.name ?? '').trim() || '未命名条目';
      const content = typeof r.content === 'string' ? r.content.trim() : '';
      if (!content) continue;
      const uid = typeof r.uid === 'number' || typeof r.uid === 'string' ? r.uid : undefined;
      entries.push({
        world,
        name,
        enabled: r.enabled !== false && r.disable !== true,
        content,
        uid,
      });
    }
  }
  if (!entries.length) return { worlds, entries: [], error: '启用的世界书里没有可读条目' };
  return { worlds, entries };
}

/** 提取世界书里出现过的宏(去重,供初始化提示词提醒 AI 注意) */
export function collectMacros(entries: WorldbookEntry[]): string[] {
  const set = new Set<string>();
  for (const e of entries) {
    const m = e.content.match(/\{\{[^{}]+\}\}/g);
    if (m) for (const x of m) set.add(x);
  }
  return [...set].slice(0, 80);
}

/**
 * 动态宏/随机宏/会改变量的宏:展开值每次不同或有副作用,不能拿来做预览,更不能写回时替换原文。
 */
export function isDynamicMacro(macro: string): boolean {
  const m = String(macro ?? '');
  // 随机/骰子/时间类:每次结果可能不同
  if (/\{\{\s*(?:roll|random|rand|pick|dice|d\d+|\d*d\d+(?:[+-]\d+)?|time|date|weekday|isotime|isodate|datetime|idle_duration)\b/i.test(m)) {
    return true;
  }
  // 会改变量的宏:不能调用展开,避免副作用
  if (/\{\{\s*(?:set|add|inc|dec|delete|push|pop|shift|unshift)(?:global|chat|local|message)?var\b/i.test(m)) {
    return true;
  }
  return false;
}

/** 宏展开预览:用酒馆的 substituteParams 展开每个宏(截断),供初始化判断是否与已有配置重复;动态/随机宏跳过 */
export function expandMacrosForPrompt(macros: string[], maxEach = 1200): { macro: string; expanded: string }[] {
  const sub = getContext()?.substituteParams;
  if (typeof sub !== 'function') return [];
  const out: { macro: string; expanded: string }[] = [];
  for (const macro of macros) {
    if (isDynamicMacro(macro)) continue;
    try {
      const raw = sub(macro);
      const t = String(raw ?? '').trim();
      if (!t || t === macro) continue;
      out.push({ macro, expanded: t.length > maxEach ? `${t.slice(0, maxEach)}…` : t });
    } catch {
      /* ignore */
    }
  }
  return out;
}

export interface WorldbookScopeInfo {
  /** 角色绑定的世界书总条目数(筛选前) */
  total: number;
  /** 总条目里状态为启用的数量 */
  totalEnabled: number;
  /** 是否按本会话的世界书范围筛选过 */
  filtered: boolean;
}

/**
 * 把世界书序列化成给 AI 看的纯文本(保留条目名/启用状态/内容)。
 * 开头带范围说明:角色绑定共多少条、本次提供多少条,避免模型把「本次只发了一部分」当成「世界书一共只有这么多」。
 */
export function formatWorldbooksForPrompt(dump: WorldbookDump, scope?: WorldbookScopeInfo): string {
  const parts: string[] = [];
  const provided = dump.entries.length;
  const providedEnabled = dump.entries.filter(e => e.enabled).length;
  if (scope) {
    const totalDisabled = Math.max(0, scope.total - scope.totalEnabled);
    if (scope.filtered) {
      const missing = Math.max(0, scope.total - provided);
      parts.push(
        `范围说明:角色绑定的世界书共 ${scope.total} 条(条目自身启用 ${scope.totalEnabled} 条、禁用 ${totalDisabled} 条);本会话的世界书范围只勾选了其中 ${provided} 条,所以下面只列出这 ${provided} 条(启用 ${providedEnabled} 条、禁用 ${provided - providedEnabled} 条)。另外 ${missing} 条本次没有发给你,但它们仍然存在,不是被删了,不要当成不存在,也不要编造没看到的条目内容。`,
      );
    } else {
      parts.push(
        `范围说明:角色绑定的世界书共 ${scope.total} 条(条目自身启用 ${scope.totalEnabled} 条、禁用 ${totalDisabled} 条);本会话没有限制范围,下面列出全部 ${provided} 条。`,
      );
    }
    parts.push('');
  }
  for (const world of dump.worlds) {
    const list = dump.entries.filter(e => e.world === world);
    if (!list.length) continue;
    parts.push(`【世界书:${world}】`);
    for (const e of list) {
      parts.push(`条目:${e.name}`);
      parts.push(`状态:${e.enabled ? '启用' : '禁用'}`);
      parts.push('内容:');
      parts.push(e.content);
      parts.push('');
    }
  }
  return parts.join('\n').trim();
}

/** 当前角色名/主角名(供上下文拼装) */
export function currentNames(): { user: string; char: string } {
  const ctx = getContext();
  return { user: ctx?.name1 || '主角', char: ctx?.name2 || '角色' };
}


/* ============ 世界书改写(初始化结果写回世界书) ============ */

export interface ApplyWorldbookResult {
  ok: boolean;
  /** 成功写入的条目数 */
  applied: number;
  errors: string[];
  /** 备份 id(用于撤回/恢复) */
  backupId?: string;
  /** 实际成功写入的条目键(世界书::条目) */
  appliedKeys?: string[];
}

function entryNames(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const r = raw as Record<string, unknown>;
  return [String(r.comment ?? '').trim(), String(r.name ?? '').trim()].filter(Boolean);
}

function backupKey(id: string): string {
  return `worldbook-backup-${id}`;
}

function lsBackupKey(id: string): string {
  const chatId = getContext()?.getCurrentChatId?.() ?? 'default';
  return `bbs.chat.worldbookBackup.${chatId}.${id}`;
}

async function saveBackup(id: string, worlds: Record<string, unknown[]>): Promise<void> {
  const data = { at: Date.now(), worlds };
  const ok = await ttStoreSet('baibai-book-chat', backupKey(id), data);
  if (!ok) {
    try {
      localStorage.setItem(lsBackupKey(id), JSON.stringify(data));
    } catch {
      /* ignore */
    }
  }
}

async function readBackup(id: string): Promise<{ worlds?: Record<string, unknown[]> } | null> {
  const fromTt = await ttStoreGet('baibai-book-chat', backupKey(id));
  if (fromTt && typeof fromTt === 'object') return fromTt as { worlds?: Record<string, unknown[]> };
  try {
    const s = localStorage.getItem(lsBackupKey(id));
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

/**
 * 强制把世界书立即落盘。
 * 酒馆助手 updateWorldbookWith/replaceWorldbook 底层调用 ST 的 saveWorldInfo(name, data) 默认是防抖保存,
 * 函数返回时文件其实还没写;如果用户马上删除世界书或重新导入卡,挂起的防抖保存会把刚改过的世界书又写回去。
 * 这里调用 ST 世界书模块的 saveWorldInfo(name, data, true) 立即保存并取消挂起的防抖。
 */
async function flushWorldbookSave(world: string): Promise<void> {
  try {
    const wiPath = '/scripts/world-info.js';
    const mod: Record<string, unknown> = await import(/* @vite-ignore */ wiPath);
    const cache = mod.worldInfoCache as { get?: (name: string) => unknown } | undefined;
    const data = cache?.get?.(world);
    const save = mod.saveWorldInfo as ((name: string, data: unknown, immediately?: boolean) => Promise<void>) | undefined;
    if (data && typeof save === 'function') {
      await save(world, data, true);
    }
  } catch {
    /* 拿不到 ST 模块时忽略(酒馆助手那层保存仍会执行,只是防抖) */
  }
}

async function writeWorldbook(th: ThWorldbook, world: string, applyTo: (wb: unknown[]) => unknown[]): Promise<void> {
  if (typeof th.updateWorldbookWith === 'function') {
    await th.updateWorldbookWith(world, (wb: unknown[]) => applyTo(Array.isArray(wb) ? wb : []));
    await flushWorldbookSave(world);
    return;
  }
  if (typeof th.replaceWorldbook === 'function') {
    const fresh = (await th.getWorldbook?.(world)) ?? [];
    await th.replaceWorldbook(world, applyTo(Array.isArray(fresh) ? fresh : []));
    await flushWorldbookSave(world);
    return;
  }
  throw new Error('当前酒馆助手不支持写入世界书');
}

/**
 * 把初始化结果里的世界书改写清单写回原世界书。
 * 只做两种操作:改写条目内容、禁用整条;不删除条目。写入前先备份原条目。
 */
export async function applyWorldbookEdits(edits: WorldbookEdit[]): Promise<ApplyWorldbookResult> {
  const th = getTh();
  if (!th) return { ok: false, applied: 0, errors: ['没检测到酒馆助手的世界书接口'] };
  const valid = edits.filter(e => e.world && e.entry && (e.action !== 'rewrite' || e.content.trim()));
  if (!valid.length) return { ok: false, applied: 0, errors: ['没有可写回的改动'] };

  const byWorld = new Map<string, WorldbookEdit[]>();
  for (const e of valid) {
    const list = byWorld.get(e.world) ?? [];
    list.push(e);
    byWorld.set(e.world, list);
  }

  // 先读出涉及到的世界书原文,统一备份
  const originals: Record<string, unknown[]> = {};
  for (const world of byWorld.keys()) {
    try {
      const wb = (await th.getWorldbook?.(world)) ?? [];
      originals[world] = Array.isArray(wb) ? wb : [];
    } catch {
      originals[world] = [];
    }
  }
  const backupId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await saveBackup(backupId, originals);

  let applied = 0;
  const appliedKeys: string[] = [];
  const errors: string[] = [];
  for (const [world, list] of byWorld) {
    const original = originals[world] ?? [];
    if (!original.length) {
      errors.push(`${world}: 读取世界书失败或为空`);
      continue;
    }
    const matched = new Set<string>();
    for (const edit of list) {
      if (original.some(raw => entryNames(raw).includes(edit.entry))) matched.add(edit.entry);
      else errors.push(`${world}: 没找到条目「${edit.entry}」`);
    }
    if (!matched.size) continue;

    // 记录每条改写/删除的「删了哪些行、加了哪些行」,供后续历史摘要告诉模型它上一轮改了什么
    const compact = (lines: string[]): string[] =>
      lines
        .map(x => x.trim())
        .filter(Boolean)
        .map(x => (x.length > 300 ? `${x.slice(0, 300)}…` : x))
        .slice(0, 80);
    for (const edit of list) {
      if (!matched.has(edit.entry)) continue;
      const origRaw = original.find(raw => entryNames(raw).includes(edit.entry));
      const origContent =
        origRaw && typeof origRaw === 'object' ? String((origRaw as Record<string, unknown>).content ?? '') : '';
      if (edit.action === 'rewrite') {
        const lines = diffLines(origContent, edit.content);
        edit.diffRemoved = compact(lines.filter(l => l.type === 'del').map(l => l.text));
        edit.diffAdded = compact(lines.filter(l => l.type === 'add').map(l => l.text));
      } else if (edit.action === 'delete') {
        edit.diffRemoved = compact(origContent.replace(/\r\n?/g, '\n').split('\n'));
        edit.diffAdded = [];
      }
    }

    const applyTo = (wb: unknown[]): unknown[] =>
      wb
        .map(raw => {
          if (!raw || typeof raw !== 'object') return raw;
          const names = entryNames(raw);
          const hit = list.find(e => matched.has(e.entry) && names.includes(e.entry));
          if (!hit) return raw;
          if (hit.action === 'delete') return null;
          const r = raw as Record<string, unknown>;
          const next: Record<string, unknown> = { ...r };
          if (hit.action === 'disable') {
            next.enabled = false;
            if (Object.prototype.hasOwnProperty.call(r, 'disable')) next.disable = true;
          } else {
            next.content = hit.content;
          }
          // 写回只改正文/禁用/删除,不改条目标题
          return next;
        })
        .filter(Boolean);

    try {
      await writeWorldbook(th, world, applyTo);
      applied += matched.size;
      for (const name of matched) appliedKeys.push(`${world}::${name}`);
    } catch (e) {
      errors.push(`${world}: 写入失败(${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { ok: errors.length === 0 && applied > 0, applied, errors, backupId, appliedKeys };
}

function stripBaibaiPrefix(title: string): string {
  return stripBaibaiTitlePrefix(title);
}

/**
 * 用备份里的原条目还原当前条目:整条替换,并显式把标题字段(name / comment)也还原成原值,
 * 避免不同条目格式(TavernHelper 用 name,ST 原始数据用 comment)下只回退内容不回退标题。
 */
function restoreEntryFromBackup(orig: unknown, current: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(orig)) as Record<string, unknown>;
  const cur = (current && typeof current === 'object' ? current : {}) as Record<string, unknown>;
  const origObj = (orig && typeof orig === 'object' ? orig : {}) as Record<string, unknown>;
  const origTitle =
    (typeof origObj.comment === 'string' && origObj.comment.trim()) ||
    (typeof origObj.name === 'string' && origObj.name.trim()) ||
    '';
  const curName = typeof cur.name === 'string' ? cur.name : '';
  const curComment = typeof cur.comment === 'string' ? cur.comment : '';
  const hasName = Object.prototype.hasOwnProperty.call(copy, 'name') || Object.prototype.hasOwnProperty.call(cur, 'name');
  const hasComment = Object.prototype.hasOwnProperty.call(copy, 'comment') || Object.prototype.hasOwnProperty.call(cur, 'comment');
  if (origTitle) {
    if (hasName) copy.name = origTitle;
    if (hasComment) copy.comment = origTitle;
  } else {
    // 备份里没有可识别标题时,至少去掉写回加的【柏宝书】前缀
    if (hasName && curName) copy.name = stripBaibaiPrefix(curName);
    if (hasComment && curComment) copy.comment = stripBaibaiPrefix(curComment);
  }
  return copy;
}

/** 撤回世界书写回:按备份恢复指定条目(不传 entries 则恢复备份里的全部条目) */
export async function restoreWorldbookBackup(
  backupId: string,
  entries?: { world: string; entry: string }[],
): Promise<{ ok: boolean; restored: number; errors: string[] }> {
  const th = getTh();
  if (!th) return { ok: false, restored: 0, errors: ['没检测到酒馆助手的世界书接口'] };
  const backup = await readBackup(backupId);
  if (!backup?.worlds) return { ok: false, restored: 0, errors: ['找不到备份'] };
  const want = entries?.length ? entries : null;
  let restored = 0;
  const errors: string[] = [];
  for (const [world, originals] of Object.entries(backup.worlds)) {
    if (!Array.isArray(originals) || !originals.length) continue;
    const targets = originals.filter(raw => {
      if (!want) return true;
      const names = entryNames(raw);
      return want.some(w => w.world === world && names.includes(w.entry));
    });
    if (!targets.length) continue;
    try {
      await writeWorldbook(th, world, wb => {
        const matched = new Set<unknown>();
        const next = wb.map(raw => {
          if (!raw || typeof raw !== 'object') return raw;
          const names = entryNames(raw);
          const ru = raw as Record<string, unknown>;
          const hit = targets.find(orig => {
            const ro = orig as Record<string, unknown>;
            // 1) uid 最可靠
            if (ru.uid !== undefined && ro.uid !== undefined && String(ru.uid) === String(ro.uid)) return true;
            // 2) 没有 uid 时按标题匹配:写回时标题被加了【柏宝书】前缀,比较前先剥掉
            const origNames = entryNames(orig);
            const curBase = names.map(stripBaibaiPrefix);
            return origNames.some(n => names.includes(n) || curBase.includes(n) || names.includes(`【柏宝书】${n}`));
          });
          if (!hit) return raw;
          matched.add(hit);
          return restoreEntryFromBackup(hit, raw);
        });
        // 被删除的条目:补回原世界书
        for (const orig of targets) {
          if (!matched.has(orig)) next.push(JSON.parse(JSON.stringify(orig)));
        }
        return next;
      });
      restored += targets.length;
    } catch (e) {
      errors.push(`${world}: 恢复失败(${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { ok: errors.length === 0 && restored > 0, restored, errors };
}


/** 按修改记录撤回单条世界书改动(世界书 + 条目);返回是否成功 */
export async function undoWorldbookLogEntry(id: string): Promise<{ ok: boolean; error?: string }> {
  const entry = apiSettings.worldbookLog.find(e => e.id === id);
  if (!entry) return { ok: false, error: '找不到这条修改记录' };
  if (entry.undone) return { ok: false, error: '这条修改已经撤回过了' };
  if (!entry.backupId) return { ok: false, error: '缺少备份,无法撤回' };
  const res = await restoreWorldbookBackup(entry.backupId, [{ world: entry.world, entry: entry.entry }]);
  if (!res.ok && res.restored === 0) return { ok: false, error: res.errors[0] ?? '撤回失败' };
  entry.undone = true;
  entry.undoneAt = Date.now();
  apiSettings.worldbookLog = [...apiSettings.worldbookLog];
  return { ok: true };
}


/**
 * 清理旧版本遗留的【柏宝书】标题前缀(只还原标题,不改正文/启用状态)。
 * 用于旧数据:之前写回时标题被自动加了前缀,现在不再加前缀,提供一键还原。
 */
export async function stripLegacyWorldbookTitlePrefixes(): Promise<{ ok: boolean; fixed: number; errors: string[] }> {
  const th = getTh();
  if (!th || typeof th.getWorldbook !== 'function') {
    return { ok: false, fixed: 0, errors: ['没检测到酒馆助手的世界书接口'] };
  }
  const worlds = characterWorldbookNames(th);
  if (!worlds.length) return { ok: false, fixed: 0, errors: ['当前角色没有绑定世界书'] };
  let fixed = 0;
  const errors: string[] = [];
  for (const world of worlds) {
    let list: unknown[] = [];
    try {
      list = (await th.getWorldbook(world)) ?? [];
    } catch {
      continue;
    }
    if (!Array.isArray(list)) continue;
    const needs = list.some(raw => {
      if (!raw || typeof raw !== 'object') return false;
      const r = raw as Record<string, unknown>;
      return [r.comment, r.name].some(v => typeof v === 'string' && /^【柏宝书】/.test(v));
    });
    if (!needs) continue;
    let count = 0;
    const applyTo = (wb: unknown[]): unknown[] =>
      wb.map(raw => {
        if (!raw || typeof raw !== 'object') return raw;
        const r = raw as Record<string, unknown>;
        const next: Record<string, unknown> = { ...r };
        let changed = false;
        if (typeof r.comment === 'string' && /^【柏宝书】/.test(r.comment)) {
          next.comment = stripBaibaiTitlePrefix(r.comment);
          changed = true;
        }
        if (typeof r.name === 'string' && /^【柏宝书】/.test(r.name)) {
          next.name = stripBaibaiTitlePrefix(r.name);
          changed = true;
        }
        if (changed) count += 1;
        return changed ? next : raw;
      });
    try {
      await writeWorldbook(th, world, applyTo);
      fixed += count;
    } catch (e) {
      errors.push(`${world}: 还原标题失败(${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { ok: errors.length === 0 && fixed > 0, fixed, errors };
}
