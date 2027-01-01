/**
 * AI 对话:状态、多会话、持久化、流式请求、编辑/删除/重新生成、确认写回。
 * 对话记录跟聊天绑定:优先存 TauriTavern 聊天存储(每聊天独立),不可用时降级 localStorage。
 * 每个模式可以有多条会话;初始化结果填入后跟随角色/世界书保存,不受换聊天影响。
 */
import { reactive } from 'vue';
import { mainApiAvailable, requestCompletion, requestViaMainApi, type ChatMsg } from '@/api/client';
import { addWorldbookLog, apiSettings, currentCharKey, currentCharMvuRule, getChannelForTask, markWorldbookLogUndoneByBackup, setCurrentCharMvuRule } from '@/api/settings';
import { prevAiFloor, renderWorldInfoText } from '@/memory/engine';
import { refreshInjection } from '@/memory/inject';
import { applyMvuUpdateForFloor, collectMvuRulesText, expandMvuMacros, restoreMvuCommandForFloor } from '@/memory/mvuSync';
import { memory, replaceVarsTemplate } from '@/memory/store';
import type { JsonValue } from '@/memory/types';
import { getContext } from '@/st/context';
import { ttStoreGet, ttStoreSet } from '@/st/tauritavern';
import { toast } from '@/st/toast';
import { buildCorrectionSystem, buildFreeChatSystem, buildInitSystem, parseCorrectionResponse, parseInitOutput, type SystemBlock } from './prompts';
import { applySettingChanges, extractSettingsPatch, stripSettingsPatchForStreaming } from './settingsPatch';
import type { ChatItem, ChatMode, InitVars, WorldbookEdit } from './types';
import { applyWorldbookEdits, readFullWorldbooks, restoreWorldbookBackup, stripBaibaiTitlePrefix, worldbookEntryKey } from './worldbook';
import { extractWorldbookPick, stripWorldbookPickForStreaming } from './worldbookPick';

const NS = 'baibai-book-chat';
const KEY = 'threads';
const LS_PREFIX = 'bbs.chat.threads.';

export interface ChatSession {
  id: string;
  mode: ChatMode;
  title: string;
  items: ChatItem[];
  createdAt: number;
  updatedAt: number;
  /** 本会话勾选的世界书条目键(世界书::条目名);undefined = 全部 */
  worldbookFilter?: string[];
  /** 本会话随用户消息附加的完整内容键(mvuRule / varTemplates) */
  attachments?: string[];
}

const MODE_STORAGE_KEY = 'bbs.chat.mode';

function readSavedMode(): ChatMode {
  try {
    const v = localStorage.getItem(MODE_STORAGE_KEY);
    if (v === 'free' || v === 'correct' || v === 'init') return v;
  } catch {
    /* ignore */
  }
  return 'free';
}

export function setChatMode(mode: ChatMode): void {
  chatState.mode = mode;
  try {
    localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    /* ignore */
  }
}

export const chatState = reactive({
  chatId: '',
  loaded: false,
  mode: readSavedMode() as ChatMode,
  sessions: [] as ChatSession[],
  active: { free: '', correct: '', init: '' } as Record<ChatMode, string>,
  sending: false,
  streamingId: '',
  error: '',
});

/* ============ 上一轮发送给 AI 的全文(仅内存,不落盘;按会话记录最近一次请求) ============ */

export interface LastSentBlock {
  title: string;
  content: string;
}
export interface LastSentMessage {
  role: 'user' | 'assistant';
  /** 展示用标签,如「第 2 轮用户」「第 2 轮模型 · 初始化结果摘要」 */
  label: string;
  /** 实际发给模型的消息正文(含【第 N 轮…】前缀) */
  content: string;
}
export interface LastSentRequest {
  at: number;
  mode: ChatMode;
  /** 系统提示词按模块拆分的原文(按发送顺序) */
  blocks: LastSentBlock[];
  /** 对话历史消息(按发送顺序) */
  history: LastSentMessage[];
}

const lastSentBySession = new Map<string, LastSentRequest>();
/** 变更信号:供界面 computed 依赖 */
export const lastSentState = reactive({ rev: 0 });

/** 取某会话(默认当前模式的活动会话)上一轮发送给 AI 的全文;没有则 null */
export function getLastSentRequest(sessionId?: string): LastSentRequest | null {
  const id = sessionId ?? activeSessionId(chatState.mode);
  return id ? lastSentBySession.get(id) ?? null : null;
}

function currentChatId(): string {
  return getContext()?.getCurrentChatId?.() ?? 'default';
}

function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* ignore */
  }
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function isChatItem(v: unknown): v is ChatItem {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (r.role === 'user' || r.role === 'assistant') && typeof r.content === 'string';
}

function normalizeItem(i: ChatItem): ChatItem {
  if (i.init) {
    const init = i.init as Partial<ChatItem['init']> & Record<string, unknown>;
    i.init = {
      rule: typeof init.rule === 'string' ? init.rule : '',
      vars: init.vars ?? null,
      fields: Array.isArray(init.fields) ? init.fields : [],
      overlaps: Array.isArray(init.overlaps) ? init.overlaps : [],
      worldbookEdits: Array.isArray(init.worldbookEdits) ? init.worldbookEdits : [],
      note: typeof init.note === 'string' ? init.note : '',
      progress: typeof init.progress === 'string' ? init.progress : '',
      next: typeof init.next === 'string' ? init.next : '',
    };
  }
  if (i.proposal && typeof i.proposal.explanation !== 'string') i.proposal.explanation = '';
  if (typeof i.reasoning === 'string') i.reasoning = normalizeReasoningText(i.reasoning);
  return i;
}

function titleFromItems(items: ChatItem[]): string {
  const firstUser = items.find(i => i.role === 'user' && i.content.trim());
  return firstUser ? firstUser.content.trim().slice(0, 20) : '新对话';
}

function normalizeStore(raw: unknown): { sessions: ChatSession[]; active: Record<ChatMode, string> } {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const active: Record<ChatMode, string> = { free: '', correct: '', init: '' };
  const sessions: ChatSession[] = [];
  const modes: ChatMode[] = ['free', 'correct', 'init'];

  if (Array.isArray(obj.sessions)) {
    // 第二版:多会话
    for (const rawSession of obj.sessions) {
      if (!rawSession || typeof rawSession !== 'object') continue;
      const s = rawSession as Record<string, unknown>;
      const mode = s.mode;
      if (mode !== 'free' && mode !== 'correct' && mode !== 'init') continue;
      const items = Array.isArray(s.items) ? (s.items as unknown[]).filter(isChatItem).map(normalizeItem) : [];
      sessions.push({
        id: typeof s.id === 'string' && s.id ? s.id : newId(),
        mode,
        title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : titleFromItems(items),
        items,
        createdAt: typeof s.createdAt === 'number' ? s.createdAt : Date.now(),
        updatedAt: typeof s.updatedAt === 'number' ? s.updatedAt : Date.now(),
        worldbookFilter: Array.isArray(s.worldbookFilter)
          ? s.worldbookFilter.filter((x): x is string => typeof x === 'string')
          : undefined,
        attachments: Array.isArray(s.attachments)
          ? s.attachments.filter((x): x is string => typeof x === 'string')
          : undefined,
      });
    }
    const rawActive = obj.active && typeof obj.active === 'object' ? (obj.active as Record<string, unknown>) : {};
    for (const mode of modes) {
      const id = typeof rawActive[mode] === 'string' ? (rawActive[mode] as string) : '';
      if (id && sessions.some(s => s.id === id && s.mode === mode)) active[mode] = id;
    }
  } else {
    // 第一版:{ free: [], correct: [], init: [] } → 每条非空线程转成一条会话
    for (const mode of modes) {
      const rawItems = obj[mode];
      const items = Array.isArray(rawItems) ? (rawItems as unknown[]).filter(isChatItem).map(normalizeItem) : [];
      if (!items.length) continue;
      const s: ChatSession = {
        id: newId(),
        mode,
        title: titleFromItems(items),
        items,
        createdAt: items[0]?.at ?? Date.now(),
        updatedAt: items[items.length - 1]?.at ?? Date.now(),
      };
      sessions.push(s);
      active[mode] = s.id;
    }
  }

  // 有会话但没记住当前项:默认选第一条
  for (const mode of modes) {
    if (!active[mode]) {
      const first = sessions.find(s => s.mode === mode);
      if (first) active[mode] = first.id;
    }
  }
  return { sessions, active };
}

function lsKey(chatId: string): string {
  return `${LS_PREFIX}${chatId}`;
}

export async function loadChatState(force = false): Promise<void> {
  const id = currentChatId();
  if (!force && chatState.loaded && chatState.chatId === id) return;
  chatState.chatId = id;
  chatState.loaded = false;
  let raw: unknown = null;
  const fromTt = await ttStoreGet(NS, KEY);
  if (fromTt && typeof fromTt === 'object') {
    raw = fromTt;
  } else {
    try {
      const s = localStorage.getItem(lsKey(id));
      raw = s ? JSON.parse(s) : null;
    } catch {
      raw = null;
    }
  }
  const norm = normalizeStore(raw);
  chatState.sessions = norm.sessions;
  chatState.active = norm.active;
  chatState.loaded = true;
}

export async function saveChatState(): Promise<void> {
  const id = chatState.chatId || currentChatId();
  const payload = JSON.parse(JSON.stringify({ version: 2, sessions: chatState.sessions, active: chatState.active }));
  const ok = await ttStoreSet(NS, KEY, payload);
  if (!ok) {
    try {
      localStorage.setItem(lsKey(id), JSON.stringify(payload));
    } catch {
      /* ignore */
    }
  }
}

let chatEventsBound = false;
export function initChatStore(): void {
  void loadChatState();
  if (chatEventsBound) return;
  chatEventsBound = true;
  const ctx = getContext();
  const et = ctx?.eventTypes;
  if (ctx?.eventSource && et?.CHAT_CHANGED) {
    ctx.eventSource.on(et.CHAT_CHANGED, () => {
      stopChat();
      void loadChatState(true);
    });
  }
}

/* ============ 多会话 ============ */

export function sessionsForMode(mode: ChatMode): ChatSession[] {
  return chatState.sessions.filter(s => s.mode === mode);
}

export function activeSession(mode: ChatMode): ChatSession | null {
  const id = chatState.active[mode];
  if (!id) return null;
  return chatState.sessions.find(s => s.id === id && s.mode === mode) ?? null;
}

export function activeSessionId(mode: ChatMode): string {
  return activeSession(mode)?.id ?? '';
}

export function currentSessionItems(mode: ChatMode): ChatItem[] {
  return activeSession(mode)?.items ?? [];
}

function ensureSession(mode: ChatMode): ChatSession {
  const cur = activeSession(mode);
  if (cur) return cur;
  const s = reactive<ChatSession>({
    id: newId(),
    mode,
    title: '新对话',
    items: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  chatState.sessions.push(s);
  chatState.active[mode] = s.id;
  return s;
}

export async function newSession(mode: ChatMode): Promise<void> {
  if (chatState.sending) return;
  const cur = activeSession(mode);
  if (cur && !cur.items.length) return; // 当前就是空会话,不重复新建
  const s = reactive<ChatSession>({
    id: newId(),
    mode,
    title: '新对话',
    items: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  chatState.sessions.push(s);
  chatState.active[mode] = s.id;
  await saveChatState();
}

export async function switchSession(mode: ChatMode, id: string): Promise<void> {
  if (chatState.sending) return;
  if (!id || !chatState.sessions.some(s => s.id === id && s.mode === mode)) return;
  chatState.active[mode] = id;
  await saveChatState();
}

/**
 * 撤回某条会话里所有已应用的修改(世界书写回 / MVU 规则 / 自定义变量 / 纠正命令 / 设置修改)。
 * 用于删除会话时勾选「同时撤回本对话中的所有修改」。
 */
/** 撤回单条消息里已应用的修改(世界书写回 / MVU 规则 / 变量模板 / 纠正命令 / 设置修改) */
async function undoItemChanges(item: ChatItem): Promise<{ undone: number; errors: string[] }> {
  let undone = 0;
  const errors: string[] = [];
  // 初始化:MVU 规则
  if (item.initApplied?.rule && item.initUndo && item.initUndo.rule !== undefined) {
    setCurrentCharMvuRule(item.initUndo.rule);
    item.initApplied = { ...item.initApplied, rule: false };
    delete item.initUndo.rule;
    undone += 1;
  }
  // 初始化:自定义变量模板
  if (item.initApplied?.vars && item.initUndo?.vars) {
    const undo = item.initUndo.vars;
    replaceVarsTemplate(undo.tier, undo.template as { json: Record<string, JsonValue>; meaning: string; rule: string });
    refreshInjection();
    item.initApplied = { ...item.initApplied, vars: false };
    delete item.initUndo.vars;
    undone += 1;
  }
  // 初始化:世界书分批写回
  if (item.initUndo) {
    const batches = [...(item.initUndo.worldbookBatches ?? [])];
    if (item.initUndo.worldbook) batches.unshift(item.initUndo.worldbook);
    let restored = 0;
    for (const batch of batches) {
      if (!batch.backupId) continue;
      const res = await restoreWorldbookBackup(batch.backupId, batch.entries);
      restored += res.restored;
      errors.push(...res.errors);
      if (res.restored > 0) markWorldbookLogUndoneByBackup(batch.backupId);
    }
    if (restored > 0) {
      undone += restored;
      delete item.worldbookApplied;
      item.initApplied = { ...(item.initApplied ?? {}), worldbook: false };
    }
    delete item.initUndo.worldbookBatches;
    delete item.initUndo.worldbook;
  }
  // 纠正变量覆盖
  if (item.proposal?.applied) {
    const res = await restoreMvuCommandForFloor(item.proposal.floor, item.proposal.oldCommand ?? '');
    if (res.ok) {
      item.proposal.applied = false;
      undone += 1;
    } else if (res.error) {
      errors.push(res.error);
    }
  }
  // 设置修改建议
  if (item.settingsProposal?.applied && item.settingsProposal.undo?.length) {
    const res = applySettingChanges(item.settingsProposal.undo.map(u => ({ key: u.key, value: u.value })));
    if (res.applied.length) {
      item.settingsProposal.applied = false;
      delete item.settingsProposal.undo;
      delete item.settingsProposal.appliedChanges;
      refreshInjection();
      undone += 1;
    } else if (res.errors.length) {
      errors.push(res.errors[0]);
    }
  }
  return { undone, errors };
}

/**
 * 撤回某条会话里所有已应用的修改(世界书写回 / MVU 规则 / 自定义变量 / 纠正命令 / 设置修改)。
 * 用于删除会话时勾选「同时撤回本对话中的所有修改」。
 */
export async function undoSessionChanges(
  mode: ChatMode,
  sessionId: string,
): Promise<{ undone: number; errors: string[] }> {
  const session = chatState.sessions.find(s => s.id === sessionId && s.mode === mode);
  if (!session) return { undone: 0, errors: [] };
  let undone = 0;
  const errors: string[] = [];
  for (const item of [...session.items]) {
    const r = await undoItemChanges(item);
    undone += r.undone;
    errors.push(...r.errors);
  }
  await saveChatState();
  return { undone, errors };
}

export async function deleteSession(mode: ChatMode, id: string): Promise<void> {
  if (chatState.sending) return;
  const idx = chatState.sessions.findIndex(s => s.id === id && s.mode === mode);
  if (idx < 0) return;
  chatState.sessions.splice(idx, 1);
  lastSentBySession.delete(id);
  if (chatState.active[mode] === id) {
    const rest = chatState.sessions.filter(s => s.mode === mode);
    chatState.active[mode] = rest.length ? rest[rest.length - 1].id : '';
  }
  await saveChatState();
}

function findItem(id: string): { session: ChatSession; item: ChatItem } | null {
  for (const s of chatState.sessions) {
    const item = s.items.find(i => i.id === id);
    if (item) return { session: s, item };
  }
  return null;
}

/* ============ 发送 / 流式 ============ */

let abortCtrl: AbortController | null = null;
export function stopChat(): void {
  try {
    abortCtrl?.abort();
  } catch {
    /* ignore */
  }
  abortCtrl = null;
}

async function buildSystemFor(mode: ChatMode, worldbookFilter?: string[]): Promise<{ system: string; blocks: SystemBlock[]; floor?: number }> {
  if (mode === 'free') {
    const res = await buildFreeChatSystem();
    return { system: res.system, blocks: res.blocks };
  }
  if (mode === 'correct') {
    const res = await buildCorrectionSystem();
    if (!res.ok) throw new Error(res.error);
    const chat = getContext()?.chat ?? [];
    const floor = res.floor;
    const leaf = (chat[floor]?.extra as { bbs_leaf?: unknown } | undefined)?.bbs_leaf;
    if (!leaf) throw new Error('最新楼还没有摘要,请先摘要后再纠正变量');
    return { system: res.system, blocks: res.blocks, floor };
  }
  const res = await buildInitSystem(worldbookFilter);
  if (!res.ok) throw new Error(res.error);
  return { system: res.system, blocks: res.blocks };
}

async function callModel(
  messages: ChatMsg[],
  onDelta: (delta: string, full: string) => void,
  onReasoning: (delta: string, full: string) => void,
  signal: AbortSignal,
): Promise<string> {
  const channel = getChannelForTask('chat');
  if (channel) {
    let got = false;
    const wrap = (d: string, full: string) => {
      if (d) got = true;
      onDelta(d, full);
    };
    try {
      return await requestCompletion({ ...channel, stream: true }, messages, { signal, onDelta: wrap, onReasoning });
    } catch (e) {
      if (signal.aborted || got) throw e;
      // 模型/中转不支持流式时,回退非流式再试一次
      return await requestCompletion({ ...channel, stream: false }, messages, { signal, onDelta: wrap, onReasoning });
    }
  }
  if (mainApiAvailable()) {
    const content = await requestViaMainApi(messages, { signal });
    onDelta(content, content);
    return content;
  }
  throw new Error('未配置对话渠道,且主 API 不可用。请到设置 → 副 API → 对话使用,或先配置主 API。');
}

/** 有些中转/模型把换行转义成字面量 \n 返回:还原成真正的换行 */
function normalizeReasoningText(text: string): string {
  return String(text ?? '')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t');
}

function currentLeafCommand(floor: number): string {
  const msg = getContext()?.chat?.[floor] as { extra?: { bbs_leaf?: { delta?: { mvuUpdate?: unknown } } } } | undefined;
  const text = msg?.extra?.bbs_leaf?.delta?.mvuUpdate;
  return typeof text === 'string' ? text.trim() : '';
}

/**
 * 把正文里的 <think> 等标签拆到 reasoning。
 * 流式过程中也调用:未闭合的思考标签之后的内容先算 reasoning,不把标签原文显示到正文。
 */
function splitStreamingThinking(text: string): { content: string; reasoning: string } {
  const openRe = /<(think|thinking|reasoning|reflection|analysis)\b[^>]*>/i;
  let rest = String(text ?? '');
  let content = '';
  const parts: string[] = [];
  for (;;) {
    const m = openRe.exec(rest);
    if (!m) {
      content += rest;
      break;
    }
    content += rest.slice(0, m.index);
    const tag = m[1];
    const afterOpen = rest.slice(m.index + m[0].length);
    const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
    const cm = closeRe.exec(afterOpen);
    if (cm) {
      const inner = afterOpen.slice(0, cm.index).trim();
      if (inner) parts.push(inner);
      rest = afterOpen.slice(cm.index + cm[0].length);
    } else {
      const inner = afterOpen.trim();
      if (inner) parts.push(inner);
      rest = '';
      break;
    }
  }
  return { content: content.trim(), reasoning: parts.join('\n\n').trim() };
}

/** 有些模型把思维链写在正文的 <think> 等标签里:拆出来放到 reasoning,正文只留回答 */
function splitInlineThinking(text: string): { content: string; reasoning: string } {
  return splitStreamingThinking(text);
}

function actionLabel(action: WorldbookEdit['action']): string {
  return action === 'delete' ? '删除' : action === 'disable' ? '禁用' : '改写';
}

function clipText(text: string, max: number): string {
  const t = String(text ?? '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function roundLabelOf(round?: number, totalRounds?: number): { header: string; isLatest: boolean } {
  if (!round || !totalRounds) return { header: '【模型 · 初始化结果摘要】', isLatest: true };
  return { header: `【第 ${round} 轮模型 · 初始化结果摘要】`, isLatest: round === totalRounds };
}

/** 用户已执行的操作反馈:明确告诉模型它的建议/输出已经被执行 */
function executionFeedbackOf(item: ChatItem): string[] {
  const out: string[] = [];
  if (item.initApplied?.rule) out.push('用户已执行：把你的变量规则写入 MVU 变量规则');
  if (item.initApplied?.vars) out.push('用户已执行：把你的自定义变量模板覆盖到当前变量模板');
  const appliedEdits = (item.init?.worldbookEdits ?? []).filter(e => item.worldbookApplied?.[worldbookEntryKey(e.world, e.entry)]);
  if (appliedEdits.length) {
    const names = appliedEdits.slice(0, 10).map(e => `${e.world} › ${e.entry}(${actionLabel(e.action)})`).join('、');
    out.push(`用户已执行：把你的世界书改写写回世界书 ${appliedEdits.length} 条(${names}${appliedEdits.length > 10 ? '…' : ''})`);
  }
  const p = item.worldbookPick;
  if (p?.applied) {
    if (p.keep === 'all') out.push('用户已执行：按你的建议恢复了本会话的全部世界书条目');
    else {
      const names = p.keep.slice(0, 8).map(k => p.labels?.[k] ?? k).join('、');
      out.push(`用户已执行：按你的建议把本会话世界书范围调整为保留 ${p.keep.length} 条(${names}${p.keep.length > 8 ? '…' : ''})`);
    }
  }
  if (item.settingsProposal?.applied) {
    const changes = item.settingsProposal.appliedChanges ?? item.settingsProposal.changes;
    const text = changes
      .map(c => {
        const label = 'label' in c && typeof c.label === 'string' ? c.label : c.key;
        const oldV = 'oldValue' in c ? String(c.oldValue) : '';
        const newV = 'newValue' in c ? String(c.newValue) : String(c.value);
        return `${label}: ${oldV}→${newV}`;
      })
      .join('；');
    out.push(`用户已执行：应用了你建议的设置修改(${text})`);
  }
  if (item.proposal?.applied) out.push('用户已执行：确认覆盖并写回了该楼变量命令');
  return out;
}

/**
 * 初始化结果摘要:
 * - 默认不发整份 JSON,但给足「能接着改」的内容:变量规则全文、自定义变量、字段含义、世界书改写(已写回/未写回 + 新内容);
 * - 更早的轮次只给精简摘要,避免多轮累积吃 token;
 * - 用户勾选「带入下一轮」的块额外附完整内容;
 * - 摘要头部只标「第 N 轮」绝对轮次;用户执行过的操作会以【用户已执行：…】明确告诉模型。
 */
function initHistorySummary(item: ChatItem, round?: number, totalRounds?: number): string {
  const init = item.init!;
  const applied = item.worldbookApplied ?? {};
  const { header, isLatest } = roundLabelOf(round, totalRounds);
  const carriedKeys = new Set(item.carryKeys ?? []);
  const lines: string[] = [header];
  const feedback = executionFeedbackOf(item);
  if (feedback.length) lines.push(...feedback.map(x => `【${x}】`));
  // 分批输出时,本轮只做了一小批:没做的项直接省略,不写「未生成」,避免模型误以为漏了而重复生成
  const isBatch = !!(init.progress || init.next);
  if (init.progress?.trim()) lines.push(`进度: ${init.progress.trim()}`);
  if (init.next?.trim()) lines.push(`下一步: ${init.next.trim()}`);

  if (init.rule.trim()) {
    if (carriedKeys.has('rule')) lines.push('变量规则: 已生成(完整内容已附在【用户附加的完整资料】中)');
    else if (item.initApplied?.rule) {
      lines.push(`变量规则: 已写入 MVU 变量规则(共 ${init.rule.length} 字;完整内容可在「上下文」里勾选附加)`);
    } else lines.push(`变量规则(未写入设置):`, clipText(init.rule, isLatest ? 3000 : 400));
  } else if (!isBatch) {
    lines.push('变量规则: 未生成');
  }

  if (init.vars) {
    const v = init.vars;
    if (carriedKeys.has('vars')) lines.push('自定义变量: 已生成(完整内容已附在【用户附加的完整资料】中)');
    else if (item.initApplied?.vars) {
      lines.push('自定义变量: 已覆盖当前变量模板(完整内容可在「上下文」里勾选附加)');
    } else if (isLatest) {
      lines.push(
        '自定义变量(未写入设置):',
        `结构: ${clipText(JSON.stringify(v.json), 1200)}`,
        `含义: ${clipText(v.meaning, 800)}`,
        `规则: ${clipText(v.rule, 800)}`,
      );
    } else {
      lines.push(`自定义变量: 已生成(结构 ${Object.keys(v.json ?? {}).length} 项)`);
    }
  } else if (!isBatch) {
    lines.push('自定义变量: 未生成');
  }

  if (init.fields.length) {
    if (isLatest) {
      lines.push(`字段表(${init.fields.length} 项):`);
      for (const f of init.fields) {
        lines.push(`- ${f.path}: ${clipText(f.meaning, 200)}${f.storyRelated ? ' [剧情相关]' : ''}${f.note ? ` (${clipText(f.note, 120)})` : ''}`);
      }
    } else {
      const paths = init.fields.map(f => f.path).filter(Boolean);
      lines.push(`字段表: ${init.fields.length} 项(${paths.slice(0, 30).join('、')}${paths.length > 30 ? '…' : ''})`);
    }
  } else if (!isBatch) {
    lines.push('字段表: 0 项');
  }

  if (init.overlaps.length) lines.push(`重复内容: ${init.overlaps.length} 项(${init.overlaps.slice(0, 10).map(x => clipText(x, 80)).join('；')})`);

  if (init.worldbookEdits.length) {
    const appliedEdits = init.worldbookEdits.filter(e => applied[worldbookEntryKey(e.world, e.entry)]);
    const pendingEdits = init.worldbookEdits.filter(e => !applied[worldbookEntryKey(e.world, e.entry)]);
    lines.push(`世界书改写(共 ${init.worldbookEdits.length} 条; 已写回 ${appliedEdits.length} 条, 未写回 ${pendingEdits.length} 条):`);
    init.worldbookEdits.forEach((e, idx) => {
      const done = applied[worldbookEntryKey(e.world, e.entry)];
      const key = `wb:${idx}`;
      const tag = done ? '已写回' : '未写回';
      if (carriedKeys.has(key)) {
        lines.push(`- ${e.world} › ${e.entry}(${actionLabel(e.action)}, ${tag}) [完整内容已附在【用户附加的完整资料】中]`);
      } else if (isLatest) {
        // 最新一轮:给 diff(删了什么/加了什么);已写回的不重复贴新内容全文(世界书里已有),未写回的才附全文
        lines.push(`- ${e.world} › ${e.entry}(${actionLabel(e.action)}, ${tag})`);
        if (e.diffRemoved?.length) lines.push(`  删除/被替换掉的内容: ${e.diffRemoved.join(' | ')}`);
        if (e.diffAdded?.length) lines.push(`  新增/改写后的行: ${e.diffAdded.join(' | ')}`);
        if (e.action === 'rewrite' && e.content.trim()) {
          if (done) lines.push('  已写回:新内容全文不重复贴,当前世界书里就是这份最新内容');
          else lines.push(`  改写后的新内容全文(尚未写回,世界书里还是旧的):\n${e.content}`);
        } else if (e.action === 'delete') {
          lines.push('  (整条删除)');
        } else if (e.action === 'disable') {
          lines.push('  (整条禁用, 原文保留)');
        }
        if (e.reason) lines.push(`  说明: ${e.reason}`);
      } else {
        lines.push(`- ${e.world} › ${e.entry}(${actionLabel(e.action)}, ${done ? '已写回' : '未写回'})`);
      }
    });
  }

  if (init.note.trim()) lines.push(`说明: ${clipText(init.note, 300)}`);

  if (item.carryKeys?.length) {
    lines.push(`(本轮有 ${item.carryKeys.length} 项完整内容已附在【用户附加的完整资料】中)`);
  }
  return lines.join('\n');
}

/** 初始化结果中用户勾选「带入下一轮」的单块完整内容 */
function carryContentOf(item: ChatItem, key: string): string {
  const init = item.init;
  if (!init) return '';
  if (key === 'rule') return init.rule.trim() ? `变量规则:\n${init.rule}` : '';
  if (key === 'vars') {
    if (!init.vars) return '';
    const v = init.vars;
    return `自定义变量:\n结构: ${JSON.stringify(v.json)}\n含义: ${v.meaning}\n规则: ${v.rule}`;
  }
  if (key.startsWith('field:')) {
    const idx = Number(key.slice(6));
    const f = init.fields[idx];
    if (!f) return '';
    return `字段: ${JSON.stringify({ 路径: f.path, 含义: f.meaning, 剧情相关: f.storyRelated, 备注: f.note })}`;
  }
  if (key.startsWith('wb:')) {
    const idx = Number(key.slice(3));
    const e = init.worldbookEdits[idx];
    if (!e) return '';
    return `世界书改写: ${JSON.stringify({
      世界书: e.world,
      条目: e.entry,
      操作: actionLabel(e.action),
      新内容: e.content,
      说明: e.reason,
    })}`;
  }
  return '';
}

/**
 * 把一条会话消息还原成发给模型的历史文本。
 * - 初始化:按轮次标号;上一轮给内容级摘要,更早轮次给精简摘要;点「带入下一轮」的块附完整内容;
 * - 纠正:说明 + 命令很小,照常发送;
 * - 普通消息:气泡正文。
 */
export function historyContentFor(
  item: ChatItem,
  opts?: { round?: number; totalRounds?: number },
): string {
  if (item.init) return initHistorySummary(item, opts?.round, opts?.totalRounds);
  const fb = executionFeedbackOf(item);
  if (item.proposal) {
    const base = JSON.stringify({ 说明: item.proposal.explanation, 变量命令: item.proposal.command });
    return fb.length ? `${base}\n${fb.map(x => `（${x}）`).join('\n')}` : base;
  }
  const base = item.content.trim();
  return fb.length ? `${base}${base ? '\n\n' : ''}${fb.map(x => `（${x}）`).join('\n')}` : base;
}

async function generate(mode: ChatMode, sessionId?: string): Promise<void> {
  const session = sessionId ? chatState.sessions.find(s => s.id === sessionId && s.mode === mode) : activeSession(mode);
  if (!session) return;
  const items = session.items;
  const lastUserIdx = (() => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'user') return i;
    return -1;
  })();
  if (lastUserIdx < 0) return;

  chatState.sending = true;
  chatState.error = '';
  const startChatId = chatState.chatId;
  const startSessionId = session.id;
  const ctrl = new AbortController();
  abortCtrl = ctrl;

  const placeholder = reactive<ChatItem>({ id: newId(), role: 'assistant', content: '', at: Date.now() });
  items.push(placeholder);
  chatState.streamingId = placeholder.id;

  try {
    const { system, blocks: sysBlocks, floor } = await buildSystemFor(mode, session.worldbookFilter);
    const oldCommand = mode === 'correct' && typeof floor === 'number' ? currentLeafCommand(floor) : '';
    const history = items.slice(0, lastUserIdx + 1);
    const totalRounds = history.filter(m => m.role === 'user').length;
    const attachText = await buildSessionAttachmentText(session);
    const systemWithAttach = attachText ? `${system}\n\n${attachText}` : system;
    const blocks: LastSentBlock[] = sysBlocks.map(b => ({ title: b.title, content: b.content }));
    if (attachText) blocks.push({ title: '用户附加的完整资料', content: attachText });
    const messages: ChatMsg[] = [{ role: 'system', content: systemWithAttach }];
    const sentHistory: LastSentMessage[] = [];
    let round = 0;
    for (let hi = 0; hi < history.length; hi++) {
      const m = history[hi];
      if (m.role === 'user') round += 1;
      if (m.role === 'user' || m.role === 'assistant') {
        const text = historyContentFor(m, { round, totalRounds });
        if (text) {
          let content = text;
          let label = `第 ${round} 轮用户`;
          if (m.role === 'user') {
            content = `【第 ${round} 轮用户】\n${text}`;
          } else if (!m.init) {
            content = `【第 ${round} 轮模型】\n${text}`;
            label = `第 ${round} 轮模型`;
          } else {
            label = `第 ${round} 轮模型 · 初始化结果摘要`;
          }
          messages.push({ role: m.role, content });
          sentHistory.push({ role: m.role, label, content });
        }
      }
    }
    // 记录本轮实际发送给 AI 的全文(供对话页「查看上一轮发送」):即使模型报错也能看到发了什么
    lastSentBySession.set(session.id, { at: Date.now(), mode, blocks, history: sentHistory });
    lastSentState.rev += 1;

    const result = await callModel(
      messages,
      (_d, full) => {
        if (chatState.chatId !== startChatId || !chatState.sessions.some(s => s.id === startSessionId)) return;
        const split = splitStreamingThinking(full);
        const shown = stripSettingsPatchForStreaming(stripWorldbookPickForStreaming(split.content));
        if (placeholder.content !== shown) placeholder.content = shown;
        if (split.reasoning) {
          const r = normalizeReasoningText(split.reasoning);
          if (placeholder.reasoning !== r) placeholder.reasoning = r;
        }
      },
      (_d, full) => {
        if (chatState.chatId !== startChatId || !chatState.sessions.some(s => s.id === startSessionId)) return;
        const text = normalizeReasoningText(full);
        if (placeholder.reasoning !== text) placeholder.reasoning = text;
      },
      ctrl.signal,
    );

    if (ctrl.signal.aborted) {
      placeholder.stopped = true;
      if (!placeholder.content.trim()) placeholder.content = '(已停止)';
    } else {
      const pick = extractWorldbookPick(result);
      const patch = extractSettingsPatch(pick.clean);
      const split = splitInlineThinking(patch.clean);
      if (split.reasoning && !placeholder.reasoning) placeholder.reasoning = normalizeReasoningText(split.reasoning);
      const clean = split.content;
      const hasPatch = patch.changes.length > 0;
      if (hasPatch) placeholder.settingsProposal = { changes: patch.changes };
      // AI 建议的本会话世界书范围(仅初始化模式有意义):存成待确认项,由用户弹窗勾选确认
      if (mode === 'init' && pick.keep !== null && apiSettings.chatAutoPickWorldbook) {
        try {
          if (pick.keep === 'all') {
            placeholder.worldbookPick = { keep: 'all', reason: pick.reason };
          } else {
            const dump = await readFullWorldbooks();
            // AI 给的是「世界书::条目名」;转成稳定键(uid),并兼容带/不带【柏宝书】前缀的名字
            const alias = new Map<string, { key: string; label: string }>();
            for (const e of dump.entries) {
              const key = worldbookEntryKey(e.world, e.name, e.uid);
              const base = stripBaibaiTitlePrefix(e.name);
              const info = { key, label: `${e.world} › ${e.name}` };
              for (const k of [key, `${e.world}::${e.name}`, `${e.world}::${base}`, `${e.world}::【柏宝书】${base}`]) {
                if (k && !alias.has(k)) alias.set(k, info);
              }
            }
            const keys: string[] = [];
            const labels: Record<string, string> = {};
            for (const k of pick.keep) {
              const hit = alias.get(k);
              if (!hit) continue;
              if (!keys.includes(hit.key)) keys.push(hit.key);
              labels[hit.key] = hit.label;
            }
            if (keys.length) placeholder.worldbookPick = { keep: keys, labels, reason: pick.reason };
          }
        } catch {
          /* 校验失败不影响回复 */
        }
      }
      if (mode === 'free') {
        placeholder.content = clean;
        if (!placeholder.content && !hasPatch) throw new Error('模型返回空内容');
      } else if (mode === 'correct') {
        const parsed = parseCorrectionResponse(clean);
        if (!parsed.command && !parsed.explanation) {
          if (!hasPatch) throw new Error('模型没有返回变量命令或说明');
          placeholder.content = clean || '已生成设置修改建议。';
        } else {
          placeholder.content = parsed.command;
          placeholder.proposal = {
            command: parsed.command,
            explanation: parsed.explanation,
            floor: floor ?? -1,
            oldCommand,
          };
        }
      } else {
        const parsed = parseInitOutput(clean);
        if (parsed) {
          placeholder.init = parsed;
          placeholder.content = parsed.note || '已分析完成。';
        } else {
          placeholder.content = clean;
          if (!placeholder.content && !hasPatch) throw new Error('模型返回空内容');
          if (!placeholder.content) placeholder.content = '已生成设置修改建议。';
        }
      }
    }
  } catch (e) {
    if (ctrl.signal.aborted) {
      placeholder.stopped = true;
      if (!placeholder.content.trim()) placeholder.content = '(已停止)';
    } else {
      placeholder.error = true;
      placeholder.content = e instanceof Error ? e.message : String(e);
    }
  } finally {
    if (abortCtrl === ctrl) abortCtrl = null;
    chatState.sending = false;
    chatState.streamingId = '';
    if (session) session.updatedAt = Date.now();
    // 生成期间切了聊天:不要把旧聊天的会话写到新聊天里
    if (chatState.chatId === startChatId) await saveChatState();
  }
}

/** 估算一次完整请求的 token(系统提示词与上下文 + 对话历史);按字节/3.35 估算,非精确 tokenizer */
export async function estimateRequestTokens(
  mode: ChatMode,
): Promise<{ total: number; system: number; history: number; error?: string }> {
  const session = activeSession(mode);
  const items = session?.items ?? [];
  const totalRounds = items.filter(i => i.role === 'user').length;
  let estRound = 0;
  const historyText = items
    .map(i => {
      if (i.role === 'user') estRound += 1;
      const t = historyContentFor(i, { round: estRound, totalRounds });
      let text = t;
      if (i.role === 'user' && t) text = `【第 ${estRound} 轮用户】\n${t}`;
      else if (i.role === 'assistant' && !i.init && t) text = `【第 ${estRound} 轮模型】\n${t}`;
      return { role: i.role, text };
    })
    .filter(i => i.text)
    .map(i => `${i.role === 'user' ? '用户' : '模型'}: ${i.text}`)
    .join('\n');
  let systemText = '';
  let error: string | undefined;
  try {
    const built = await buildSystemFor(mode, session?.worldbookFilter);
    systemText = built.system;
  } catch (e) {
    // 上下文构建失败(例如纠正变量时最新楼还没有摘要):记下原因,界面显示「—」而不是误导性的 0
    error = e instanceof Error ? e.message : String(e);
  }
  try {
    const attachText = await buildSessionAttachmentText(session);
    if (attachText) systemText = systemText ? `${systemText}\n\n${attachText}` : attachText;
  } catch {
    /* ignore */
  }
  const est = (t: string) => Math.ceil(new TextEncoder().encode(t).length / 3.35);
  const system = est(systemText);
  const history = est(historyText);
  return { total: system + history, system, history, error };
}

export async function sendMessage(text: string): Promise<void> {
  const content = String(text ?? '').trim();
  if (!content || chatState.sending) return;
  if (!chatState.loaded) await loadChatState();
  const session = ensureSession(chatState.mode);
  session.items.push({ id: newId(), role: 'user', content, at: Date.now() });
  session.updatedAt = Date.now();
  if (!session.title.trim() || session.title === '新对话') session.title = content.slice(0, 20);
  await saveChatState();
  await generate(chatState.mode, session.id);
}

/* ============ 编辑 / 删除 / 重新生成 ============ */

export async function deleteMessage(mode: ChatMode, id: string): Promise<void> {
  if (chatState.sending) return;
  const session = activeSession(mode);
  if (!session) return;
  const idx = session.items.findIndex(i => i.id === id);
  if (idx < 0) return;
  // 删除这条消息以及它后面的全部消息(对话从这一点往后截断),并自动撤回这些消息里已应用的修改
  const removedItems = session.items.slice(idx);
  let undone = 0;
  const errors: string[] = [];
  for (const removed of removedItems) {
    const r = await undoItemChanges(removed);
    undone += r.undone;
    errors.push(...r.errors);
  }
  if (undone > 0) toast(`已自动撤回 ${undone} 处修改`, errors.length ? 'warning' : 'success');
  session.items.splice(idx);
  session.updatedAt = Date.now();
  await saveChatState();
}

export async function editMessage(mode: ChatMode, id: string, text: string): Promise<void> {
  if (chatState.sending) return;
  const session = activeSession(mode);
  const item = session?.items.find(i => i.id === id);
  if (!session || !item) return;
  const t = String(text ?? '').trim();
  if (item.proposal) {
    item.proposal.command = t;
    item.content = t;
  } else {
    item.content = t;
  }
  session.updatedAt = Date.now();
  await saveChatState();
}

/** 重新生成某条 AI 回复(默认最后一条):删掉它和之后的,再重新请求 */
export async function regenerate(mode: ChatMode, assistantId?: string): Promise<void> {
  if (chatState.sending) return;
  const session = activeSession(mode);
  if (!session) return;
  const items = session.items;
  let idx = -1;
  if (assistantId) idx = items.findIndex(i => i.id === assistantId);
  else {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].role === 'assistant') {
        idx = i;
        break;
      }
    }
  }
  if (idx < 0) return;
  // 重新生成前,先自动撤回被删掉的回复里已应用的修改
  let undone = 0;
  for (const removed of items.slice(idx)) {
    const r = await undoItemChanges(removed);
    undone += r.undone;
  }
  if (undone > 0) toast(`已自动撤回 ${undone} 处修改`, 'success');
  items.splice(idx);
  await saveChatState();
  await generate(mode, session.id);
}

/** 编辑用户消息并重新生成(删掉该消息之后的全部回复) */
export async function editAndRegenerate(mode: ChatMode, userId: string, text: string): Promise<void> {
  if (chatState.sending) return;
  const session = activeSession(mode);
  if (!session) return;
  const idx = session.items.findIndex(i => i.id === userId);
  if (idx < 0) return;
  session.items[idx].content = String(text ?? '').trim();
  // 被丢弃的后续回复里已应用的修改也自动撤回
  let undone = 0;
  for (const removed of session.items.slice(idx + 1)) {
    const r = await undoItemChanges(removed);
    undone += r.undone;
  }
  if (undone > 0) toast(`已自动撤回 ${undone} 处修改`, 'success');
  session.items.splice(idx + 1);
  session.updatedAt = Date.now();
  await saveChatState();
  await generate(mode, session.id);
}

/** 设置某条消息要「带入下一轮」的内容块;空数组则取消 */
export async function setItemCarry(mode: ChatMode, id: string, keys: string[]): Promise<boolean> {
  const found = findItem(id);
  if (!found) return false;
  if (keys.length) found.item.carryKeys = [...new Set(keys)];
  else delete found.item.carryKeys;
  await saveChatState();
  return true;
}

/** 应用 AI 建议的世界书范围(用户弹窗确认后调用):keys 为 null 表示恢复全部 */
export async function applyWorldbookPick(mode: ChatMode, id: string, keys: string[] | null): Promise<boolean> {
  const found = findItem(id);
  if (!found) return false;
  await setSessionWorldbookFilter(mode, keys);
  found.item.worldbookPick = { ...(found.item.worldbookPick ?? { keep: keys ?? 'all', reason: '' }), applied: true, dismissed: false };
  await saveChatState();
  return true;
}

/** 用户忽略 AI 的世界书范围建议 */
export async function dismissWorldbookPick(mode: ChatMode, id: string): Promise<void> {
  const found = findItem(id);
  if (!found?.item.worldbookPick) return;
  found.item.worldbookPick.dismissed = true;
  await saveChatState();
}

/** 设置当前会话的世界书条目勾选;传 null = 全部(不筛选) */
export async function setSessionWorldbookFilter(mode: ChatMode, keys: string[] | null): Promise<void> {
  const session = ensureSession(mode);
  if (keys === null) delete session.worldbookFilter;
  else session.worldbookFilter = [...new Set(keys)];
  session.updatedAt = Date.now();
  await saveChatState();
}

/** 设置当前会话随消息附加的完整内容键 */
export function sessionAttachmentsOf(session: ChatSession | null | undefined): string[] {
  if (!session) return [];
  if (Array.isArray(session.attachments)) {
    return session.attachments.filter(k => k === 'mvuRule' || k === 'varTemplates');
  }
  // 初始化模式默认附加当前规则与模板(单轮请求没有工具调用,默认带上 AI 才能读到全文)
  return session.mode === 'init' ? ['mvuRule', 'varTemplates'] : [];
}

export async function setSessionAttachments(mode: ChatMode, keys: string[]): Promise<void> {
  const session = ensureSession(mode);
  const clean = [...new Set(keys.filter(k => k === 'mvuRule' || k === 'varTemplates'))];
  session.attachments = clean;
  session.updatedAt = Date.now();
  await saveChatState();
}

function formatTplForAttach(label: string, tpl: { json: Record<string, unknown>; meaning: string; rule: string }): string {
  const hasAny = Object.keys(tpl.json ?? {}).length || tpl.meaning.trim() || tpl.rule.trim();
  if (!hasAny) return '';
  const parts = [label + ':'];
  if (Object.keys(tpl.json ?? {}).length) parts.push(`  结构: ${JSON.stringify(tpl.json)}`);
  if (tpl.meaning.trim()) parts.push(`  含义: ${tpl.meaning}`);
  if (tpl.rule.trim()) parts.push(`  规则: ${tpl.rule}`);
  return parts.join('\n');
}

/** 生成「附加完整内容」文本(供随用户消息发送) */
export async function buildAttachmentText(keys: string[] | undefined): Promise<string> {
  if (!keys?.length) return '';
  const blocks: string[] = [];
  if (keys.includes('mvuRule')) {
    const manual = currentCharMvuRule().trim();
    const auto = manual ? '' : (await collectMvuRulesText().catch(() => '')).trim();
    const raw = (manual || auto).trim();
    // 与摘要/纠正同款:规则先展 {{宏}} 再执行提示词模板的 EJS,发给模型的是成品而非 <% %> 代码
    const text = raw ? await renderWorldInfoText(expandMvuMacros(raw)) : '';
    blocks.push(`【附加内容：MVU 变量规则（完整）】\n${text || '(当前没有可用的 MVU 变量规则)'}`);
  }
  if (keys.includes('varTemplates')) {
    const g = formatTplForAttach('全局模板', memory.varTemplates.global);
    const c = formatTplForAttach('角色模板', memory.varTemplates.char);
    const ch = formatTplForAttach('聊天模板', memory.varTemplates.chat);
    const all = [g, c, ch].filter(Boolean).join('\n\n');
    blocks.push(`【附加内容：自定义变量模板（完整）】\n${all || '(当前没有配置自定义变量模板)'}`);
  }
  return blocks.join('\n\n');
}

function carryKeyLabel(item: ChatItem, key: string): string {
  const init = item.init;
  if (key === 'rule') return '变量规则';
  if (key === 'vars') return '自定义变量';
  if (key.startsWith('field:')) {
    const f = init?.fields[Number(key.slice(6))];
    return `字段 ${f?.path ?? ''}`.trim();
  }
  if (key.startsWith('wb:')) {
    const e = init?.worldbookEdits[Number(key.slice(3))];
    return e ? `世界书改写 ${e.world} › ${e.entry}` : '世界书改写';
  }
  return key;
}

/** 拼出本次请求要附带的完整资料块(当前规则/模板 + 各轮勾选的完整块) */
export async function buildSessionAttachmentText(session: ChatSession | null | undefined): Promise<string> {
  if (!session) return '';
  const blocks: string[] = [];
  const cur = await buildAttachmentText(sessionAttachmentsOf(session));
  if (cur) blocks.push(cur);
  let round = 0;
  for (const item of session.items) {
    if (item.role === 'user') round += 1;
    if (item.role === 'assistant' && item.init && item.carryKeys?.length) {
      for (const key of item.carryKeys) {
        const text = carryContentOf(item, key);
        if (text) blocks.push(`【第 ${round} 轮模型 · ${carryKeyLabel(item, key)}】\n${text}`);
      }
    }
  }
  return blocks.length ? `【用户附加的完整资料】\n${blocks.join('\n\n')}` : '';
}

export async function clearThread(mode: ChatMode): Promise<void> {
  if (chatState.sending) return;
  const session = activeSession(mode);
  if (!session) return;
  session.items.splice(0);
  session.title = '新对话';
  session.updatedAt = Date.now();
  await saveChatState();
}

/* ============ 确认写回 ============ */

export async function applyCorrection(mode: ChatMode, id: string): Promise<boolean> {
  const found = findItem(id);
  const p = found?.item.proposal;
  if (!found || !p || p.applied) return false;
  const res = await applyMvuUpdateForFloor(p.floor, p.command);
  if (!res.ok) {
    toast(res.error ?? '修正失败', 'error');
    return false;
  }
  p.applied = true;
  await saveChatState();
  toast(`已覆盖第 ${p.floor + 1} 楼的变量命令并重新写回`, 'success');
  return true;
}

export function applyInitRule(mode: ChatMode, id: string): boolean {
  const found = findItem(id);
  const init = found?.item.init;
  if (!found || !init || !init.rule.trim()) return false;
  const prev = currentCharMvuRule();
  setCurrentCharMvuRule(init.rule);
  found.item.initUndo = { ...(found.item.initUndo ?? {}), rule: prev };
  found.item.initApplied = { ...(found.item.initApplied ?? {}), rule: true };
  void saveChatState();
  toast('已覆盖当前角色的 MVU 变量规则', 'success');
  return true;
}

export function undoInitRule(mode: ChatMode, id: string): boolean {
  const found = findItem(id);
  const prev = found?.item.initUndo?.rule;
  if (!found || prev === undefined) return false;
  setCurrentCharMvuRule(prev);
  found.item.initApplied = { ...(found.item.initApplied ?? {}), rule: false };
  delete found.item.initUndo?.rule;
  void saveChatState();
  toast('已撤回 MVU 变量规则', 'success');
  return true;
}

function wbEntryKey(world: string, entry: string): string {
  return `${world}::${entry}`;
}

export async function applyInitWorldbook(
  mode: ChatMode,
  id: string,
  selected?: WorldbookEdit[],
): Promise<boolean> {
  const found = findItem(id);
  const allEdits = found?.item.init?.worldbookEdits ?? [];
  const appliedMap = found?.item.worldbookApplied ?? {};
  const chosen = (selected?.length ? selected : allEdits).filter(e => !appliedMap[wbEntryKey(e.world, e.entry)]);
  if (!found || !chosen.length) return false;
  const res = await applyWorldbookEdits(chosen);
  if (!res.ok && res.applied === 0) {
    toast(res.errors[0] ?? '写回世界书失败', 'error');
    return false;
  }
  const okKeys = new Set(res.appliedKeys ?? []);
  const appliedEdits = chosen.filter(e => okKeys.has(`${e.world}::${e.entry}`));
  if (appliedEdits.length) {
    const nextApplied: Record<string, boolean> = { ...(found.item.worldbookApplied ?? {}) };
    for (const e of appliedEdits) nextApplied[wbEntryKey(e.world, e.entry)] = true;
    found.item.worldbookApplied = nextApplied;
    if (res.backupId) {
      addWorldbookLog(
        appliedEdits.map(e => ({ world: e.world, entry: e.entry, action: e.action, backupId: res.backupId! })),
      );
    }
    const batch = {
      backupId: res.backupId ?? '',
      entries: appliedEdits.map(e => ({ world: e.world, entry: e.entry })),
    };
    const batches = [...(found.item.initUndo?.worldbookBatches ?? [])];
    if (found.item.initUndo?.worldbook) batches.unshift(found.item.initUndo.worldbook);
    batches.push(batch);
    found.item.initUndo = { ...(found.item.initUndo ?? {}), worldbookBatches: batches };
    delete found.item.initUndo.worldbook;
    found.item.initApplied = { ...(found.item.initApplied ?? {}), worldbook: true };
  }
  void saveChatState();
  if (res.errors.length) toast(`已写回 ${res.applied} 条,部分失败:${res.errors[0]}`, 'warning');
  else toast(`已写回世界书 ${res.applied} 条(原内容已备份)`, 'success');
  return appliedEdits.length > 0;
}

export async function undoInitWorldbook(mode: ChatMode, id: string): Promise<boolean> {
  const found = findItem(id);
  const undo = found?.item.initUndo;
  const batches = [...(undo?.worldbookBatches ?? [])];
  if (undo?.worldbook) batches.unshift(undo.worldbook);
  if (!found || !batches.length) return false;
  let restored = 0;
  const errors: string[] = [];
  for (const batch of batches) {
    if (!batch.backupId) continue;
    const res = await restoreWorldbookBackup(batch.backupId, batch.entries);
    restored += res.restored;
    errors.push(...res.errors);
    if (res.restored > 0) markWorldbookLogUndoneByBackup(batch.backupId);
  }
  if (restored === 0) {
    toast(errors[0] ?? '撤回世界书失败', 'error');
    return false;
  }
  delete found.item.worldbookApplied;
  found.item.initApplied = { ...(found.item.initApplied ?? {}), worldbook: false };
  if (found.item.initUndo) {
    delete found.item.initUndo.worldbookBatches;
    delete found.item.initUndo.worldbook;
  }
  void saveChatState();
  toast(`已撤回世界书改写 ${restored} 条`, 'success');
  return true;
}

export function applyInitVars(mode: ChatMode, id: string): boolean {
  const found = findItem(id);
  const vars = found?.item.init?.vars;
  if (!found || !vars) return false;
  const tier: 'char' | 'chat' = currentCharKey() ? 'char' : 'chat';
  const prev = JSON.parse(JSON.stringify(memory.varTemplates[tier])) as { json: Record<string, unknown>; meaning: string; rule: string };
  replaceVarsTemplate(tier, { json: vars.json as Record<string, JsonValue>, meaning: vars.meaning, rule: vars.rule });
  refreshInjection();
  found.item.initUndo = { ...(found.item.initUndo ?? {}), vars: { tier, template: prev } };
  found.item.initApplied = { ...(found.item.initApplied ?? {}), vars: true };
  void saveChatState();
  toast(tier === 'char' ? '已覆盖当前角色的自定义变量模板' : '已覆盖当前聊天的自定义变量模板', 'success');
  return true;
}

export function undoInitVars(mode: ChatMode, id: string): boolean {
  const found = findItem(id);
  const undo = found?.item.initUndo?.vars;
  if (!found || !undo) return false;
  replaceVarsTemplate(undo.tier, undo.template as { json: Record<string, JsonValue>; meaning: string; rule: string });
  refreshInjection();
  found.item.initApplied = { ...(found.item.initApplied ?? {}), vars: false };
  delete found.item.initUndo?.vars;
  void saveChatState();
  toast('已撤回自定义变量模板', 'success');
  return true;
}

export async function undoCorrection(mode: ChatMode, id: string): Promise<boolean> {
  const found = findItem(id);
  const p = found?.item.proposal;
  if (!found || !p || !p.applied) return false;
  const res = await restoreMvuCommandForFloor(p.floor, p.oldCommand ?? '');
  if (!res.ok) {
    toast(res.error ?? '撤回失败', 'error');
    return false;
  }
  p.applied = false;
  await saveChatState();
  toast(`已撤回第 ${p.floor + 1} 楼的变量覆盖`, 'success');
  return true;
}


/* ============ 初始化结果逐块编辑 ============ */

export async function editInitRule(mode: ChatMode, id: string, text: string): Promise<boolean> {
  const found = findItem(id);
  if (!found?.item.init) return false;
  found.item.init.rule = String(text ?? '').trim();
  void saveChatState();
  return true;
}

export async function editInitVars(mode: ChatMode, id: string, vars: InitVars): Promise<boolean> {
  const found = findItem(id);
  if (!found?.item.init) return false;
  found.item.init.vars = {
    json: vars.json,
    meaning: String(vars.meaning ?? '').trim(),
    rule: String(vars.rule ?? '').trim(),
  };
  void saveChatState();
  return true;
}

export async function editWorldbookEdit(
  mode: ChatMode,
  id: string,
  index: number,
  patch: Partial<WorldbookEdit>,
): Promise<boolean> {
  const found = findItem(id);
  const list = found?.item.init?.worldbookEdits;
  if (!found || !list || !list[index]) return false;
  list[index] = { ...list[index], ...patch };
  void saveChatState();
  return true;
}


/* ============ 设置修改建议:确认应用 / 撤回 ============ */

export async function applySettingsProposal(mode: ChatMode, id: string): Promise<boolean> {
  const found = findItem(id);
  const sp = found?.item.settingsProposal;
  if (!found || !sp || sp.applied || !sp.changes.length) return false;
  const res = applySettingChanges(sp.changes);
  if (!res.applied.length) {
    toast(res.errors[0] ?? '没有可应用的设置', 'error');
    return false;
  }
  sp.undo = res.applied.map(a => ({ key: a.key, value: a.oldValue }));
  sp.appliedChanges = res.applied;
  sp.applied = true;
  refreshInjection();
  await saveChatState();
  if (res.errors.length) toast(`已应用 ${res.applied.length} 项,部分失败:${res.errors[0]}`, 'warning');
  else toast(`已应用 ${res.applied.length} 项设置`, 'success');
  return true;
}

export async function undoSettingsProposal(mode: ChatMode, id: string): Promise<boolean> {
  const found = findItem(id);
  const sp = found?.item.settingsProposal;
  if (!found || !sp || !sp.applied || !sp.undo?.length) return false;
  const res = applySettingChanges(sp.undo.map(u => ({ key: u.key, value: u.value })));
  if (!res.applied.length) {
    toast(res.errors[0] ?? '撤回失败', 'error');
    return false;
  }
  sp.applied = false;
  delete sp.undo;
  delete sp.appliedChanges;
  refreshInjection();
  await saveChatState();
  toast('已撤回设置修改', 'success');
  return true;
}
