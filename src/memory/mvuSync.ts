/**
 * MVU 变量接管:柏宝书自己当变量更新引擎,不依赖 MVU 的「额外模型解析」。
 *
 * 流程:
 *  1. 副 API 提示词里附上卡的 [mvu_update] 世界书条目(或用户手动覆盖的规则) + 当前 MVU 变量;
 *  2. 副 API 返回的 JSON 里多一个字符串字段 mvu_update(变量更新命令文本),存进该楼叶子的 delta.mvuUpdate;
 *  3. 按楼重放:第 N 楼的新变量 = 用 Mvu.parseMessage(mvu_update, 第 N-1 楼的变量) 解析出来的结果,
 *     再 Mvu.replaceMvuData 写回第 N 楼的消息变量(保留 [值,描述]/schema/display_data/delta_data 由 MVU 自己处理);
 *  4. 删楼 / 重摘 / 翻页 / 重生成:从受影响楼层起重放并覆盖回 MVU,自动回退。
 *
 * 读写接口:优先 window.Mvu(getMvuData / replaceMvuData / parseMessage),缺失时降级到
 * window.TavernHelper(getVariables / replaceVariables,无 parseMessage 则无法解析命令)。
 */
import { engineActiveHere, currentCharName, isMvuMacroExpandHere, isMvuTakeoverHere, apiSettings } from '@/api/settings';
import { diagError, diagInfo, diagWarn, registerDiagEnvProvider } from '@/core/diag';
import { checkPatchOpsApplied, extractPatchOps, normalizeMvuCommand, wrapUpdateBlock } from './mvuCommand';
import { diffStatData, type VarDiffResult } from './varDiff';
import { getContext, setMessageText, type STMessage } from '@/st/context';
import { toast, toastUpdate } from '@/st/toast';
import { openVarDiff } from '@/state/ui';
import { PLUGIN_VERSION } from '@/version';

interface MvuOption {
  type: 'message' | 'chat';
  message_id?: number | 'latest';
}

interface MvuBridge {
  getMvuData(option: MvuOption): unknown;
  replaceMvuData(data: Record<string, unknown>, option: MvuOption): unknown;
  parseMessage?(message: string, oldData: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
  events?: Record<string, string>;
}

interface TavernHelperBridge {
  getVariables?: (option: MvuOption) => unknown;
  replaceVariables?: (variables: Record<string, unknown>, option: MvuOption) => unknown;
  setChatMessages?: (messages: Array<{ message_id: number; message?: string }>, option?: { refresh?: 'none' | 'affected' | 'all' }) => unknown;
  refreshOneMessage?: (messageId: number) => unknown;
  getWorldbookNames?: () => string[];
  getWorldbook?: (name: string) => Promise<unknown[]> | unknown[];
  getCharWorldbookNames?: (name: 'current') => { primary?: string | null; additional?: string[] } | null;
  getGlobalWorldbookNames?: () => string[];
  getChatWorldbookName?: (name: 'current') => string | null;
}

export interface MvuEntry {
  world: string;
  name: string;
  enabled: boolean;
  content: string;
  uid?: number | string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function cloneJson<T>(v: T): T {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v)) as T;
}
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    return ak.length === bk.length && ak.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function pickMvu(w: unknown): MvuBridge | null {
  try {
    const m = (w as { Mvu?: Partial<MvuBridge> } | null)?.Mvu;
    if (m && typeof m.getMvuData === 'function' && typeof m.replaceMvuData === 'function') return m as MvuBridge;
  } catch {
    /* 跨域/不可访问:跳过 */
  }
  return null;
}
/** MVU 实例可能挂在当前窗口、父窗口或顶层窗口(TavernHelper 脚本 iframe 写的是 window.parent),逐个找 */
function getMvu(): MvuBridge | null {
  if (typeof window === 'undefined') return null;
  const direct = pickMvu(window);
  if (direct) return direct;
  try {
    const parent = pickMvu(window.parent);
    if (parent) return parent;
  } catch {
    /* ignore */
  }
  try {
    if (window.top && window.top !== window.parent) {
      const top = pickMvu(window.top);
      if (top) return top;
    }
  } catch {
    /* ignore */
  }
  return null;
}
function getTavernHelper(): TavernHelperBridge | null {
  if (typeof window === 'undefined') return null;
  const th = (window as unknown as { TavernHelper?: TavernHelperBridge }).TavernHelper;
  return th && typeof th === 'object' ? th : null;
}

function readMvuData(option: MvuOption): Record<string, unknown> | null {
  try {
    const mvu = getMvu();
    if (mvu) {
      const data = mvu.getMvuData(option);
      return isPlainObject(data) ? data : null;
    }
    const th = getTavernHelper();
    if (th && typeof th.getVariables === 'function') {
      const data = th.getVariables(option);
      return isPlainObject(data) ? data : null;
    }
  } catch {
    /* 楼层越界 / MVU 未就绪:当作没有变量 */
  }
  return null;
}

async function writeMvuData(data: Record<string, unknown>, option: MvuOption): Promise<boolean> {
  try {
    const mvu = getMvu();
    if (mvu) {
      await mvu.replaceMvuData(data, option);
      return true;
    }
    const th = getTavernHelper();
    if (th && typeof th.replaceVariables === 'function') {
      await th.replaceVariables(data, option);
      return true;
    }
  } catch (e) {
    console.warn('[柏宝书] 写入 MVU 变量失败', e);
  }
  return false;
}

let warnedNoMvu = false;
function warnNoMvuOnce(): void {
  if (warnedNoMvu) return;
  warnedNoMvu = true;
  console.warn('[柏宝书] 已开启 MVU 变量接管,但未检测到 window.Mvu,本次跳过。请确认 MVU 变量框架处于启用状态。');
  diagWarn('mvu', '已开启 MVU 变量接管,但未检测到 window.Mvu,跳过写回(请确认 MVU 或卡脚本已启用)');
  try {
    toast('已开启 MVU 变量接管,但未检测到 MVU 变量框架;请确认 MVU 已启用', 'error');
  } catch {
    /* ignore */
  }
}

/**
 * 批量刷新被写的楼层:一次 setChatMessages 传多个 message_id,只做一轮重渲染。
 * 酒馆助手不可用时退回 ST 自带的 updateMessageBlock 逐楼刷新。
 */
async function refreshMessages(floors: number[]): Promise<void> {
  if (!floors.length) return;
  const th = getTavernHelper();
  const ctx = getContext();
  try {
    if (th && typeof th.setChatMessages === 'function') {
      await th.setChatMessages(floors.map(f => ({ message_id: f })), { refresh: 'affected' });
      return;
    }
    if (th && typeof th.refreshOneMessage === 'function') {
      for (const f of floors) await th.refreshOneMessage(f);
      return;
    }
    if (ctx && typeof ctx.updateMessageBlock === 'function') {
      const chat = ctx.chat ?? [];
      for (const f of floors) ctx.updateMessageBlock(f, chat[f]);
    }
  } catch (e) {
    console.warn('[柏宝书] 刷新 MVU 楼层失败', e);
  }
}

/**
 * 把一楼正文写回聊天(同步 mes 与当前页 swipes[swipe_id]):
 * 优先酒馆助手 setChatMessages(它自己会同步 swipes 并触发保存/重渲染);
 * 酒馆助手缺失或写入失败时,直接改内存里的消息并 saveChat 兜底,避免因缺少酒馆助手就整段跳过。
 */
async function writeMessageBody(floor: number, text: string): Promise<boolean> {
  const ctx = getContext();
  const msg = (ctx?.chat ?? [])[floor] as STMessage | undefined;
  if (!ctx || !msg) return false;
  const th = getTavernHelper();
  if (th && typeof th.setChatMessages === 'function') {
    try {
      await th.setChatMessages([{ message_id: floor, message: text }], { refresh: 'none' });
      setMessageText(msg, text);
      return true;
    } catch (e) {
      diagWarn('mvu', `酒馆助手写回第 ${floor} 楼失败,改用直接写入聊天`, String(e));
      console.warn(`[柏宝书] 酒馆助手写回第 ${floor} 楼失败,改为直接写入聊天`, e);
    }
  } else {
    diagWarn('mvu', `酒馆助手不可用,第 ${floor} 楼正文改为直接写入聊天并保存`);
  }
  try {
    setMessageText(msg, text);
    await ctx.saveChat?.();
    return true;
  } catch (e) {
    diagError('mvu', `写回第 ${floor} 楼正文失败`, String(e));
    console.warn(`[柏宝书] 写回第 ${floor} 楼正文失败`, e);
    return false;
  }
}

/* ============ 读取卡的 [mvu_update] 世界书条目(含禁用的) ============ */

/** 当前角色/聊天实际启用的世界书:角色卡绑定的(主 + 附加)+ 全局启用 + 聊天绑定(去重) */
function enabledWorldbookNames(th: TavernHelperBridge): string[] {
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
    /* 取不到角色绑定就跳过 */
  }
  try {
    if (typeof th.getGlobalWorldbookNames === 'function') (th.getGlobalWorldbookNames() ?? []).forEach(push);
  } catch {
    /* ignore */
  }
  try {
    if (typeof th.getChatWorldbookName === 'function') push(th.getChatWorldbookName('current'));
  } catch {
    /* ignore */
  }
  return [...new Set(names)];
}

/** 当前环境是否检测到 MVU 变量框架(window.Mvu,供设置页提示) */
export function isMvuBridgeAvailable(): boolean {
  return !!getMvu();
}

/** 展开 MVU 规则文本里的酒馆宏({{user}}/{{char}}/{{getvar::…}} 等);未开启或无宏引擎时原样返回 */
export function expandMvuMacros(text: string): string {
  if (!isMvuMacroExpandHere()) return text;
  try {
    const sub = getContext()?.substituteParams;
    if (typeof sub === 'function') return sub(text);
  } catch {
    /* 展开失败保留原文 */
  }
  return text;
}

/** 诊断:MVU 桥接在哪些窗口层级存在(供白话说明/预览排查"为什么没检测到") */
export function describeMvuBridge(): { self: boolean; parent: boolean; top: boolean; tavernHelper: boolean } {
  if (typeof window === 'undefined') return { self: false, parent: false, top: false, tavernHelper: false };
  const probe = (w: unknown): boolean => {
    try { return !!pickMvu(w); } catch { return false; }
  };
  let parent = false;
  let top = false;
  try { parent = probe(window.parent); } catch { /* ignore */ }
  try { top = window.top && window.top !== window.parent ? probe(window.top) : false; } catch { /* ignore */ }
  const th = getTavernHelper();
  const tavernHelper = !!(th && typeof th.getVariables === 'function' && typeof th.replaceVariables === 'function');
  return { self: probe(window), parent, top, tavernHelper };
}

/**
 * 角色卡自带变量引擎适配器(按卡绑定):目前只登记「某一日」。
 * 只有识别到对应角色卡 + 卡脚本置位 __RW_MVU_ENGINE_ACTIVE__ 时才走该适配;
 * 以后给其他卡做适配,只需在 CARD_ENGINE_ADAPTERS 里加一条,互不影响。
 */
export interface CardEngineAdapter {
  id: string;
  label: string;
  /** 按角色名或头像文件名识别这张卡 */
  match: (ch: { name?: string; avatar?: string }) => boolean;
}
const CARD_ENGINE_ADAPTERS: CardEngineAdapter[] = [
  {
    id: 'mouyiri',
    label: '某一日',
    match: ch => /某一日/.test(String(ch.name ?? '')) || /某一日/.test(String(ch.avatar ?? '')),
  },
];

function currentCharacterInfo(): { name?: string; avatar?: string } | null {
  const ctx = getContext();
  if (!ctx || ctx.groupId) return null;
  const list = Array.isArray(ctx.characters) ? ctx.characters : [];
  const idx = ctx.characterId;
  if (idx !== undefined && idx !== null && idx !== '') {
    const byIdx = list[Number(idx)] as { name?: string; avatar?: string } | undefined;
    if (byIdx) return byIdx;
    // 兜底:有些环境 characterId 不是数组下标(字符串 id / 名字 / 头像名),按值再找一遍
    const key = String(idx);
    const byKey = list.find(c => !!c && ((c as { avatar?: string }).avatar === key || c.name === key));
    if (byKey) return byKey as { name?: string; avatar?: string };
  }
  const name = String((ctx as { name2?: string }).name2 ?? '').trim();
  if (name) {
    const byName = list.find(c => !!c && (c.name === name || (c as { avatar?: string }).avatar === name));
    if (byName) return byName as { name?: string; avatar?: string };
    return { name }; // 至少有当前角色名,可按名字匹配适配器
  }
  return null;
}
/** 当前角色卡命中的专用适配器;没登记过的卡返回 null(不套用任何卡的专用逻辑) */
export function currentCardEngineAdapter(): CardEngineAdapter | null {
  const ch = currentCharacterInfo();
  if (!ch) return null;
  return CARD_ENGINE_ADAPTERS.find(a => a.match(ch)) ?? null;
}
/** 卡引擎全局标志:角色脚本启动时会置位 __RW_MVU_ENGINE_ACTIVE__ */
function cardEngineFlagActive(): boolean {
  if (typeof window === 'undefined') return false;
  const probe = (w: unknown): boolean => {
    try { return (w as { __RW_MVU_ENGINE_ACTIVE__?: boolean } | null)?.__RW_MVU_ENGINE_ACTIVE__ === true; } catch { return false; }
  };
  if (probe(window)) return true;
  try { if (probe(window.parent)) return true; } catch { /* ignore */ }
  try { if (window.top && window.top !== window.parent && probe(window.top)) return true; } catch { /* ignore */ }
  return false;
}
/**
 * 当前卡是登记过的「卡自带引擎」卡,且(脚本标志已置位 或 本环境根本没有标准 MVU)。
 * 登记表本身已是白名单,不再把「标志能否从主窗口看到」当成硬门槛:
 * 卡脚本跑在自己的 iframe 里,标志冒不到主窗口时以前会整段跳过写回。
 */
function cardEngineActive(): boolean {
  if (!currentCardEngineAdapter()) return false;
  return cardEngineFlagActive() || !getMvu();
}
export function isCardEngineAvailable(): boolean {
  return cardEngineActive();
}
/** 当前命中的卡适配器显示名(没命中返回空串) */
export function cardEngineLabel(): string {
  return currentCardEngineAdapter()?.label ?? '';
}

/**
 * 收集当前角色/聊天启用的世界书里条目名带 [mvu_update] 的条目内容(条目被禁用也读,供副 API 当规则用)。
 * 不会扫描未启用的世界书。
 */
let entriesCache: { key: string; at: number; entries: MvuEntry[] } | null = null;
const ENTRIES_TTL_MS = 15000;

export async function collectMvuUpdateEntries(): Promise<MvuEntry[]> {
  const th = getTavernHelper();
  if (!th || typeof th.getWorldbook !== 'function') return [];
  // 短期缓存:每次摘要都重读全部世界书开销大,世界书很少变;按 角色+聊天 15 秒内复用
  const cacheKey = `${(getContext() as { characterId?: unknown } | null)?.characterId ?? ''}|${getContext()?.getCurrentChatId?.() ?? ''}`;
  if (entriesCache && entriesCache.key === cacheKey && Date.now() - entriesCache.at < ENTRIES_TTL_MS) {
    return entriesCache.entries;
  }
  const out: MvuEntry[] = [];
  const names = enabledWorldbookNames(th);
  for (const world of names) {
    let entries: unknown[] = [];
    try {
      entries = (await th.getWorldbook(world)) ?? [];
    } catch {
      continue;
    }
    for (const raw of entries) {
      if (!isPlainObject(raw)) continue;
      const name = String(raw.name ?? raw.comment ?? '');
      if (!/\[mvu_update\]/i.test(name)) continue;
      const content = typeof raw.content === 'string' ? raw.content.trim() : '';
      if (!content) continue;
      const uid = typeof raw.uid === 'number' || typeof raw.uid === 'string' ? raw.uid : undefined;
      out.push({ world, name, enabled: raw.enabled !== false && raw.disable !== true, content, uid });
    }
  }
  entriesCache = { key: cacheKey, at: Date.now(), entries: out };
  return out;
}

/** 自动读到的规则正文(各条目内容拼接);读不到返回空串;可传条目过滤(对话会话勾选) */
export async function collectMvuRulesText(
  filter?: (world: string, name: string, uid?: number | string) => boolean,
): Promise<string> {
  const entries = await collectMvuUpdateEntries();
  return entries
    .filter(e => !filter || filter(e.world, e.name, e.uid))
    .map(e => e.content)
    .join('\n\n');
}

/* ============ 当前 MVU 变量(提示词输入用) ============ */

/** 聊天级基准存储(第 0 楼写入前的初始变量快照,存 chatMetadata,重开聊天也在) */
const MVU_BASE_KEY = 'baibai_mvu_base';
function readStoredBase(): Record<string, unknown> | null {
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  const raw = meta?.[MVU_BASE_KEY];
  if (isPlainObject(raw) && isPlainObject(raw.data)) return raw.data as Record<string, unknown>;
  // 兜底:基准同时抄在第一条消息的 extra 里,聊天元数据被清掉也能找回
  const first = ctx?.chat?.[0] as { extra?: Record<string, unknown> } | undefined;
  const extraBase = first?.extra?.[MVU_BASE_KEY];
  return isPlainObject(extraBase) ? (extraBase as Record<string, unknown>) : null;
}
function saveStoredBase(data: Record<string, unknown>): void {
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  if (meta) {
    meta[MVU_BASE_KEY] = { data: cloneJson(data) };
    ctx?.saveMetadataDebounced?.();
  }
  // 冗余一份在第一条消息 extra 里(随聊天文件保存)
  const first = ctx?.chat?.[0] as { extra?: Record<string, unknown> } | undefined;
  if (first) {
    first.extra = { ...(first.extra ?? {}), [MVU_BASE_KEY]: cloneJson(data) };
    void ctx?.saveChat?.();
  }
}

/** 找 <= floor 的最近一份带 stat_data 的 MVU 数据(floor<0 表示不限制) */
function findMvuDataAtOrBefore(floor: number): Record<string, unknown> | null {
  const chat = getContext()?.chat ?? [];
  const end = Math.min(floor, chat.length - 1);
  for (let i = end; i >= 0; i--) {
    const data = readMvuData({ type: 'message', message_id: i });
    if (data && isPlainObject(data.stat_data)) return data;
  }
  return null;
}

/**
 * 本轮(floor)之前应作为基准的 MVU 数据:
 *  - floor > 0:取 floor-1 及之前最近一份;
 *  - floor === 0:优先用已保存的初始基准,其次取第 0 楼当前数据(并顺手保存为基准)。
 */
function resolveBaseData(floor: number): Record<string, unknown> | null {
  if (floor > 0) {
    const prev = findMvuDataAtOrBefore(floor - 1);
    if (prev) return prev;
  }
  const stored = readStoredBase();
  if (stored) return stored;
  const first = findMvuDataAtOrBefore(floor);
  if (first) {
    saveStoredBase(first);
    return first;
  }
  return null;
}

/** 供副 API 提示词用:本轮之前的 stat_data(只读,不写基准;只用消息级变量) */
export function readMvuStatDataBeforeFloor(floor: number): Record<string, unknown> | null {
  let data: Record<string, unknown> | null = null;
  if (floor > 0) data = findMvuDataAtOrBefore(floor - 1);
  if (!data) data = readStoredBase();
  if (!data) data = findMvuDataAtOrBefore(Math.max(0, floor));
  return data && isPlainObject(data.stat_data) ? (data.stat_data as Record<string, unknown>) : null;
}

/** 读取某楼叶子里的变量命令(扫描/重新处理用;无叶子或无命令返回空串) */
export function mvuLeafCommandAt(floor: number): string {
  const ctx = getContext();
  const chat = (ctx?.chat ?? []) as unknown as Array<Record<string, unknown>>;
  return leafMvuUpdate(chat, floor);
}

/** 当前聊天的 MVU 变量存在哪:消息级 / 聊天级 / 没读到(预览提示用) */
export function detectMvuStorage(): 'message' | 'chat' | 'none' {
  const data = findMvuDataAtOrBefore(Number.MAX_SAFE_INTEGER);
  if (data && isPlainObject(data.stat_data)) return 'message';
  const chatData = readMvuData({ type: 'chat' });
  if (chatData && isPlainObject(chatData.stat_data)) return 'chat';
  return 'none';
}

/** 当前聊天最近一份消息级 MVU stat_data(设置页预览用) */
export function readLatestMvuStatData(): Record<string, unknown> | null {
  const data = findMvuDataAtOrBefore(Number.MAX_SAFE_INTEGER);
  return data && isPlainObject(data.stat_data) ? (data.stat_data as Record<string, unknown>) : null;
}

/* ============ 变量变化对比(按楼) ============ */

export interface FloorVarDiff {
  floor: number;
  /** 对比基准楼(该楼之前最近一份带 stat_data 的楼);null = 没有更早的数据,按「初始为空」对比 */
  baseFloor: number | null;
  /** null = 该楼没有变量数据 */
  result: VarDiffResult | null;
}

/** 读某楼的 stat_data(标准 MVU 走 window.Mvu,卡引擎走酒馆助手消息变量) */
export function readStatDataAtFloor(floor: number): Record<string, unknown> | null {
  const data = readMvuData({ type: 'message', message_id: floor });
  return data && isPlainObject(data.stat_data) ? (data.stat_data as Record<string, unknown>) : null;
}

function findPrevStatDataFloor(floor: number): number {
  for (let i = floor - 1; i >= 0; i--) {
    if (readStatDataAtFloor(i)) return i;
  }
  return -1;
}

/** 第 floor 楼的变量变化:diff(上一份有变量的楼, 本楼) */
export function getFloorVarChanges(floor: number): FloorVarDiff {
  const after = readStatDataAtFloor(floor);
  if (!after) return { floor, baseFloor: null, result: null };
  const base = findPrevStatDataFloor(floor);
  const before = base >= 0 ? readStatDataAtFloor(base) ?? {} : {};
  return { floor, baseFloor: base >= 0 ? base : null, result: diffStatData(before, after) };
}

/* 聊天级 MVU 变量的初始基准(整局一份,重放时从它起按楼依次 apply) */
const MVU_CHAT_BASE_KEY = 'baibai_mvu_base_chat';
function readStoredChatBase(): Record<string, unknown> | null {
  const meta = getContext()?.chatMetadata as Record<string, unknown> | undefined;
  const raw = meta?.[MVU_CHAT_BASE_KEY];
  return isPlainObject(raw) && isPlainObject(raw.data) ? (raw.data as Record<string, unknown>) : null;
}
function saveStoredChatBase(data: Record<string, unknown>): void {
  const ctx = getContext();
  const meta = ctx?.chatMetadata as Record<string, unknown> | undefined;
  if (!meta) return;
  meta[MVU_CHAT_BASE_KEY] = { data: cloneJson(data) };
  ctx?.saveMetadataDebounced?.();
}

/* ============ 按楼重放并写回 ============ */

interface LeafLike {
  swipe?: number;
  delta?: { mvuUpdate?: unknown };
}
function leafMvuUpdate(chat: Array<Record<string, unknown>>, floor: number): string {
  const msg = chat[floor] as { extra?: { bbs_leaf?: LeafLike }; swipe_id?: number } | undefined;
  const leaf = msg?.extra?.bbs_leaf;
  if (!leaf || !isPlainObject(leaf.delta)) return '';
  if (typeof leaf.swipe === 'number' && typeof msg?.swipe_id === 'number' && leaf.swipe !== msg.swipe_id) return '';
  const text = leaf.delta.mvuUpdate;
  return typeof text === 'string' ? text.trim() : '';
}

/* ============ 手动改值标记:重算时以手动改后的值为准,不被叶子命令覆盖 ============ */

const MVU_MANUAL_FLAG = 'bbs_mvu_manual';
function isMvuManualFloor(chatLoose: Array<Record<string, unknown>>, floor: number): boolean {
  const msg = chatLoose[floor] as { extra?: Record<string, unknown> } | undefined;
  return msg?.extra?.[MVU_MANUAL_FLAG] === true;
}
function markMvuManualFloor(floor: number): void {
  const msg = getContext()?.chat?.[floor] as { extra?: Record<string, unknown> } | undefined;
  if (msg) msg.extra = { ...(msg.extra ?? {}), [MVU_MANUAL_FLAG]: true };
}
/** 叶子被重摘/编辑/删除时清掉手动标记,让新命令重新生效(由 apply/engine 在叶子变动处调用) */
export function clearMvuManualFlag(floor: number): void {
  const msg = getContext()?.chat?.[floor] as { extra?: Record<string, unknown> } | undefined;
  if (msg?.extra && msg.extra[MVU_MANUAL_FLAG] === true) {
    const { [MVU_MANUAL_FLAG]: _drop, ...rest } = msg.extra;
    msg.extra = rest;
  }
}

/* ============ 写回记录(变量页「上次写回」展示用) ============ */

export interface MvuWriteInfo {
  at: number;
  /** mvu=写入 MVU 变量;card=写回正文 <UpdateVariable> 块 */
  mode: 'mvu' | 'card';
  status: 'updated' | 'noop';
  /** 实际写入/改动的楼层 */
  floors: number[];
  /** 本次涉及的命令文本(按楼) */
  updates: { floor: number; text: string }[];
  /** 没有写回时的原因(检测不到引擎/接口等),供变量页提示 */
  reason?: string;
}
let lastWrite: MvuWriteInfo | null = null;
const writeSubs = new Set<(info: MvuWriteInfo) => void>();
export function getLastMvuWrite(): MvuWriteInfo | null {
  return lastWrite;
}
export function subscribeMvuWrite(cb: (info: MvuWriteInfo) => void): () => void {
  writeSubs.add(cb);
  return () => { writeSubs.delete(cb); };
}
function recordWrite(info: MvuWriteInfo): void {
  lastWrite = info;
  for (const cb of writeSubs) {
    try { cb(info); } catch { /* ignore */ }
  }
  // 每次变量更新(成功或失败)的左上角小提示:开关在变量页 → MVU 变量 → 接管设置
  if (apiSettings.mvuUpdateNotify === true) {
    try {
      if (info.status === 'updated') {
        const floors = info.floors.slice();
        let count = 0;
        try {
          for (const f of floors) count += getFloorVarChanges(f).result?.summary.total ?? 0;
        } catch { /* 读不到 stat_data 就不显示处数 */ }
        const title = floors.length > 1 ? `第 ${floors.join('、')} 楼变量变化` : `第 ${floors[0]} 楼变量变化`;
        toastUpdate(
          `MVU 变量已更新 · 第 ${floors.join('、')} 楼${count ? ` · ${count} 处变化` : ''}${info.mode === 'card' ? ' · 写回正文' : ''}`,
          'success',
          () => openVarDiff(floors, title),
        );
      } else if (info.reason) {
        toastUpdate(`MVU 未写回 · ${info.reason}`, 'error');
      } else if (info.updates.length) {
        toastUpdate(`MVU 变量无变化 · 第 ${info.updates.map(u => u.floor).join('、')} 楼`, 'warning');
      } else {
        toastUpdate('MVU 本次没有变量更新', 'info');
      }
    } catch { /* 提示失败不影响写回 */ }
  }
}

let running: Promise<number[]> | null = null;
let pendingFrom: number | null = null;
let pendingSkipLeafless = true;

/**
 * 从 startFloor 起按楼重放并覆盖写回 MVU 变量。
 *  - 基准 = startFloor 之前的 MVU 变量(第 0 楼用保存的初始基准);
 *  - 每楼:有叶子且带 mvuUpdate → parseMessage(命令, 上一楼结果);否则沿用上一楼结果;
 *  - 与现有变量相同则不写不刷新;写后广播事件并让酒馆助手重渲染该楼。
 * 串行 + 合并:重放中再次请求,记录最早的起始楼层,本轮结束后自动再跑一遍。
 */
export function recomputeMvuFrom(startFloor: number, opts?: { skipLeafless?: boolean }): Promise<number[]> {
  if (!isMvuTakeoverHere()) return Promise.resolve([]);
  const from = Math.max(0, Math.floor(startFloor) || 0);
  const skip = opts?.skipLeafless === true;
  if (pendingFrom === null) {
    pendingFrom = from;
    pendingSkipLeafless = skip;
  } else {
    pendingFrom = Math.min(pendingFrom, from);
    pendingSkipLeafless = pendingSkipLeafless && skip; // 任一次需要全量回退(删叶等),就按全量跑
  }
  if (running) return running;
  running = (async () => {
    const all: number[] = [];
    while (pendingFrom !== null) {
      const start = pendingFrom;
      const skipNow = pendingSkipLeafless;
      pendingFrom = null;
      pendingSkipLeafless = true;
      try {
        const written = await recomputeOnce(start, skipNow);
        all.push(...written);
      } catch (e) {
        console.warn('[柏宝书] MVU 变量重放异常', e);
      }
    }
    running = null;
    return all;
  })();
  return running;
}

const UPDATE_BLOCK_RE = /<UpdateVariable(?:\s[^>]*)?>[\s\S]*?<\/UpdateVariable\s*>/gi;
/** 把一段命令文本规范成 <UpdateVariable>...</UpdateVariable> 块(内部顺带补 <JSONPatch>/分号);空文本返回空串 */
function normalizeUpdateBlock(raw: string): string {
  return wrapUpdateBlock(raw);
}
/** 去掉正文里已有的 <UpdateVariable> 块(主模型自己输出的或我们上次写的),得到干净正文 */
function stripUpdateBlocks(text: string): string {
  return String(text ?? '').replace(UPDATE_BLOCK_RE, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * 角色卡自带变量引擎模式:不改它的变量,只按楼把叶子里的 mvuUpdate 写成正文末尾的 <UpdateVariable> 块
 * (没有则从正文移除),再 emit message_updated 让卡脚本重算状态链并刷新状态栏。
 */
async function recomputeCardEngine(startFloor: number, skipLeafless = false): Promise<number[]> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  if (!ctx || !chat.length) return [];
  if (!engineActiveHere()) return [];
  const chatId = ctx.getCurrentChatId?.() ?? '';
  const start = Math.max(0, Math.min(startFloor, chat.length - 1));
  const chatLoose = chat as unknown as Array<Record<string, unknown>>;
  const changed: number[] = [];
  const failed: number[] = [];
  const updates: { floor: number; text: string }[] = [];
  for (let f = start; f < chat.length; f++) {
    if ((ctx.getCurrentChatId?.() ?? '') !== chatId) break;
    const msg = chat[f] as { mes?: string; is_user?: boolean; is_system?: boolean } | undefined;
    if (!msg || msg.is_user || msg.is_system) continue;
    const current = String(msg.mes ?? '');
    const rawUpdate = leafMvuUpdate(chatLoose, f);
    // 翻页场景:还没摘过的页(无叶子)不碰它正文里的块(可能是主模型原始输出)
    if (skipLeafless && !rawUpdate) continue;
    if (rawUpdate) updates.push({ floor: f, text: rawUpdate });
    const desired = normalizeUpdateBlock(rawUpdate);
    const base = stripUpdateBlocks(current);
    const target = desired ? `${base}\n\n${desired}` : base;
    if (target === current) continue;
    if (await writeMessageBody(f, target)) changed.push(f);
    else failed.push(f);
  }
  if (!changed.length) {
    const reason = failed.length ? `第 ${failed.join('、')} 楼正文写回失败` : undefined;
    diagInfo('mvu', `卡引擎:无改动(扫描第 ${start}~${chat.length - 1} 楼,带命令 ${updates.length} 条)${reason ? ` · ${reason}` : ''}`);
    recordWrite({ at: Date.now(), mode: 'card', status: 'noop', floors: [], updates, ...(reason ? { reason } : {}) });
    return [];
  }
  // 通知卡脚本重算(它监听 message_updated / message_edited → 从该楼起重放状态链 → 刷新状态栏)
  try {
    await ctx.eventSource?.emit?.('message_updated', changed[0]);
  } catch (e) {
    diagWarn('mvu', `触发角色脚本重算失败(已写入正文但卡脚本可能没刷新)`, String(e));
    console.warn('[柏宝书] 触发角色脚本重算失败', e);
  }
  await refreshMessages(changed);
  diagInfo('mvu', `卡引擎写回正文:第 ${changed.join('、')} 楼`, updates.map(u => `#${u.floor}: ${u.text}`).join('\n'));
  recordWrite({ at: Date.now(), mode: 'card', status: 'updated', floors: changed, updates });
  return changed;
}

async function recomputeOnce(startFloor: number, skipLeafless = false): Promise<number[]> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  if (!ctx || !chat.length) return [];
  if (!engineActiveHere()) {
    diagWarn('mvu', '重放跳过: 插件总开关关闭或当前角色被排除');
    return [];
  }
  // 角色卡自带变量引擎优先:写回 <UpdateVariable> 块 → 卡脚本自己结算并刷新状态栏
  if (cardEngineActive()) return recomputeCardEngine(startFloor, skipLeafless);
  const mvu = getMvu();
  if (!mvu) {
    warnNoMvuOnce();
    const reason = currentCardEngineAdapter()
      ? '检测到已适配的角色卡,但没识别到卡引擎标志/变量接口,未写回'
      : '未检测到标准 MVU(window.Mvu),当前角色卡也不在已适配的角色卡列表里';
    diagWarn('mvu', `重放跳过: ${reason}`);
    recordWrite({ at: Date.now(), mode: 'mvu', status: 'noop', floors: [], updates: [], reason });
    return [];
  }
  if (typeof mvu.parseMessage !== 'function') {
    console.warn('[柏宝书] 当前 MVU 版本未提供 parseMessage,无法解析变量更新命令');
    diagWarn('mvu', '重放跳过: 当前 MVU 版本未提供 parseMessage');
    recordWrite({ at: Date.now(), mode: 'mvu', status: 'noop', floors: [], updates: [], reason: '当前 MVU 版本未提供 parseMessage,无法解析变量更新命令' });
    return [];
  }
  const chatId = ctx.getCurrentChatId?.() ?? '';
  const start = Math.max(0, Math.min(startFloor, chat.length - 1));
  const baseData = resolveBaseData(start);
  if (!baseData) {
    diagWarn('mvu', `重放跳过: 第 ${start} 楼之前读不到 MVU 基准变量(stat_data)`);
    return [];
  }
  let prev: Record<string, unknown> = cloneJson(baseData);

  const written: number[] = [];
  const failed: number[] = [];
  const updates: { floor: number; text: string }[] = [];
  const chatLoose = chat as unknown as Array<Record<string, unknown>>;
  for (let f = start; f < chat.length; f++) {
    if ((ctx.getCurrentChatId?.() ?? '') !== chatId) break;
    const existing = readMvuData({ type: 'message', message_id: f });
    if (!existing || !isPlainObject(existing.stat_data)) continue; // 非 MVU 楼层:跳过,不改变基准
    // 手动改过当前值的楼层:以它现有值为准,跳过本楼叶子命令;后续楼层从它继续重放
    if (isMvuManualFloor(chatLoose, f)) { prev = cloneJson(existing); continue; }
    let next: Record<string, unknown> = prev;
    const update = leafMvuUpdate(chatLoose, f);
    // 翻页场景:还没摘过的页不覆盖它自己的变量快照
    if (skipLeafless && !update) continue;
    if (update) {
      updates.push({ floor: f, text: update });
      try {
        // 兜底规范化:裸 JSON 补丁自动包 <JSONPatch>、lodash 命令缺分号自动补(模型漏标签时 MVU 会静默忽略)
        const cmd = normalizeMvuCommand(update);
        if (cmd && cmd !== update) {
          diagInfo('mvu', `第 ${f} 楼变量命令已自动补全包装(<JSONPatch>/分号)`, `原命令: ${update.slice(0, 300)}`);
        }
        // parseMessage 内部会自己克隆 old_data,这里直接传 prev,省一次整份深拷贝
        const parsed = await mvu.parseMessage!(cmd || update, prev);
        if (parsed && isPlainObject(parsed)) {
          next = parsed;
          // 诊断:逐条核对 JSONPatch 操作是否真的生效(MVU 对无效 op 会静默跳过)
          try {
            const ops = extractPatchOps(cmd || update);
            if (ops && isPlainObject(prev.stat_data) && isPlainObject(parsed.stat_data)) {
              const bad = checkPatchOpsApplied(
                prev.stat_data as Record<string, unknown>,
                parsed.stat_data as Record<string, unknown>,
                ops,
              );
              if (bad.length) {
                const detail = bad.map(b => `${b.op} ${b.path}: ${b.reason}`).join('\n');
                diagWarn('mvu', `第 ${f} 楼有 ${bad.length}/${ops.length} 个变量操作未生效`, detail);
                console.warn(`[柏宝书] 第 ${f} 楼变量命令有操作未生效:`, bad);
              }
            }
          } catch {
            /* 诊断失败不影响写回 */
          }
        }
      } catch (e) {
        console.warn(`[柏宝书] 解析第 ${f} 楼 MVU 更新命令失败`, e);
      }
    }
    // 只比较 stat_data:数值没变就不写不刷新(no-op 更新直接跳过,省掉一次写盘和重渲染)
    if (!deepEqual(existing.stat_data, next.stat_data)) {
      const ok = await writeMvuData(next, { type: 'message', message_id: f });
      if (ok) written.push(f);
      else failed.push(f);
    }
    prev = next;
  }
  if ((ctx.getCurrentChatId?.() ?? '') === chatId) await refreshMessages(written);
  const failReason = !written.length && failed.length ? `第 ${failed.join('、')} 楼写入 MVU 变量失败` : undefined;
  diagInfo(
    'mvu',
    `标准 MVU 写回:写入第 ${written.length ? written.join('、') : '(无变化)'} 楼${failReason ? ` · ${failReason}` : ''}`,
    updates.length ? updates.map(u => `#${u.floor}: ${u.text}`).join('\n') : `扫描第 ${start}~${chat.length - 1} 楼,无命令`,
  );
  recordWrite({ at: Date.now(), mode: 'mvu', status: written.length ? 'updated' : 'noop', floors: written, updates, ...(failReason ? { reason: failReason } : {}) });
  return written;
}

/**
 * 新楼占位:开启接管且为标准 MVU 卡时,新 AI 楼还没有变量,状态栏会读不到 stat_data 而渲染异常(乱码)。
 * 在新楼渲染时先把上一楼的 MVU 数据复制一份到该楼(与原生 MVU 的初始化行为一致),摘要写回后再覆盖。
 */
export async function seedMvuFloorIfMissing(floor: number): Promise<boolean> {
  if (!isMvuTakeoverHere() || !engineActiveHere()) return false;
  if (cardEngineActive()) return false;
  const mvu = getMvu();
  if (!mvu || typeof mvu.parseMessage !== 'function') return false;
  const existing = readMvuData({ type: 'message', message_id: floor });
  if (existing && isPlainObject(existing.stat_data)) return false;
  const prev = floor > 0 ? findMvuDataAtOrBefore(floor - 1) : readStoredBase();
  if (!prev || !isPlainObject(prev.stat_data)) return false;
  const ok = await writeMvuData(cloneJson(prev), { type: 'message', message_id: floor });
  if (ok) await refreshMessages([floor]);
  return ok;
}

/* ============ 手动编辑当前 MVU 值(变量页 MVU 页签的小铅笔) ============ */

export interface MvuEditable {
  floor: number;
  mode: 'mvu' | 'card';
  /** 标准 MVU:stat_data 的 JSON 文本;卡引擎:<UpdateVariable> 内的命令文本 */
  text: string;
}

const CARD_BLOCK_INNER_RE = /<UpdateVariable(?:\s[^>]*)?>([\s\S]*?)<\/UpdateVariable\s*>/i;

function latestMvuFloor(): number {
  const chat = getContext()?.chat ?? [];
  for (let i = chat.length - 1; i >= 0; i--) {
    const data = readMvuData({ type: 'message', message_id: i });
    if (data && isPlainObject(data.stat_data)) return i;
  }
  return -1;
}

/** 卡引擎模式下一楼的变量命令:优先叶子 mvuUpdate,其次正文里的 <UpdateVariable> 块 */
function cardCommandAt(chatLoose: Array<Record<string, unknown>>, floor: number): string {
  const upd = leafMvuUpdate(chatLoose, floor);
  if (upd) return upd;
  const msg = chatLoose[floor] as { mes?: string } | undefined;
  const m = CARD_BLOCK_INNER_RE.exec(String(msg?.mes ?? ''));
  return m ? m[1].trim() : '';
}

function latestCardFloor(): number {
  const chatLoose = (getContext()?.chat ?? []) as unknown as Array<Record<string, unknown>>;
  for (let i = chatLoose.length - 1; i >= 0; i--) {
    const m = chatLoose[i] as { is_user?: boolean; is_system?: boolean } | undefined;
    if (!m || m.is_user || m.is_system) continue;
    if (cardCommandAt(chatLoose, i)) return i;
  }
  return -1;
}

/** 读出当前可编辑的 MVU 值:标准 MVU 取最新一楼 stat_data;卡引擎取最新一楼变量命令 */
export function readCurrentMvuEditable(): MvuEditable | null {
  if (!isMvuTakeoverHere()) return null;
  if (cardEngineActive()) {
    const floor = latestCardFloor();
    if (floor < 0) return null;
    const chatLoose = (getContext()?.chat ?? []) as unknown as Array<Record<string, unknown>>;
    return { floor, mode: 'card', text: cardCommandAt(chatLoose, floor) };
  }
  const floor = latestMvuFloor();
  if (floor < 0) return null;
  const data = readMvuData({ type: 'message', message_id: floor });
  if (!data || !isPlainObject(data.stat_data)) return null;
  return { floor, mode: 'mvu', text: JSON.stringify(data.stat_data, null, 2) };
}

/**
 * 保存手动编辑:
 *  - 标准 MVU:直接写回最新一楼 stat_data,打手动标记(之后重算以它为基准,直到该楼被重摘/删叶),刷新该楼;
 *  - 卡引擎:改最新一楼叶子里的命令(没有叶子则直接改正文块),再让卡脚本重算。
 */
export async function writeCurrentMvuEditable(text: string): Promise<{ ok: boolean; error?: string }> {
  if (!isMvuTakeoverHere()) return { ok: false, error: '请先在变量页开启「接管 MVU 变量」' };
  if (cardEngineActive()) return writeCardEditable(text);
  const th = getTavernHelper();
  const canWrite = !!getMvu() || typeof th?.replaceVariables === 'function';
  if (!canWrite) return { ok: false, error: '没检测到 MVU 变量接口,无法写入' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'JSON 格式不对,请检查括号/引号/逗号' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: '根必须是对象 {…}' };
  const floor = latestMvuFloor();
  if (floor < 0) return { ok: false, error: '当前聊天没有 MVU 变量可改' };
  const existing = readMvuData({ type: 'message', message_id: floor });
  if (!existing) return { ok: false, error: '读不到该楼的 MVU 变量' };
  const next: Record<string, unknown> = { ...existing, stat_data: parsed };
  const ok = await writeMvuData(next, { type: 'message', message_id: floor });
  if (!ok) return { ok: false, error: '写入 MVU 变量失败' };
  markMvuManualFloor(floor);
  await refreshMessages([floor]);
  try { void getContext()?.saveChat?.(); } catch { /* ignore */ }
  return { ok: true };
}

async function writeCardEditable(text: string): Promise<{ ok: boolean; error?: string }> {
  const cmd = normalizeMvuCommand(String(text ?? '').trim());
  if (!cmd) return { ok: false, error: '命令不能为空' };
  const ctx = getContext();
  const chatLoose = (ctx?.chat ?? []) as unknown as Array<Record<string, unknown>>;
  const floor = latestCardFloor();
  if (floor < 0) return { ok: false, error: '当前没有可编辑的变量命令' };
  const msg = chatLoose[floor] as { extra?: { bbs_leaf?: { delta?: Record<string, unknown> } }; mes?: string };
  const leaf = msg?.extra?.bbs_leaf;
  if (leaf && isPlainObject(leaf.delta)) {
    leaf.delta.mvuUpdate = cmd;
    msg.extra = { ...(msg.extra ?? {}), bbs_leaf: leaf };
    try { void ctx?.saveChat?.(); } catch { /* ignore */ }
    await recomputeCardEngine(floor, true);
    return { ok: true };
  }
  // 还没摘过(没有叶子):直接改正文里的块并通知卡脚本重算
  const target = `${stripUpdateBlocks(String(msg.mes ?? ''))}\n\n${normalizeUpdateBlock(cmd)}`;
  if (!(await writeMessageBody(floor, target))) return { ok: false, error: '写回正文失败' };
  await ctx?.eventSource?.emit?.('message_updated', floor);
  await refreshMessages([floor]);
  return { ok: true };
}

/* ============ 纠正模式:把某楼的新变量命令写回 ============ */

/**
 * 用新的变量命令替换某楼摘要里的 mvuUpdate 并重放:
 *  - 标准 MVU:改叶子命令 → 清手动标记 → 从该楼重放(parseMessage + replaceMvuData);
 *  - 卡引擎(某一日):改叶子命令 → 重写正文 <UpdateVariable> 块并触发卡脚本重算。
 */
export async function applyMvuUpdateForFloor(floor: number, command: string): Promise<{ ok: boolean; error?: string }> {
  const cmd = normalizeMvuCommand(String(command ?? '').trim());
  if (!cmd) return { ok: false, error: '命令为空' };
  if (!isMvuTakeoverHere()) return { ok: false, error: '未开启 MVU 变量接管' };
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const msg = chat[floor] as
    | { extra?: { bbs_leaf?: { delta?: Record<string, unknown> } }; mes?: string; is_user?: boolean; is_system?: boolean }
    | undefined;
  if (!msg || msg.is_user || msg.is_system) return { ok: false, error: '该楼不是 AI 楼' };

  if (cardEngineActive()) {
    const leaf = msg.extra?.bbs_leaf;
    if (leaf && isPlainObject(leaf.delta)) {
      leaf.delta.mvuUpdate = cmd;
      msg.extra = { ...(msg.extra ?? {}), bbs_leaf: leaf };
      clearMvuManualFlag(floor);
      try { void ctx?.saveChat?.(); } catch { /* ignore */ }
      await recomputeCardEngine(floor, true);
      return { ok: true };
    }
    // 没有叶子:直接改正文块并通知卡脚本重算
    const target = `${stripUpdateBlocks(String(msg.mes ?? ''))}\n\n${normalizeUpdateBlock(cmd)}`;
    if (!(await writeMessageBody(floor, target))) return { ok: false, error: '写回正文失败' };
    await ctx?.eventSource?.emit?.('message_updated', floor);
    await refreshMessages([floor]);
    return { ok: true };
  }

  const leaf = msg.extra?.bbs_leaf;
  if (!leaf || !isPlainObject(leaf.delta)) return { ok: false, error: '该楼还没有摘要,无法纠正变量' };
  const existing = readMvuData({ type: 'message', message_id: floor });
  if (!existing || !isPlainObject(existing.stat_data)) return { ok: false, error: '该楼还没有 MVU 变量,无法写回' };
  leaf.delta.mvuUpdate = cmd;
  msg.extra = { ...(msg.extra ?? {}), bbs_leaf: leaf };
  clearMvuManualFlag(floor);
  try { void ctx?.saveChat?.(); } catch { /* ignore */ }
  await recomputeMvuFrom(floor);
  return { ok: true };
}

/** 撤回纠正:把某楼的变量命令恢复成覆盖前的旧命令(允许为空)并重放 */
export async function restoreMvuCommandForFloor(floor: number, oldCommand: string): Promise<{ ok: boolean; error?: string }> {
  if (!isMvuTakeoverHere()) return { ok: false, error: '未开启 MVU 变量接管' };
  const cmd = normalizeMvuCommand(String(oldCommand ?? '').trim());
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const msg = chat[floor] as
    | { extra?: { bbs_leaf?: { delta?: Record<string, unknown> } }; mes?: string; is_user?: boolean; is_system?: boolean }
    | undefined;
  if (!msg || msg.is_user || msg.is_system) return { ok: false, error: '该楼不是 AI 楼' };

  if (cardEngineActive()) {
    const leaf = msg.extra?.bbs_leaf;
    if (leaf && isPlainObject(leaf.delta)) {
      if (cmd) leaf.delta.mvuUpdate = cmd;
      else delete leaf.delta.mvuUpdate;
      msg.extra = { ...(msg.extra ?? {}), bbs_leaf: leaf };
      clearMvuManualFlag(floor);
      try { void ctx?.saveChat?.(); } catch { /* ignore */ }
    }
    // 直接按旧命令重写正文块(包括旧命令为空时移除块),再通知卡脚本重算
    const base = stripUpdateBlocks(String(msg.mes ?? ''));
    const target = cmd ? `${base}\n\n${normalizeUpdateBlock(cmd)}` : base;
    if (target !== String(msg.mes ?? '')) {
      if (!(await writeMessageBody(floor, target))) return { ok: false, error: '写回正文失败' };
    }
    await ctx?.eventSource?.emit?.('message_updated', floor);
    await refreshMessages([floor]);
    return { ok: true };
  }

  const leaf = msg.extra?.bbs_leaf;
  if (!leaf || !isPlainObject(leaf.delta)) return { ok: false, error: '该楼还没有摘要,无法撤回' };
  if (cmd) leaf.delta.mvuUpdate = cmd;
  else delete leaf.delta.mvuUpdate;
  msg.extra = { ...(msg.extra ?? {}), bbs_leaf: leaf };
  clearMvuManualFlag(floor);
  try { void ctx?.saveChat?.(); } catch { /* ignore */ }
  await recomputeMvuFrom(floor);
  return { ok: true };
}

/* ============ 诊断日志:环境信息提供者(复制诊断报告时附在头部) ============ */

registerDiagEnvProvider(() => {
  const ctx = getContext();
  const bridge = describeMvuBridge();
  const adapter = currentCardEngineAdapter();
  const last = getLastMvuWrite();
  const lines = [
    `版本: ${PLUGIN_VERSION}`,
    `角色: ${currentCharName() ?? '(无/群聊)'} | 聊天: ${ctx?.getCurrentChatId?.() ?? '(无)'} | 楼层数: ${ctx?.chat?.length ?? 0}`,
    `引擎检测: 标准MVU(${bridge.self ? 'window' : bridge.parent ? 'parent' : bridge.top ? 'top' : '无'}) | 卡引擎适配: ${adapter ? adapter.label : '未命中'} | 卡脚本标志: ${cardEngineFlagActive() ? '是' : '否'} | 酒馆助手变量接口: ${bridge.tavernHelper ? '有' : '无'} | 酒馆助手消息接口: ${getTavernHelper()?.setChatMessages ? '有' : '无'}`,
    `当前判定: ${cardEngineActive() ? '角色卡自带变量引擎' : getMvu() ? '标准 MVU' : '未检测到'} | 接管: ${isMvuTakeoverHere() ? '开' : '关'} | 引擎生效: ${engineActiveHere() ? '是' : '否'}`,
  ];
  if (last) {
    lines.push(
      `上次写回: ${new Date(last.at).toLocaleString()} | ${last.mode === 'card' ? '写回正文变量块' : '写入 MVU 变量'} | ${last.status === 'updated' ? '已更新' : '无变化'} | 楼层 ${last.floors.join('、') || '-'}${last.reason ? ` | 原因: ${last.reason}` : ''}`,
    );
  }
  return lines;
});
