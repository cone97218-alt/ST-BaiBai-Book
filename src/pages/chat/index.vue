<script setup lang="ts">
/**
 * AI 对话页:自由对话 / 纠正变量 / 初始化,左右气泡聊天。
 * 记录存 TauriTavern 聊天存储(降级 localStorage),不随聊天文件膨胀。
 */
import BbsSelect from '@/components/BbsSelect.vue';
import BbsSwitch from '@/components/BbsSwitch.vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import { apiSettings, MAIN_API_ASSIGNMENT, stApiState } from '@/api/settings';
import { toast } from '@/st/toast';
import { renderDiffHtml } from '@/chat/diff';
import { renderMarkdown } from '@/chat/markdown';
import { DEFAULT_CHAT_PROMPTS } from '@/chat/prompts';
import {
  activeSessionId,
  applyCorrection,
  applyInitRule,
  applyInitVars,
  applyInitWorldbook,
  applySettingsProposal,
  applyWorldbookPick,
  chatState,
  currentSessionItems,
  deleteMessage,
  deleteSession,
  dismissWorldbookPick,
  editAndRegenerate,
  editInitRule,
  editInitVars,
  editMessage,
  editWorldbookEdit,
  estimateRequestTokens,
  getLastSentRequest,
  initChatStore,
  lastSentState,
  newSession,
  activeSession,
  regenerate,
  sendMessage,
  sessionsForMode,
  buildSessionAttachmentText,
  sessionAttachmentsOf,
  setChatMode,
  setItemCarry,
  setSessionAttachments,
  setSessionWorldbookFilter,
  stopChat,
  switchSession,
  undoSessionChanges,
  undoCorrection,
  undoInitRule,
  undoInitVars,
  undoInitWorldbook,
  undoSettingsProposal,
} from '@/chat/store';
import { formatSettingValue, settingByKey } from '@/chat/settingsPatch';
import type { ChatItem, ChatMode, InitVars, WorldbookEdit } from '@/chat/types';
import { readFullWorldbooks, worldbookEntryAllowed, worldbookEntryKey as wbKeyOf } from '@/chat/worldbook';
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';

const MODES: { id: ChatMode; label: string; emptyTitle: string; emptyDesc: string; placeholder: string }[] = [
  {
    id: 'free',
    label: '自由对话',
    emptyTitle: '随便问问',
    emptyDesc: '问问设定、剧情、人物关系都可以。会带上当前角色卡、世界书、当前状态和历史摘要。',
    placeholder: '问点什么…',
  },
  {
    id: 'correct',
    label: '纠正变量',
    emptyTitle: '纠正这一楼的变量',
    emptyDesc: '说明哪里不对、想怎么改。模型会重新生成最新一楼的变量命令,确认后才会覆盖。',
    placeholder: '例如:好感不该加这么多,改成加 2…',
  },
  {
    id: 'init',
    label: '初始化',
    emptyTitle: '把世界书里的变量搬进来',
    emptyDesc: '读取当前角色绑定的完整世界书,拆成「生成格式与规则」和「字段与剧情」两部分,重复内容会单独标出。',
    placeholder: '补充说明,或直接点下面的开始…',
  },
];

const currentMode = computed(() => MODES.find(m => m.id === chatState.mode) ?? MODES[0]);
const items = computed(() => currentSessionItems(chatState.mode));
const sessions = computed(() => sessionsForMode(chatState.mode));
const activeId = computed(() => activeSessionId(chatState.mode));
const sessionOptions = computed(() => {
  const list = sessions.value.map(s => ({ value: s.id, label: s.title || '新对话' }));
  return list.length ? list : [{ value: '', label: '新对话' }];
});
const contextTokens = ref<{ total: number; system: number; history: number; error?: string } | null>(null);
let tokenTimer: ReturnType<typeof setTimeout> | null = null;
let tokenSeq = 0;
function formatTokenCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
const tokenLabel = computed(() => {
  const t = contextTokens.value;
  if (!t) return '… tokens';
  if (t.error) return '— tokens';
  return `总 ${formatTokenCount(t.total)} tokens`;
});
const tokenTitle = computed(() => {
  const t = contextTokens.value;
  if (!t) return '正在估算发送给 AI 的全部内容';
  if (t.error) return `暂时无法估算:${t.error}`;
  return `整个请求的估算 token(按字符估算):系统提示词与上下文约 ${t.system},对话历史约 ${t.history};包含系统提示词、基础知识、当前设置、角色卡、世界书、当前状态、历史摘要与对话记录`;
});
function scheduleTokenEstimate(): void {
  if (tokenTimer) clearTimeout(tokenTimer);
  const seq = ++tokenSeq;
  tokenTimer = setTimeout(async () => {
    tokenTimer = null;
    const res = await estimateRequestTokens(chatState.mode).catch(() => null);
    if (seq === tokenSeq) contextTokens.value = res;
  }, 500);
}
const draft = ref('');
const inputEl = ref<HTMLTextAreaElement | null>(null);
const scrollEl = ref<HTMLElement | null>(null);
const stick = ref(true);
const showJumpTop = ref(false);
const showJumpBottom = ref(false);
const settingsOpen = ref(false);

const channelOptions = computed(() => {
  if (stApiState.active) {
    return [
      { value: '', label: '自动（ST-API 首条）' },
      { value: MAIN_API_ASSIGNMENT, label: '跟随主 API' },
      ...stApiState.channels.map(c => ({ value: c.id, label: c.name || '未命名渠道' })),
    ];
  }
  return [
    { value: '', label: '跟随主 API' },
    ...apiSettings.channels.map(c => ({ value: c.id, label: c.name || '未命名渠道' })),
  ];
});

/* ============ 滚动 ============ */
function updateJumpFlags(): void {
  const el = scrollEl.value;
  if (!el) {
    showJumpTop.value = false;
    showJumpBottom.value = false;
    return;
  }
  showJumpTop.value = el.scrollTop > 240;
  showJumpBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight > 240;
}
function onScroll(): void {
  const el = scrollEl.value;
  if (!el) return;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  updateJumpFlags();
}
function scrollToBottom(force = false): void {
  void nextTick(() => {
    const el = scrollEl.value;
    if (el && (force || stick.value)) el.scrollTop = el.scrollHeight;
    updateJumpFlags();
  });
}
function scrollToTop(): void {
  const el = scrollEl.value;
  if (!el) return;
  el.scrollTo({ top: 0, behavior: 'smooth' });
  stick.value = false;
}
/** 滚到某条消息的顶部/底部(相对消息列表容器) */
function scrollToMessage(itemId: string, edge: 'top' | 'bottom'): void {
  const el = scrollEl.value;
  if (!el) return;
  const row = el.querySelector(`[data-msg-id="${itemId}"]`) as HTMLElement | null;
  if (!row) return;
  const rowTop = row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  const rowHeight = row.offsetHeight;
  const target = edge === 'top' ? rowTop - 6 : rowTop + rowHeight - el.clientHeight + 6;
  el.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
  stick.value = edge === 'bottom';
  updateJumpFlags();
}
watch(() => items.value.length, () => scrollToBottom(true));
watch(
  () => (chatState.streamingId ? items.value.find(i => i.id === chatState.streamingId)?.content ?? '' : ''),
  () => scrollToBottom(),
);
watch(
  () => chatState.mode,
  () => scrollToBottom(true),
);
// 输出完成后:自动滚到刚完成的那条消息顶部,方便从头阅读
watch(
  () => chatState.streamingId,
  async (now, before) => {
    if (!before || now) return;
    await nextTick();
    const last = [...items.value].reverse().find(i => i.role === 'assistant');
    if (!last) return;
    requestAnimationFrame(() => scrollToMessage(last.id, 'top'));
  },
);

/* ============ 输入 ============ */
function autosize(): void {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}
async function onSend(): Promise<void> {
  const t = draft.value.trim();
  if (!t || chatState.sending) return;
  draft.value = '';
  void nextTick(autosize);
  await sendMessage(t);
}
/** 手机/触屏:回车换行,用发送按钮发送;桌面:回车发送,Shift+回车换行;输入法组合中不触发发送 */
function onInputKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Enter') return;
  if (e.isComposing || e.keyCode === 229) return;
  const touch = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth <= 640);
  if (touch) return; // 交给浏览器默认:插入换行
  if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  e.preventDefault();
  void onSend();
}
function startInit(): void {
  void sendMessage('请分析当前世界书,按约定输出结果。');
}
function switchMode(mode: ChatMode): void {
  if (chatState.mode === mode) return;
  setChatMode(mode);
}

/* ============ 覆盖变量确认弹窗 ============ */
const correctionConfirmId = ref('');
const correctionConfirmItem = computed(() => (correctionConfirmId.value ? items.value.find(i => i.id === correctionConfirmId.value) ?? null : null));
function onAskApplyCorrection(item: ChatItem): void {
  if (!item.proposal?.command.trim() || chatState.sending) return;
  correctionConfirmId.value = item.id;
}
function closeCorrectionConfirm(): void {
  correctionConfirmId.value = '';
}
async function confirmApplyCorrection(): Promise<void> {
  const item = correctionConfirmItem.value;
  correctionConfirmId.value = '';
  if (!item) return;
  await applyCorrection(chatState.mode, item.id);
}

/* ============ 编辑 / 删除 / 重生成 ============ */
const worldbookConfirmItem = ref<ChatItem | null>(null);
const worldbookConfirmEdits = computed(() => (worldbookConfirmItem.value ? selectedWbEdits(worldbookConfirmItem.value) : []));
const worldbookConfirmDeletes = computed(() => worldbookConfirmEdits.value.filter(e => e.action === 'delete').length);
const wbOriginals = ref<Record<string, { content: string; enabled: boolean }>>({});
const wbSelected = reactive<Record<string, boolean>>({});

/* ============ 世界书条目勾选(按对话会话绑定) ============ */
function estTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 3.35);
}
const wbPickerOpen = ref(false);
const wbLoading = ref(false);
const wbSearch = ref('');
const wbEntries = ref<{ world: string; name: string; enabled: boolean; content: string; uid?: number | string }[]>([]);
const wbDraft = reactive<Record<string, boolean>>({});
const wbFilter = computed(() => activeSession(chatState.mode)?.worldbookFilter);
const wbFilterLabel = computed(() => {
  const f = wbFilter.value;
  if (!f) return '全部';
  return `已选 ${f.length} 条`;
});
const wbDraftStats = computed(() => {
  let all = 0;
  let sel = 0;
  let selCount = 0;
  for (const e of wbEntries.value) {
    const t = estTokens(e.content);
    all += t;
    if (wbDraft[wbKeyOf(e.world, e.name, e.uid)] !== false) {
      sel += t;
      selCount += 1;
    }
  }
  return { all, sel, selCount, total: wbEntries.value.length };
});
const wbGrouped = computed(() => {
  const q = wbSearch.value.trim().toLowerCase();
  const groups: { world: string; entries: typeof wbEntries.value }[] = [];
  for (const e of wbEntries.value) {
    if (q && !`${e.world} ${e.name} ${e.content}`.toLowerCase().includes(q)) continue;
    let g = groups.find(x => x.world === e.world);
    if (!g) {
      g = { world: e.world, entries: [] };
      groups.push(g);
    }
    g.entries.push(e);
  }
  return groups;
});
function wbDraftIsOn(e: { world: string; name: string; uid?: number | string }): boolean {
  return wbDraft[wbKeyOf(e.world, e.name, e.uid)] !== false;
}
function toggleWbDraft(e: { world: string; name: string; uid?: number | string }, checked: boolean): void {
  wbDraft[wbKeyOf(e.world, e.name, e.uid)] = checked;
}
function setAllWbDraft(checked: boolean): void {
  for (const e of wbEntries.value) wbDraft[wbKeyOf(e.world, e.name, e.uid)] = checked;
}
async function openWbPicker(): Promise<void> {
  wbPickerOpen.value = true;
  wbSearch.value = '';
  wbLoading.value = true;
  try {
    const dump = await readFullWorldbooks();
    wbEntries.value = dump.entries;
    for (const k of Object.keys(wbDraft)) delete wbDraft[k];
    const filter = activeSession(chatState.mode)?.worldbookFilter;
    const allow = filter ? new Set(filter) : null;
    for (const e of dump.entries) {
      wbDraft[wbKeyOf(e.world, e.name, e.uid)] = !allow || worldbookEntryAllowed(allow, e.world, e.name, e.uid);
    }
  } catch {
    wbEntries.value = [];
  }
  wbLoading.value = false;
}
function closeWbPicker(): void {
  wbPickerOpen.value = false;
}
async function saveWbPicker(): Promise<void> {
  const selected = wbEntries.value
    .filter(e => wbDraft[wbKeyOf(e.world, e.name, e.uid)] !== false)
    .map(e => wbKeyOf(e.world, e.name, e.uid));
  const isAll = wbEntries.value.length > 0 && selected.length === wbEntries.value.length;
  await setSessionWorldbookFilter(chatState.mode, isAll ? null : selected);
  wbPickerOpen.value = false;
  scheduleTokenEstimate();
}
function initWbTokenText(item: ChatItem): string {
  const edits = item.init?.worldbookEdits ?? [];
  if (!edits.length) return '';
  const originals = wbOriginals.value;
  const keys = Object.keys(originals);
  if (!keys.length) return '';
  const map = new Map(edits.map(e => [wbEntryKey(e), e]));
  let before = 0;
  let after = 0;
  for (const k of keys) {
    const o = originals[k];
    const e = map.get(k);
    const b = o.enabled ? estTokens(o.content) : 0;
    before += b;
    if (!e) {
      after += b;
      continue;
    }
    if (e.action === 'rewrite') after += o.enabled ? estTokens(e.content) : 0;
  }
  return `世界书生效占用：约 ${before} tokens → 约 ${after} tokens`;
}
async function loadWbOriginals(): Promise<void> {
  try {
    const dump = await readFullWorldbooks();
    const map: Record<string, { content: string; enabled: boolean }> = {};
    for (const e of dump.entries) map[`${e.world}::${e.name}`] = { content: e.content, enabled: e.enabled };
    wbOriginals.value = map;
  } catch {
    /* ignore */
  }
}
function wbKey(item: ChatItem, e: WorldbookEdit): string {
  return `${item.id}::${e.world}::${e.entry}`;
}
function wbEntryKey(e: WorldbookEdit): string {
  return `${e.world}::${e.entry}`;
}
function isWbApplied(item: ChatItem, e: WorldbookEdit): boolean {
  return !!item.worldbookApplied?.[wbEntryKey(e)];
}
function appliedWbCount(item: ChatItem): number {
  return Object.values(item.worldbookApplied ?? {}).filter(Boolean).length;
}
function isWbSelected(item: ChatItem, e: WorldbookEdit): boolean {
  if (isWbApplied(item, e)) return false;
  // 「删除」默认不勾选:必须用户手动勾选才会真的删除条目,避免误删
  if (e.action === 'delete') return wbSelected[wbKey(item, e)] === true;
  return wbSelected[wbKey(item, e)] !== false;
}
function toggleWb(item: ChatItem, e: WorldbookEdit, checked: boolean): void {
  if (isWbApplied(item, e)) return;
  wbSelected[wbKey(item, e)] = checked;
}
function selectedWbEdits(item: ChatItem): WorldbookEdit[] {
  return (item.init?.worldbookEdits ?? []).filter(e => isWbSelected(item, e) && !isWbApplied(item, e));
}
function wbOriginalOf(e: WorldbookEdit): string {
  return wbOriginals.value[wbEntryKey(e)]?.content ?? '';
}
function wbOriginalEnabledOf(e: WorldbookEdit): boolean | null {
  const hit = wbOriginals.value[wbEntryKey(e)];
  return hit ? hit.enabled : null;
}
function onApplyWorldbook(item: ChatItem): void {
  if (!selectedWbEdits(item).length) return;
  worldbookConfirmItem.value = item;
}
function closeWorldbookConfirm(): void {
  worldbookConfirmItem.value = null;
}
async function confirmApplyWorldbook(): Promise<void> {
  const item = worldbookConfirmItem.value;
  worldbookConfirmItem.value = null;
  if (!item) return;
  const ok = await applyInitWorldbook(chatState.mode, item.id, selectedWbEdits(item));
  if (ok) void loadWbOriginals();
}
async function onUndoWorldbook(item: ChatItem): Promise<void> {
  const ok = await undoInitWorldbook(chatState.mode, item.id);
  if (ok) void loadWbOriginals();
}
async function copyItem(item: ChatItem): Promise<void> {
  await copyText(item.proposal ? item.proposal.command : item.content);
}
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'success');
    return;
  } catch {
    /* 退回 execCommand */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    toast('已复制', 'success');
  } catch {
    toast('复制失败', 'error');
  }
}
function copyPrompt(key: 'free' | 'correct' | 'init'): void {
  const cur = (apiSettings.chatPrompts?.[key] ?? '').trim();
  void copyText(cur ? apiSettings.chatPrompts[key] : DEFAULT_CHAT_PROMPTS[key]);
}

const editingId = ref('');
const editText = ref('');
const editEl = ref<HTMLTextAreaElement | HTMLTextAreaElement[] | null>(null);
function editTextarea(): HTMLTextAreaElement | null {
  const raw = editEl.value;
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw ?? null;
}
function autosizeEdit(): void {
  const el = editTextarea();
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 420)}px`;
}
function startEdit(item: ChatItem): void {
  editingId.value = item.id;
  editText.value = item.proposal ? item.proposal.command : item.content;
  void nextTick(() => {
    autosizeEdit();
    editTextarea()?.focus();
  });
}

/* ============ 初始化结果逐块编辑 ============ */
const initEditKey = ref('');
const initRuleDraft = ref('');
const initVarsJson = ref('');
const initVarsMeaning = ref('');
const initVarsRule = ref('');
const initVarsErr = ref('');
const initWbAction = ref<'rewrite' | 'disable' | 'delete'>('rewrite');
const initWbContent = ref('');
const initWbReason = ref('');
function initKey(item: ChatItem, part: string): string {
  return `${item.id}:${part}`;
}
function cancelInitEdit(): void {
  initEditKey.value = '';
  initVarsErr.value = '';
}
function startEditRule(item: ChatItem): void {
  initEditKey.value = initKey(item, 'rule');
  initRuleDraft.value = item.init?.rule ?? '';
}
async function saveEditRule(item: ChatItem): Promise<void> {
  await editInitRule(chatState.mode, item.id, initRuleDraft.value);
  cancelInitEdit();
}
function startEditVars(item: ChatItem): void {
  const vars = item.init?.vars;
  initEditKey.value = initKey(item, 'vars');
  initVarsJson.value = JSON.stringify(vars?.json ?? {}, null, 2);
  initVarsMeaning.value = vars?.meaning ?? '';
  initVarsRule.value = vars?.rule ?? '';
  initVarsErr.value = '';
}
async function saveEditVars(item: ChatItem): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(initVarsJson.value);
  } catch {
    initVarsErr.value = 'JSON 格式不对,请检查括号、引号和逗号';
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    initVarsErr.value = '结构必须是对象 {…}';
    return;
  }
  await editInitVars(chatState.mode, item.id, {
    json: parsed as Record<string, unknown>,
    meaning: initVarsMeaning.value,
    rule: initVarsRule.value,
  });
  cancelInitEdit();
}
function startEditWb(item: ChatItem, index: number, e: WorldbookEdit): void {
  initEditKey.value = initKey(item, `wb:${index}`);
  initWbAction.value = e.action;
  initWbContent.value = e.content;
  initWbReason.value = e.reason;
}
async function saveEditWb(item: ChatItem, index: number): Promise<void> {
  await editWorldbookEdit(chatState.mode, item.id, index, {
    action: initWbAction.value,
    content: initWbContent.value.trim(),
    reason: initWbReason.value.trim(),
  });
  cancelInitEdit();
}

/* ============ 设置修改建议 ============ */
const settingsConfirmId = ref('');
type DisplayChange = { key: string; value?: unknown; oldValue?: unknown; newValue?: unknown; reason?: string };
function settingLabel(key: string): string {
  return settingByKey(key)?.label ?? key;
}
function settingValueText(key: string, value: unknown): string {
  const def = settingByKey(key);
  return def ? formatSettingValue(def, value) : String(value ?? '');
}
function changeOld(c: DisplayChange): unknown {
  return c.oldValue !== undefined ? c.oldValue : settingByKey(c.key)?.get();
}
function changeNew(c: DisplayChange): unknown {
  return c.newValue !== undefined ? c.newValue : c.value;
}
function onApplySettings(item: ChatItem): void {
  if (settingsConfirmId.value !== item.id) {
    settingsConfirmId.value = item.id;
    return;
  }
  settingsConfirmId.value = '';
  void applySettingsProposal(chatState.mode, item.id).then(ok => {
    if (ok) scheduleTokenEstimate();
  });
}
async function onUndoSettings(item: ChatItem): Promise<void> {
  const ok = await undoSettingsProposal(chatState.mode, item.id);
  if (ok) scheduleTokenEstimate();
}
function cancelEdit(): void {
  editingId.value = '';
  editText.value = '';
}
async function saveEdit(item: ChatItem): Promise<void> {
  const t = editText.value.trim();
  if (!t) return;
  await editMessage(chatState.mode, item.id, t);
  cancelEdit();
}
async function saveEditAndRegenerate(item: ChatItem): Promise<void> {
  const t = editText.value.trim();
  if (!t || chatState.sending) return;
  cancelEdit();
  await editAndRegenerate(chatState.mode, item.id, t);
}
/* ============ 多会话 ============ */
const deleteConfirmOpen = ref(false);
const undoOnDelete = ref(true);
function openDeleteConfirm(): void {
  undoOnDelete.value = true;
  deleteConfirmOpen.value = true;
}
function onNewSession(): void {
  void newSession(chatState.mode);
}
function onSwitchSession(id: string): void {
  if (!id) return;
  void switchSession(chatState.mode, id);
}
async function onDeleteSession(): Promise<void> {
  const id = activeId.value;
  const shouldUndo = undoOnDelete.value;
  deleteConfirmOpen.value = false;
  undoOnDelete.value = true;
  if (!id || chatState.sending) return;
  if (shouldUndo) {
    const res = await undoSessionChanges(chatState.mode, id);
    if (res.undone > 0) toast(`已撤回本对话中的 ${res.undone} 处修改`, res.errors.length ? 'warning' : 'success');
    else if (res.errors.length) toast(`部分修改撤回失败:${res.errors[0]}`, 'warning');
    else toast('本对话没有需要撤回的修改', 'info');
  }
  await deleteSession(chatState.mode, id);
}

/* ============ 上一轮发送给 AI 的全文(按模块展示,只折叠内容、不折叠模块标题) ============ */
const sentOpen = ref(false);
/** 每个模块内容是否收起:key = 模块序号;缺省/ false = 展开 */
const sentFolded = ref<Record<number, boolean>>({});
const lastSent = computed(() => {
  void lastSentState.rev;
  return getLastSentRequest(activeSessionId(chatState.mode));
});
const sentSections = computed(() => {
  const r = lastSent.value;
  if (!r) return [] as { title: string; content: string }[];
  return [
    ...r.blocks.map(b => ({ title: b.title, content: b.content })),
    ...r.history.map(m => ({
      title: `${m.role === 'user' ? '对话历史 · 用户' : '对话历史 · 模型'}（${m.label}）`,
      content: m.content,
    })),
  ];
});
const sentSummary = computed(() => {
  const r = lastSent.value;
  if (!r) return '';
  const d = new Date(r.at);
  const p = (n: number) => String(n).padStart(2, '0');
  const modeLabel = MODES.find(m => m.id === r.mode)?.label ?? r.mode;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} · ${modeLabel} · 系统模块 ${r.blocks.length} 个 · 历史消息 ${r.history.length} 条`;
});
function openSentViewer(): void {
  sentFolded.value = {};
  sentOpen.value = true;
}
function toggleSentFold(i: number): void {
  sentFolded.value = { ...sentFolded.value, [i]: !sentFolded.value[i] };
}
function sentSetAll(folded: boolean): void {
  const next: Record<number, boolean> = {};
  for (let i = 0; i < sentSections.value.length; i++) next[i] = folded;
  sentFolded.value = next;
}

/* ============ 上下文附件(输入框上方,统一当前资料 + 历史轮次完整块) ============ */
const ctxOpen = ref(false);
const ctxPreview = ref('');
const ctxPreviewLoading = ref(false);
const ATTACH_OPTIONS = [
  { key: 'mvuRule', label: 'MVU 变量规则原文', hint: '当前角色手动填写的规则,没有时附上自动读取的 [mvu_update] 规则;保留原文,方便 AI 审阅或改写规则' },
  { key: 'varTemplates', label: '自定义变量模板', hint: '全局 / 角色 / 聊天三层模板的结构、含义、规则' },
];
const currentAttachments = computed(() => sessionAttachmentsOf(activeSession(chatState.mode)));
const attachCount = computed(() =>
  currentAttachments.value.length + items.value.reduce((n, i) => n + (i.role === 'assistant' ? i.carryKeys?.length ?? 0 : 0), 0),
);
const ctxInitItems = computed(() => {
  const out: { round: number; item: ChatItem }[] = [];
  let round = 0;
  for (const it of items.value) {
    if (it.role === 'user') round += 1;
    else if (it.role === 'assistant' && it.init) out.push({ round, item: it });
  }
  return out.reverse();
});
function ctxCurrentOn(key: string): boolean {
  return currentAttachments.value.includes(key);
}
function ctxAllKeysOf(item: ChatItem): string[] {
  const init = item.init;
  if (!init) return [];
  const out: string[] = [];
  if (init.rule.trim()) out.push('rule');
  if (init.vars) out.push('vars');
  init.fields.forEach((_, i) => out.push(`field:${i}`));
  init.worldbookEdits.forEach((_, i) => out.push(`wb:${i}`));
  return out;
}
function ctxFieldKeysOf(item: ChatItem): string[] {
  return (item.init?.fields ?? []).map((_, i) => `field:${i}`);
}
function ctxWbKeysOf(item: ChatItem): string[] {
  return (item.init?.worldbookEdits ?? []).map((_, i) => `wb:${i}`);
}
function ctxRoundAllOn(item: ChatItem): boolean {
  const keys = ctxAllKeysOf(item);
  const cur = new Set(item.carryKeys ?? []);
  return keys.length > 0 && keys.every(k => cur.has(k));
}
function ctxGroupAllOn(item: ChatItem, group: string[]): boolean {
  if (!group.length) return false;
  const cur = new Set(item.carryKeys ?? []);
  return group.every(k => cur.has(k));
}
async function setCtxCarry(item: ChatItem, keys: string[]): Promise<void> {
  await setItemCarry(chatState.mode, item.id, keys);
  scheduleTokenEstimate();
  if (ctxOpen.value) void refreshCtxPreview();
}
function toggleCtxRoundAll(item: ChatItem): void {
  const keys = ctxAllKeysOf(item);
  void setCtxCarry(item, ctxRoundAllOn(item) ? [] : keys);
}
function toggleCtxGroup(item: ChatItem, group: string[]): void {
  const cur = new Set(item.carryKeys ?? []);
  const allOn = group.length > 0 && group.every(k => cur.has(k));
  if (allOn) group.forEach(k => cur.delete(k));
  else group.forEach(k => cur.add(k));
  void setCtxCarry(item, [...cur]);
}
async function refreshCtxPreview(): Promise<void> {
  ctxPreviewLoading.value = true;
  try {
    ctxPreview.value = await buildSessionAttachmentText(activeSession(chatState.mode));
  } finally {
    ctxPreviewLoading.value = false;
  }
}
function openCtxPanel(): void {
  ctxOpen.value = true;
  void refreshCtxPreview();
}
function closeCtxPanel(): void {
  ctxOpen.value = false;
}
async function toggleCtxCurrent(key: string, checked: boolean): Promise<void> {
  const cur = new Set(currentAttachments.value);
  if (checked) cur.add(key);
  else cur.delete(key);
  await setSessionAttachments(chatState.mode, [...cur]);
  scheduleTokenEstimate();
  void refreshCtxPreview();
}

/* ============ 带入下一轮(初始化结果按块选择) ============ */
function isCarried(item: ChatItem, key: string): boolean {
  return !!item.carryKeys?.includes(key);
}
async function toggleCarry(item: ChatItem, key: string): Promise<void> {
  const cur = item.carryKeys ?? [];
  const next = cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key];
  await setCtxCarry(item, next);
}

/* ============ AI 建议调整世界书范围(弹窗勾选确认,不自动应用) ============ */
const wbPickModalItem = ref<ChatItem | null>(null);
const wbPickDraft = reactive<Record<string, boolean>>({});
const wbPickOpened = new Set<string>();
function wbPickKeys(item: ChatItem): string[] {
  const p = item.worldbookPick;
  return !p || p.keep === 'all' ? [] : p.keep;
}
function wbPickKeyLabel(key: string, item?: ChatItem | null): string {
  const label = item?.worldbookPick?.labels?.[key];
  if (label) return label;
  const i = key.indexOf('::');
  if (i <= 0) return key;
  const name = key.slice(i + 2);
  return name.startsWith('#') ? `${key.slice(0, i)} › #${name.slice(1)}` : `${key.slice(0, i)} › ${name}`;
}
function openWbPickModal(item: ChatItem): void {
  if (!item.worldbookPick || item.worldbookPick.applied) return;
  wbPickModalItem.value = item;
  for (const k of Object.keys(wbPickDraft)) delete wbPickDraft[k];
  for (const k of wbPickKeys(item)) wbPickDraft[k] = true;
}
function closeWbPickModal(): void {
  const item = wbPickModalItem.value;
  wbPickModalItem.value = null;
  if (item?.worldbookPick && !item.worldbookPick.applied && !item.worldbookPick.dismissed) {
    void dismissWorldbookPick(chatState.mode, item.id);
  }
}
async function confirmWbPick(): Promise<void> {
  const item = wbPickModalItem.value;
  const p = item?.worldbookPick;
  if (!item || !p) return;
  let keys: string[] | null;
  if (p.keep === 'all') {
    keys = null;
  } else {
    const sel = p.keep.filter(k => wbPickDraft[k] !== false);
    if (!sel.length) {
      toast('至少保留一条，或者点取消', 'error');
      return;
    }
    keys = sel;
  }
  await applyWorldbookPick(chatState.mode, item.id, keys);
  wbPickModalItem.value = null;
  scheduleTokenEstimate();
  toast(keys === null ? '已恢复本会话的全部世界书条目' : `已应用：本会话世界书范围 ${keys.length} 条`, 'success');
}
// 生成结束后如果 AI 给了范围建议,自动弹窗让用户勾选
watch(
  () => chatState.streamingId,
  (now, before) => {
    if (!before || now) return;
    const last = [...items.value].reverse().find(i => i.role === 'assistant');
    if (last?.worldbookPick && !last.worldbookPick.applied && !last.worldbookPick.dismissed && !wbPickOpened.has(last.id)) {
      wbPickOpened.add(last.id);
      openWbPickModal(last);
    }
  },
);

/* ============ 展示 ============ */
function formatInitVars(vars: InitVars): string {
  const parts: string[] = [];
  if (Object.keys(vars.json ?? {}).length) parts.push(JSON.stringify(vars.json, null, 2));
  if (vars.meaning) parts.push(`含义:\n${vars.meaning}`);
  if (vars.rule) parts.push(`规则:\n${vars.rule}`);
  return parts.join('\n\n');
}

onMounted(() => {
  initChatStore();
  scrollToBottom(true);
  scheduleTokenEstimate();
  if (chatState.mode === 'init') void loadWbOriginals();
});
watch(
  [
    () => chatState.mode,
    () => activeId.value,
    () => items.value.length,
    () => items.value.map(i => `${i.content.length}:${i.proposal?.command.length ?? 0}:${i.init?.rule.length ?? 0}:${(i.carryKeys ?? []).join('+')}`).join(','),
    () => apiSettings.chatSpoilerGuard,
    () => apiSettings.chatAllowSettingsEdit,
    () => (wbFilter.value ?? ['__all__']).join(','),
    () => (currentAttachments.value ?? []).join(','),
  ],
  () => scheduleTokenEstimate(),
);
watch(
  () => chatState.mode,
  mode => {
    if (mode === 'init') void loadWbOriginals();
  },
);
</script>

<template>
  <section class="bbs-chat">
    <header class="bbs-chat-head">
      <div class="bbs-chat-modes" role="tablist" aria-label="对话模式">
        <button
          v-for="m in MODES"
          :key="m.id"
          type="button"
          role="tab"
          class="bbs-chat-mode"
          :class="{ 'is-on': chatState.mode === m.id }"
          :aria-selected="chatState.mode === m.id"
          @click="switchMode(m.id)"
        >
          {{ m.label }}
        </button>
      </div>
      <span
        class="bbs-chat-tokens"
        :title="tokenTitle"
      >{{ tokenLabel }}</span>
      <div class="bbs-chat-head-right">
        <BbsSelect
          :modelValue="activeId"
          :options="sessionOptions"
          class="bbs-chat-session-select"
          aria-label="切换会话"
          @update:modelValue="onSwitchSession"
        />
        <button type="button" class="bbs-chat-tool" title="新建会话" :disabled="chatState.sending" @click="onNewSession">
          <Icon name="plus" />
        </button>
        <button
          type="button"
          class="bbs-chat-tool"
          title="删除当前会话"
          :disabled="chatState.sending || !activeId"
          @click="openDeleteConfirm"
        >
          <Icon name="trash" />
        </button>
        <button type="button" class="bbs-chat-tool" title="对话设置" @click="settingsOpen = true">
          <Icon name="settings" />
        </button>
      </div>
    </header>

    <div ref="scrollEl" class="bbs-chat-list" @scroll="onScroll">
      <div v-if="!items.length" class="bbs-chat-empty">
        <div class="bbs-chat-empty-title">{{ currentMode.emptyTitle }}</div>
        <p class="bbs-chat-empty-desc">{{ currentMode.emptyDesc }}</p>
        <button
          v-if="chatState.mode === 'init'"
          type="button"
          class="bbs-btn bbs-btn-primary bbs-btn-sm"
          :disabled="chatState.sending"
          @click="startInit"
        >
          开始分析世界书
        </button>
      </div>

      <div v-for="item in items" :key="item.id" class="bbs-chat-row" :class="item.role" :data-msg-id="item.id">
        <div
          class="bbs-chat-bubble"
          :class="{ 'is-error': item.error, 'is-stopped': item.stopped, 'is-editing': editingId === item.id }"
        >
          <template v-if="editingId === item.id">
            <textarea ref="editEl" v-model="editText" class="bbs-chat-edit" rows="1" @input="autosizeEdit"></textarea>
            <div class="bbs-chat-edit-actions">
              <button type="button" class="bbs-btn bbs-btn-sm" @click="cancelEdit">取消</button>
              <button
                v-if="item.role === 'user'"
                type="button"
                class="bbs-btn bbs-btn-primary bbs-btn-sm"
                :disabled="chatState.sending"
                @click="saveEditAndRegenerate(item)"
              >
                保存并重新生成
              </button>
              <button v-else type="button" class="bbs-btn bbs-btn-primary bbs-btn-sm" @click="saveEdit(item)">保存</button>
            </div>
          </template>

          <template v-else>
            <details
              v-if="item.reasoning"
              class="bbs-chat-reasoning"
              :open="chatState.streamingId === item.id"
            >
              <summary class="bbs-chat-reasoning-summary">思考过程</summary>
              <div class="bbs-chat-reasoning-body">{{ item.reasoning }}</div>
            </details>

            <!-- 纠正:待确认的变量命令 -->
            <div v-if="item.proposal" class="bbs-chat-proposal">
              <div class="bbs-chat-proposal-title">新的变量命令 · 第 {{ item.proposal.floor + 1 }} 楼</div>
              <div v-if="item.proposal.explanation" class="bbs-chat-explanation bbs-chat-md" v-html="renderMarkdown(item.proposal.explanation)"></div>
              <pre class="bbs-chat-code">{{ item.proposal.command || '(没有需要修改的地方)' }}</pre>
              <div class="bbs-chat-proposal-actions">
                <template v-if="item.proposal.applied">
                  <span class="bbs-chat-applied">已覆盖</span>
                  <button type="button" class="bbs-btn bbs-btn-sm" @click="undoCorrection(chatState.mode, item.id)">撤回</button>
                </template>
                <template v-else>
                  <button
                    type="button"
                    class="bbs-btn bbs-btn-primary bbs-btn-sm"
                    :disabled="chatState.sending || !item.proposal.command.trim()"
                    @click="onAskApplyCorrection(item)"
                  >
                    覆盖变量
                  </button>
                  <button
                    type="button"
                    class="bbs-btn bbs-btn-sm bbs-chat-discard"
                    :disabled="chatState.sending"
                    @click="deleteMessage(chatState.mode, item.id)"
                  >
                    丢弃
                  </button>
                </template>
              </div>
            </div>

            <!-- 初始化:拆分结果 -->
            <div v-else-if="item.init" class="bbs-chat-init">
              <div v-if="item.init.progress || item.init.next" class="bbs-chat-init-progress">
                <div v-if="item.init.progress" class="bbs-chat-init-progress-row">
                  <span class="bbs-chat-init-progress-label">进度</span>
                  <span>{{ item.init.progress }}</span>
                </div>
                <div v-if="item.init.next" class="bbs-chat-init-progress-row">
                  <span class="bbs-chat-init-progress-label">下一步</span>
                  <span>{{ item.init.next }}</span>
                </div>
              </div>
              <div v-if="item.init.rule" class="bbs-chat-init-block">
                <div class="bbs-chat-init-head">
                  <div class="bbs-chat-init-title">生成格式与规则</div>
                  <button
                    v-if="!item.initApplied?.rule && initEditKey !== initKey(item, 'rule')"
                    type="button"
                    class="bbs-chat-act"
                    title="编辑变量规则"
                    @click="startEditRule(item)"
                  >
                    <Icon name="edit" />
                  </button>
                </div>
                <template v-if="initEditKey === initKey(item, 'rule')">
                  <textarea v-model="initRuleDraft" class="bbs-chat-init-textarea" rows="8"></textarea>
                  <div class="bbs-chat-init-actions">
                    <button type="button" class="bbs-btn bbs-btn-sm" @click="cancelInitEdit">取消</button>
                    <button type="button" class="bbs-btn bbs-btn-primary bbs-btn-sm" @click="saveEditRule(item)">保存</button>
                  </div>
                </template>
                <template v-else>
                  <pre class="bbs-chat-code">{{ item.init.rule }}</pre>
                  <div class="bbs-chat-init-actions">
                    <template v-if="item.initApplied?.rule">
                      <span class="bbs-chat-applied">已覆盖 MVU 变量规则</span>
                      <button type="button" class="bbs-btn bbs-btn-sm" @click="undoInitRule(chatState.mode, item.id)">撤回</button>
                    </template>
                    <button
                      v-else
                      type="button"
                      class="bbs-btn bbs-btn-primary bbs-btn-sm"
                      @click="applyInitRule(chatState.mode, item.id)"
                    >
                      点一下覆盖 MVU 变量规则
                    </button>
                  </div>
                </template>
              </div>

              <div v-if="item.init.vars" class="bbs-chat-init-block">
                <div class="bbs-chat-init-head">
                  <div class="bbs-chat-init-title">自定义变量</div>
                  <button
                    v-if="!item.initApplied?.vars && initEditKey !== initKey(item, 'vars')"
                    type="button"
                    class="bbs-chat-act"
                    title="编辑自定义变量"
                    @click="startEditVars(item)"
                  >
                    <Icon name="edit" />
                  </button>
                </div>
                <template v-if="initEditKey === initKey(item, 'vars')">
                  <label class="bbs-chat-init-field">
                    <span class="bbs-field-label">初始结构(JSON)</span>
                    <textarea v-model="initVarsJson" class="bbs-chat-init-textarea" rows="6" spellcheck="false"></textarea>
                  </label>
                  <label class="bbs-chat-init-field">
                    <span class="bbs-field-label">含义</span>
                    <textarea v-model="initVarsMeaning" class="bbs-chat-init-textarea" rows="3"></textarea>
                  </label>
                  <label class="bbs-chat-init-field">
                    <span class="bbs-field-label">变化规则</span>
                    <textarea v-model="initVarsRule" class="bbs-chat-init-textarea" rows="3"></textarea>
                  </label>
                  <span v-if="initVarsErr" class="bbs-json-err">{{ initVarsErr }}</span>
                  <div class="bbs-chat-init-actions">
                    <button type="button" class="bbs-btn bbs-btn-sm" @click="cancelInitEdit">取消</button>
                    <button type="button" class="bbs-btn bbs-btn-primary bbs-btn-sm" @click="saveEditVars(item)">保存</button>
                  </div>
                </template>
                <template v-else>
                  <pre class="bbs-chat-code">{{ formatInitVars(item.init.vars) }}</pre>
                  <div class="bbs-chat-init-actions">
                    <template v-if="item.initApplied?.vars">
                      <span class="bbs-chat-applied">已覆盖自定义变量模板</span>
                      <button type="button" class="bbs-btn bbs-btn-sm" @click="undoInitVars(chatState.mode, item.id)">撤回</button>
                    </template>
                    <button
                      v-else
                      type="button"
                      class="bbs-btn bbs-btn-primary bbs-btn-sm"
                      @click="applyInitVars(chatState.mode, item.id)"
                    >
                      点一下覆盖自定义变量模板
                    </button>
                  </div>
                </template>
              </div>

              <div v-if="item.init.worldbookEdits?.length" class="bbs-chat-init-block">
                <div class="bbs-chat-init-title">世界书改写</div>
                <p v-if="initWbTokenText(item)" class="bbs-chat-wb-tokens">{{ initWbTokenText(item) }}</p>
                <p class="bbs-chat-init-note">勾选要写回的条目,可分批写回;原条目会先备份,可撤回。</p>
                <div class="bbs-chat-diff-legend">
                  <span class="bbs-diff-del">红色:原内容中删掉的部分</span>
                  <span class="bbs-diff-add">绿色:新增或改写后的部分</span>
                </div>
                <div v-for="(e, i) in item.init.worldbookEdits ?? []" :key="i" class="bbs-chat-wb-edit">
                  <div class="bbs-chat-wb-head">
                    <label class="bbs-chat-wb-check">
                      <input
                        type="checkbox"
                        :checked="isWbSelected(item, e)"
                        :disabled="isWbApplied(item, e)"
                        @change="toggleWb(item, e, ($event.target as HTMLInputElement).checked)"
                      />
                      <span class="bbs-chat-field-path">{{ e.world }} › {{ e.entry }}</span>
                    </label>
                    <span v-if="wbOriginalEnabledOf(e) !== null" class="bbs-chat-tag">
                      {{ wbOriginalEnabledOf(e) ? '当前启用' : '当前禁用' }}
                    </span>
                    <span class="bbs-chat-tag" :class="`is-${e.action}`">
                      {{ e.action === 'disable' ? '禁用' : e.action === 'delete' ? '删除' : '改写' }}
                    </span>
                    <span v-if="isWbApplied(item, e)" class="bbs-chat-applied">已写回</span>
                    <button
                      v-if="!isWbApplied(item, e) && initEditKey !== initKey(item, `wb:${i}`)"
                      type="button"
                      class="bbs-chat-act"
                      title="编辑这条改写"
                      @click="startEditWb(item, i, e)"
                    >
                      <Icon name="edit" />
                    </button>
                  </div>
                  <template v-if="initEditKey === initKey(item, `wb:${i}`)">
                    <label class="bbs-chat-init-field">
                      <span class="bbs-field-label">操作</span>
                      <select v-model="initWbAction" class="bbs-chat-init-select">
                        <option value="rewrite">改写</option>
                        <option value="disable">禁用</option>
                        <option value="delete">删除</option>
                      </select>
                    </label>
                    <label class="bbs-chat-init-field">
                      <span class="bbs-field-label">新内容</span>
                      <textarea v-model="initWbContent" class="bbs-chat-init-textarea" rows="6"></textarea>
                    </label>
                    <label class="bbs-chat-init-field">
                      <span class="bbs-field-label">说明</span>
                      <textarea v-model="initWbReason" class="bbs-chat-init-textarea" rows="2"></textarea>
                    </label>
                    <div class="bbs-chat-init-actions">
                      <button type="button" class="bbs-btn bbs-btn-sm" @click="cancelInitEdit">取消</button>
                      <button type="button" class="bbs-btn bbs-btn-primary bbs-btn-sm" @click="saveEditWb(item, i)">保存</button>
                    </div>
                  </template>
                  <template v-else>
                    <template v-if="e.action === 'disable'">
                      <div class="bbs-chat-field-meaning">
                        整条禁用,内容保留{{ e.reason ? ` · ${e.reason}` : '' }}
                      </div>
                    </template>
                    <template v-else>
                      <template v-if="apiSettings.chatSpoilerGuard">
                        <details class="bbs-chat-spoiler">
                          <summary>查看改写内容（可能含剧透）</summary>
                          <div v-if="e.reason" class="bbs-chat-field-meaning">{{ e.reason }}</div>
                          <div
                            class="bbs-chat-diff"
                            v-html="renderDiffHtml(wbOriginalOf(e), e.action === 'rewrite' ? e.content : '')"
                          ></div>
                        </details>
                      </template>
                      <template v-else>
                        <div v-if="e.reason" class="bbs-chat-field-meaning">{{ e.reason }}</div>
                        <div
                          class="bbs-chat-diff"
                          v-html="renderDiffHtml(wbOriginalOf(e), e.action === 'rewrite' ? e.content : '')"
                        ></div>
                      </template>
                    </template>
                  </template>
                </div>
                <div class="bbs-chat-init-actions">
                  <span v-if="appliedWbCount(item)" class="bbs-chat-applied">已写回 {{ appliedWbCount(item) }} 条</span>
                  <button
                    v-if="selectedWbEdits(item).length"
                    type="button"
                    class="bbs-btn bbs-btn-primary bbs-btn-sm"
                    @click="onApplyWorldbook(item)"
                  >
                    点一下写回所选世界书
                  </button>
                  <button v-if="appliedWbCount(item)" type="button" class="bbs-btn bbs-btn-sm" @click="onUndoWorldbook(item)">
                    撤回已写回
                  </button>
                </div>
              </div>

              <div v-if="item.init.fields?.length" class="bbs-chat-init-block">
                <div class="bbs-chat-init-title">字段与剧情</div>
                <details v-if="apiSettings.chatSpoilerGuard" class="bbs-chat-spoiler">
                  <summary>字段说明（可能含剧透,点击展开）</summary>
                  <ul class="bbs-chat-fields">
                    <li v-for="(f, i) in item.init.fields ?? []" :key="i">
                      <div class="bbs-chat-field-head">
                        <span class="bbs-chat-field-path">{{ f.path }}</span>
                        <span v-if="f.storyRelated" class="bbs-chat-tag">剧情相关</span>
                      </div>
                      <div class="bbs-chat-field-meaning">
                        {{ f.meaning }}<template v-if="f.note"> · {{ f.note }}</template>
                      </div>
                    </li>
                  </ul>
                </details>
                <ul v-else class="bbs-chat-fields">
                  <li v-for="(f, i) in item.init.fields ?? []" :key="i">
                    <div class="bbs-chat-field-head">
                      <span class="bbs-chat-field-path">{{ f.path }}</span>
                      <span v-if="f.storyRelated" class="bbs-chat-tag">剧情相关</span>
                    </div>
                    <div class="bbs-chat-field-meaning">
                      {{ f.meaning }}<template v-if="f.note"> · {{ f.note }}</template>
                    </div>
                  </li>
                </ul>
              </div>

              <div v-if="item.init.overlaps?.length" class="bbs-chat-init-block">
                <div class="bbs-chat-init-title">与柏宝书已有配置重复</div>
                <ul class="bbs-chat-overlaps">
                  <li v-for="(o, i) in item.init.overlaps ?? []" :key="i">{{ o }}</li>
                </ul>
              </div>

              <div v-if="item.init.note" class="bbs-chat-init-block">
                <div class="bbs-chat-init-title">处理说明</div>
                <div class="bbs-chat-init-note bbs-chat-md" v-html="renderMarkdown(item.init.note)"></div>
              </div>
            </div>

            <!-- 普通文本 -->
            <div v-else class="bbs-chat-text bbs-chat-md" v-html="renderMarkdown(item.content)"></div>
            <span v-if="!item.proposal && !item.init && chatState.streamingId === item.id" class="bbs-chat-cursor"></span>

            <div v-if="item.settingsProposal" class="bbs-chat-settings-proposal">
              <div class="bbs-chat-settings-title">设置修改建议</div>
              <ul class="bbs-chat-settings-list">
                <li
                  v-for="(c, i) in (item.settingsProposal.appliedChanges ?? item.settingsProposal.changes)"
                  :key="i"
                >
                  <span class="bbs-chat-setting-name">{{ settingLabel(c.key) }}</span>
                  <span class="bbs-chat-setting-change">
                    {{ settingValueText(c.key, changeOld(c)) }}
                    →
                    {{ settingValueText(c.key, changeNew(c)) }}
                  </span>
                  <span v-if="c.reason" class="bbs-chat-setting-reason">{{ c.reason }}</span>
                </li>
              </ul>
              <div class="bbs-chat-init-actions">
                <template v-if="item.settingsProposal.applied">
                  <span class="bbs-chat-applied">已应用</span>
                  <button type="button" class="bbs-btn bbs-btn-sm" @click="onUndoSettings(item)">撤回</button>
                </template>
                <template v-else>
                  <button
                    type="button"
                    class="bbs-btn bbs-btn-primary bbs-btn-sm"
                    :disabled="chatState.sending"
                    @click="onApplySettings(item)"
                  >
                    {{ settingsConfirmId === item.id ? '再点一次确认应用' : '应用这些设置' }}
                  </button>
                  <button v-if="settingsConfirmId === item.id" type="button" class="bbs-btn bbs-btn-sm" @click="settingsConfirmId = ''">
                    取消
                  </button>
                </template>
              </div>
            </div>

            <div v-if="item.worldbookPick" class="bbs-chat-settings-proposal bbs-chat-wbpick-card">
              <div class="bbs-chat-settings-title">AI 建议调整世界书范围</div>
              <p v-if="item.worldbookPick.reason" class="bbs-chat-wbpick-reason">{{ item.worldbookPick.reason }}</p>
              <p class="bbs-chat-wbpick-sum">
                <template v-if="item.worldbookPick.keep === 'all'">建议恢复本会话的全部世界书条目</template>
                <template v-else>
                  建议本会话保留 {{ item.worldbookPick.keep.length }} 条：{{ item.worldbookPick.keep.slice(0, 6).map(k => wbPickKeyLabel(k, item)).join('、') }}{{ item.worldbookPick.keep.length > 6 ? '…' : '' }}
                </template>
              </p>
              <div class="bbs-chat-init-actions">
                <template v-if="item.worldbookPick.applied">
                  <span class="bbs-chat-applied">已应用</span>
                </template>
                <template v-else-if="item.worldbookPick.dismissed">
                  <span class="bbs-chat-wbpick-muted">已忽略</span>
                </template>
                <button v-else type="button" class="bbs-btn bbs-btn-primary bbs-btn-sm" @click="openWbPickModal(item)">
                  勾选并应用
                </button>
              </div>
            </div>

            <div class="bbs-chat-meta">
              <span class="bbs-chat-acts">
                <button type="button" class="bbs-chat-act" title="回到本条顶部" @click="scrollToMessage(item.id, 'top')">
                  <Icon name="chevron" class="is-up" />
                </button>
                <button type="button" class="bbs-chat-act" title="回到本条底部" @click="scrollToMessage(item.id, 'bottom')">
                  <Icon name="chevron" />
                </button>
                <button type="button" class="bbs-chat-act" title="复制" @click="copyItem(item)">
                  <Icon name="copy" />
                </button>
                <button
                  v-if="!item.init"
                  type="button"
                  class="bbs-chat-act"
                  title="编辑"
                  :disabled="chatState.sending"
                  @click="startEdit(item)"
                >
                  <Icon name="edit" />
                </button>
                <button
                  v-if="item.role === 'assistant'"
                  type="button"
                  class="bbs-chat-act"
                  title="重新生成"
                  :disabled="chatState.sending"
                  @click="regenerate(chatState.mode, item.id)"
                >
                  <Icon name="refresh" />
                </button>
                <button
                  type="button"
                  class="bbs-chat-act"
                  title="删除"
                  :disabled="chatState.sending"
                  @click="deleteMessage(chatState.mode, item.id)"
                >
                  <Icon name="trash" />
                </button>
              </span>
            </div>
          </template>
        </div>
      </div>
    </div>

    <div v-if="showJumpTop || showJumpBottom" class="bbs-chat-jump">
      <button v-if="showJumpTop" type="button" class="bbs-chat-jump-btn" title="回顶" aria-label="回顶" @click="scrollToTop">
        <Icon name="chevron" class="is-up" />
      </button>
      <button v-if="showJumpBottom" type="button" class="bbs-chat-jump-btn" title="回底" aria-label="回底" @click="scrollToBottom(true)">
        <Icon name="chevron" />
      </button>
    </div>

    <footer class="bbs-chat-foot">
      <div class="bbs-chat-foot-meta">
        <button
          v-if="chatState.mode === 'init'"
          type="button"
          class="bbs-chat-wb-filter"
          title="选择本次初始化要处理的世界书条目（只影响这条对话）"
          @click="openWbPicker"
        >
          <Icon name="checklist" />
          <span>世界书：{{ wbFilterLabel }}</span>
        </button>
        <button
          type="button"
          class="bbs-chat-wb-filter"
          :class="{ 'is-on': attachCount > 0 }"
          title="上下文附件：把规则、模板或历史轮次的完整内容附在下一次请求里"
          @click="openCtxPanel"
        >
          <Icon name="summary" />
          <span>上下文{{ attachCount ? `：${attachCount} 项` : '' }}</span>
        </button>
        <span class="bbs-chat-foot-tokens" :title="tokenTitle">{{ tokenLabel }}</span>
        <button
          type="button"
          class="bbs-chat-sent-btn"
          title="查看上一轮发送给 AI 的全文"
          aria-label="查看上一轮发送给 AI 的全文"
          @click="openSentViewer"
        >
          <Icon name="eye" />
        </button>
      </div>
      <div class="bbs-chat-foot-row">
        <textarea
          ref="inputEl"
          v-model="draft"
          class="bbs-chat-input"
          :placeholder="currentMode.placeholder"
          rows="1"
          @input="autosize"
          @keydown.enter.exact.prevent="onSend"
        ></textarea>
        <button v-if="chatState.sending" type="button" class="bbs-chat-send is-stop" title="停止生成" @click="stopChat">停止</button>
        <button v-else type="button" class="bbs-chat-send" :disabled="!draft.trim()" title="发送" @click="onSend">发送</button>
      </div>
    </footer>

    <ModalMask :open="sentOpen" @close="sentOpen = false">
      <div class="bbs-modal bbs-sent-modal" role="dialog" aria-modal="true" aria-label="上一轮发送给 AI 的全文">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">上一轮发送给 AI 的全文</span>
          <button class="bbs-sent-close" type="button" title="关闭" @click="sentOpen = false"><Icon name="close" /></button>
        </header>
        <template v-if="lastSent">
          <p class="bbs-modal-hint">{{ sentSummary }}</p>
          <div class="bbs-sent-actions">
            <button class="bbs-mini-btn" type="button" title="展开所有模块的内容" @click="sentSetAll(false)"><Icon name="chevron" class="bbs-fold-ic is-open" />展开</button>
            <button class="bbs-mini-btn" type="button" title="收起所有模块的内容" @click="sentSetAll(true)"><Icon name="chevron" class="bbs-fold-ic is-shut" />收起</button>
          </div>
          <div class="bbs-sent-body">
            <section v-for="(sec, i) in sentSections" :key="i" class="bbs-sent-mod">
              <header class="bbs-sent-mod-head" @click="toggleSentFold(i)">
                <span class="bbs-sent-mod-name">{{ sec.title }}</span>
                <span class="bbs-sent-mod-meta">{{ sec.content.length }} 字</span>
                <button
                  type="button"
                  class="bbs-sent-fold"
                  :title="sentFolded[i] ? '展开内容' : '收起内容'"
                  @click.stop="toggleSentFold(i)"
                >
                  <Icon name="chevron" :class="['bbs-fold-ic', sentFolded[i] ? '' : 'is-open']" />
                </button>
              </header>
              <pre v-show="!sentFolded[i]" class="bbs-sent-content">{{ sec.content }}</pre>
            </section>
          </div>
        </template>
        <p v-else class="bbs-modal-hint">当前会话还没有向 AI 发送过请求。发送一次后,这里会显示那一轮实际发出去的完整内容。</p>
      </div>
    </ModalMask>

    <ModalMask :open="settingsOpen" @close="settingsOpen = false">
      <div class="bbs-modal bbs-chat-settings-modal" role="dialog" aria-modal="true" aria-label="对话设置">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">对话设置</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="settingsOpen = false"><Icon name="close" /></button>
        </header>

        <div class="bbs-chat-setting-row">
          <span class="bbs-field-label">对话渠道</span>
          <BbsSelect v-model="apiSettings.assignments.chat" :options="channelOptions" class="bbs-assign-select" aria-label="对话使用的渠道" />
        </div>
        <p class="bbs-chat-setting-sub">
          {{ stApiState.active ? '留空自动用 ST-API 首条渠道；选「跟随主 API」则用主 API' : '留空跟随主 API' }}
        </p>

        <div class="bbs-chat-setting-section">
          <div class="bbs-chat-setting-title">权限</div>
          <div class="bbs-chat-switch-row">
            <div class="bbs-chat-switch-text">
              <span class="bbs-chat-switch-label">初始化防剧透</span>
              <span class="bbs-chat-switch-hint">不透露未公开剧情;折叠字段与改写内容</span>
            </div>
            <BbsSwitch v-model="apiSettings.chatSpoilerGuard" aria-label="初始化防剧透" />
          </div>
          <div class="bbs-chat-switch-row">
            <div class="bbs-chat-switch-text">
              <span class="bbs-chat-switch-label">允许助手修改设置</span>
              <span class="bbs-chat-switch-hint">助手可提出设置修改,确认后生效</span>
            </div>
            <BbsSwitch v-model="apiSettings.chatAllowSettingsEdit" aria-label="允许助手修改设置" />
          </div>
          <div class="bbs-chat-switch-row">
            <div class="bbs-chat-switch-text">
              <span class="bbs-chat-switch-label">允许助手调整世界书范围</span>
              <span class="bbs-chat-switch-hint">助手可在回复末尾建议本会话保留的条目,自动应用</span>
            </div>
            <BbsSwitch v-model="apiSettings.chatAutoPickWorldbook" aria-label="允许助手调整世界书范围" />
          </div>
        </div>

        <div class="bbs-chat-setting-section">
          <div class="bbs-chat-setting-title">补充提示词 <span class="bbs-chat-setting-sub">三种模式共用，留空不生效</span></div>
          <label class="bbs-chat-setting-field">
            <textarea
              v-model="apiSettings.chatExtraPrompt"
              class="bbs-chat-prompt"
              rows="3"
              placeholder="随手写点固定要求，比如：回答尽量简短、不要用表格、每次先给结论……"
            ></textarea>
          </label>
        </div>

        <div class="bbs-chat-setting-section">
          <div class="bbs-chat-setting-title">模式提示词 <span class="bbs-chat-setting-sub">留空用内置</span></div>
          <label class="bbs-chat-setting-field">
            <span class="bbs-field-label bbs-chat-prompt-label">自由对话<button type="button" class="bbs-chat-act" title="复制提示词" @click.prevent.stop="copyPrompt('free')"><Icon name="copy" /></button></span>
            <textarea v-model="apiSettings.chatPrompts.free" class="bbs-chat-prompt" rows="3" :placeholder="DEFAULT_CHAT_PROMPTS.free"></textarea>
          </label>
          <label class="bbs-chat-setting-field">
            <span class="bbs-field-label bbs-chat-prompt-label">纠正变量<button type="button" class="bbs-chat-act" title="复制提示词" @click.prevent.stop="copyPrompt('correct')"><Icon name="copy" /></button></span>
            <textarea v-model="apiSettings.chatPrompts.correct" class="bbs-chat-prompt" rows="5" :placeholder="DEFAULT_CHAT_PROMPTS.correct"></textarea>
          </label>
          <label class="bbs-chat-setting-field">
            <span class="bbs-field-label bbs-chat-prompt-label">初始化<button type="button" class="bbs-chat-act" title="复制提示词" @click.prevent.stop="copyPrompt('init')"><Icon name="copy" /></button></span>
            <textarea v-model="apiSettings.chatPrompts.init" class="bbs-chat-prompt" rows="6" :placeholder="DEFAULT_CHAT_PROMPTS.init"></textarea>
          </label>
        </div>

        <footer class="bbs-modal-foot">
          <button class="bbs-btn bbs-btn-primary" type="button" @click="settingsOpen = false">完成</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="ctxOpen" @close="closeCtxPanel">
      <div class="bbs-modal bbs-chat-wb-modal" role="dialog" aria-modal="true" aria-label="上下文附件">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">上下文附件</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="closeCtxPanel"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">勾选的内容会作为【用户附加的完整资料】随下一次请求一起发给 AI；只对本会话生效，可随时取消。</p>
        <div class="bbs-chat-ctx-scroll">
          <div class="bbs-chat-setting-title">当前资料</div>
          <label v-for="o in ATTACH_OPTIONS" :key="o.key" class="bbs-chat-attach-row">
            <input
              type="checkbox"
              :checked="ctxCurrentOn(o.key)"
              @change="toggleCtxCurrent(o.key, ($event.target as HTMLInputElement).checked)"
            />
            <span class="bbs-chat-attach-text">
              <span class="bbs-chat-attach-label">{{ o.label }}</span>
              <span class="bbs-chat-attach-hint">{{ o.hint }}</span>
            </span>
          </label>
          <template v-if="ctxInitItems.length">
            <div class="bbs-chat-setting-title bbs-chat-ctx-gap">历史轮次完整结果</div>
            <div v-for="it in ctxInitItems" :key="it.item.id" class="bbs-chat-ctx-round">
              <div class="bbs-chat-ctx-round-head">
                <div class="bbs-chat-ctx-round-title">第 {{ it.round }} 轮模型 · 初始化结果</div>
                <label class="bbs-chat-ctx-all">
                  <input type="checkbox" :checked="ctxRoundAllOn(it.item)" @change="toggleCtxRoundAll(it.item)" />
                  <span>整轮</span>
                </label>
              </div>
              <label v-if="it.item.init?.rule.trim()" class="bbs-chat-attach-row bbs-chat-ctx-block">
                <input type="checkbox" :checked="isCarried(it.item, 'rule')" @change="toggleCarry(it.item, 'rule')" />
                <span class="bbs-chat-attach-text"><span class="bbs-chat-attach-label">变量规则</span></span>
              </label>
              <label v-if="it.item.init?.vars" class="bbs-chat-attach-row bbs-chat-ctx-block">
                <input type="checkbox" :checked="isCarried(it.item, 'vars')" @change="toggleCarry(it.item, 'vars')" />
                <span class="bbs-chat-attach-text"><span class="bbs-chat-attach-label">自定义变量模板</span></span>
              </label>
              <template v-if="it.item.init?.fields.length">
                <label class="bbs-chat-attach-row bbs-chat-ctx-block">
                  <input
                    type="checkbox"
                    :checked="ctxGroupAllOn(it.item, ctxFieldKeysOf(it.item))"
                    @change="toggleCtxGroup(it.item, ctxFieldKeysOf(it.item))"
                  />
                  <span class="bbs-chat-attach-text">
                    <span class="bbs-chat-attach-label">字段表（{{ it.item.init.fields.length }} 项，整表）</span>
                  </span>
                </label>
                <details class="bbs-chat-ctx-sub">
                  <summary>展开单字段勾选</summary>
                  <label v-for="(f, fi) in it.item.init.fields" :key="fi" class="bbs-chat-attach-row bbs-chat-ctx-block">
                    <input
                      type="checkbox"
                      :checked="isCarried(it.item, `field:${fi}`)"
                      @change="toggleCarry(it.item, `field:${fi}`)"
                    />
                    <span class="bbs-chat-attach-text"><span class="bbs-chat-attach-label">{{ f.path }}</span></span>
                  </label>
                </details>
              </template>
              <template v-if="it.item.init?.worldbookEdits.length">
                <label class="bbs-chat-attach-row bbs-chat-ctx-block">
                  <input
                    type="checkbox"
                    :checked="ctxGroupAllOn(it.item, ctxWbKeysOf(it.item))"
                    @change="toggleCtxGroup(it.item, ctxWbKeysOf(it.item))"
                  />
                  <span class="bbs-chat-attach-text">
                    <span class="bbs-chat-attach-label">世界书改写（{{ it.item.init.worldbookEdits.length }} 条，整组）</span>
                  </span>
                </label>
                <label
                  v-for="(e, ei) in it.item.init.worldbookEdits"
                  :key="ei"
                  class="bbs-chat-attach-row bbs-chat-ctx-block bbs-chat-ctx-indent"
                >
                  <input
                    type="checkbox"
                    :checked="isCarried(it.item, `wb:${ei}`)"
                    @change="toggleCarry(it.item, `wb:${ei}`)"
                  />
                  <span class="bbs-chat-attach-text">
                    <span class="bbs-chat-attach-label">{{ e.world }} › {{ e.entry }}</span>
                  </span>
                </label>
              </template>
            </div>
          </template>
        </div>
        <details class="bbs-chat-attach-preview">
          <summary>已附加内容预览（完整）</summary>
          <pre class="bbs-chat-code">{{ ctxPreviewLoading ? '读取中…' : ctxPreview || '（未附加任何内容）' }}</pre>
        </details>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn bbs-btn-primary" type="button" @click="closeCtxPanel">完成</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="wbPickerOpen" @close="closeWbPicker">
      <div class="bbs-modal bbs-chat-wb-modal" role="dialog" aria-modal="true" aria-label="世界书条目">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">世界书条目</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="closeWbPicker"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">只对本条对话生效；换会话或换聊天互不影响。</p>
        <div class="bbs-chat-wb-tools">
          <div class="bbs-chat-wb-search">
            <Icon name="search" />
            <input v-model="wbSearch" class="bbs-input" type="search" placeholder="搜索世界书 / 条目 / 内容" />
          </div>
          <button type="button" class="bbs-btn bbs-btn-sm" @click="setAllWbDraft(true)">全选</button>
          <button type="button" class="bbs-btn bbs-btn-sm" @click="setAllWbDraft(false)">清空</button>
        </div>
        <p class="bbs-chat-wb-stats">
          已选 {{ wbDraftStats.selCount }} / {{ wbDraftStats.total }} 条 · 约 {{ wbDraftStats.sel }} tokens（全部约 {{ wbDraftStats.all }} tokens）
        </p>
        <div class="bbs-chat-wb-list">
          <div v-if="wbLoading" class="bbs-chat-wb-empty">读取中…</div>
          <div v-else-if="!wbEntries.length" class="bbs-chat-wb-empty">当前角色没有绑定可读的世界书条目。</div>
          <template v-else>
            <div v-for="g in wbGrouped" :key="g.world" class="bbs-chat-wb-group">
              <div class="bbs-chat-wb-world">{{ g.world }}</div>
              <label v-for="e in g.entries" :key="e.world + '::' + e.name" class="bbs-chat-wb-row">
                <input
                  type="checkbox"
                  :checked="wbDraftIsOn(e)"
                  @change="toggleWbDraft(e, ($event.target as HTMLInputElement).checked)"
                />
                <span class="bbs-chat-wb-name">{{ e.name }}</span>
                <span v-if="!e.enabled" class="bbs-chat-tag">禁用</span>
                <span class="bbs-chat-wb-tok">≈{{ estTokens(e.content) }}</span>
              </label>
            </div>
          </template>
        </div>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="closeWbPicker">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="saveWbPicker">保存</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="!!wbPickModalItem" @close="closeWbPickModal">
      <div class="bbs-modal bbs-chat-confirm-modal" role="dialog" aria-modal="true" aria-label="AI 建议调整世界书范围">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">AI 建议调整世界书范围</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="closeWbPickModal"><Icon name="close" /></button>
        </header>
        <template v-if="wbPickModalItem?.worldbookPick">
          <p class="bbs-modal-hint">只影响本会话之后发送的内容，不会修改世界书本身。勾选要保留的条目：</p>
          <p v-if="wbPickModalItem.worldbookPick.reason" class="bbs-chat-wbpick-reason">{{ wbPickModalItem.worldbookPick.reason }}</p>
          <p v-if="wbPickModalItem.worldbookPick.keep === 'all'" class="bbs-chat-wbpick-sum">
            AI 建议恢复本会话的全部世界书条目（取消筛选）。
          </p>
          <ul v-else class="bbs-chat-wbpick-list">
            <li v-for="k in wbPickModalItem.worldbookPick.keep" :key="k">
              <label class="bbs-chat-wb-row">
                <input
                  type="checkbox"
                  :checked="wbPickDraft[k] !== false"
                  @change="wbPickDraft[k] = ($event.target as HTMLInputElement).checked"
                />
                <span class="bbs-chat-wb-name">{{ wbPickKeyLabel(k, wbPickModalItem) }}</span>
              </label>
            </li>
          </ul>
        </template>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="closeWbPickModal">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="confirmWbPick">应用勾选</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="!!correctionConfirmId" @close="closeCorrectionConfirm">
      <div class="bbs-modal bbs-chat-confirm-modal" role="dialog" aria-modal="true" aria-label="覆盖变量">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">覆盖变量</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="closeCorrectionConfirm"><Icon name="close" /></button>
        </header>
        <template v-if="correctionConfirmItem?.proposal">
          <p class="bbs-modal-hint">将覆盖第 {{ correctionConfirmItem.proposal.floor + 1 }} 楼的变量命令,原命令会被替换。</p>
          <div class="bbs-chat-diff-legend">
            <span class="bbs-diff-del">红色:原命令中删掉的部分</span>
            <span class="bbs-diff-add">绿色:新命令新增的部分</span>
          </div>
          <div
            class="bbs-chat-diff"
            v-html="renderDiffHtml(correctionConfirmItem.proposal.oldCommand || '', correctionConfirmItem.proposal.command)"
          ></div>
        </template>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="closeCorrectionConfirm">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="confirmApplyCorrection">确认覆盖</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="!!worldbookConfirmItem" @close="closeWorldbookConfirm">
      <div class="bbs-modal bbs-chat-confirm-modal" role="dialog" aria-modal="true" aria-label="写回世界书">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">写回世界书</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="closeWorldbookConfirm"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">将写回以下 {{ worldbookConfirmEdits.length }} 条;原条目会先备份,可撤回。</p>
        <p v-if="worldbookConfirmDeletes" class="bbs-chat-del-warn">其中 {{ worldbookConfirmDeletes }} 条是「删除」:会从世界书里移除整条(不是禁用),撤回时才会补回。</p>
        <ul class="bbs-chat-wb-confirm-list">
          <li v-for="(e, i) in worldbookConfirmEdits" :key="i">
            <span class="bbs-chat-field-path">{{ e.world }} › {{ e.entry }}</span>
            <span class="bbs-chat-tag" :class="`is-${e.action}`">
              {{ e.action === 'disable' ? '禁用' : e.action === 'delete' ? '删除' : '改写' }}
            </span>
          </li>
        </ul>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="closeWorldbookConfirm">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="confirmApplyWorldbook">确认写回</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="deleteConfirmOpen" @close="deleteConfirmOpen = false">
      <div class="bbs-modal bbs-chat-confirm-modal" role="dialog" aria-modal="true" aria-label="删除当前会话">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">删除当前会话</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="deleteConfirmOpen = false"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">删除后这条会话的聊天记录不可恢复。</p>
        <label class="bbs-chat-del-undo">
          <input v-model="undoOnDelete" type="checkbox" />
          <span>
            同时撤回本对话中的所有修改
            <span class="bbs-chat-del-undo-sub">世界书写回、MVU 规则、自定义变量、纠正的变量命令、已应用的设置修改</span>
          </span>
        </label>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="deleteConfirmOpen = false">取消</button>
          <button class="bbs-btn bbs-btn-danger" type="button" @click="onDeleteSession">
            <Icon name="trash" /> {{ undoOnDelete ? '删除并撤回修改' : '删除' }}
          </button>
        </footer>
      </div>
    </ModalMask>
  </section>
</template>

<style scoped>
.bbs-chat {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bbs-bg);
}

/* —— 顶栏:模式切换 + 工具 —— */
.bbs-chat-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--bbs-line);
}
.bbs-chat-tokens {
  flex: none;
  font-size: 11px;
  color: var(--bbs-ink-muted);
  white-space: nowrap;
  padding: 0 2px;
}
.bbs-chat-head-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
  justify-content: flex-end;
}
.bbs-chat-session-select {
  flex: 0 1 190px;
  min-width: 64px;
  max-width: 220px;
}
.bbs-chat-head-right .bbs-chat-tool {
  flex: none;
  width: 28px;
  height: 28px;
  font-size: 15px;
}
.bbs-chat-modes {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.bbs-chat-modes::-webkit-scrollbar {
  display: none;
}
.bbs-chat-mode {
  flex: 0 0 auto;
  padding: 5px 11px;
  border: 1px solid transparent;
  border-radius: var(--bbs-radius-pill);
  background: transparent;
  color: var(--bbs-ink-soft);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--bbs-dur) var(--bbs-ease), color var(--bbs-dur) var(--bbs-ease);
}
.bbs-chat-mode:hover {
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
}
.bbs-chat-mode.is-on {
  background: var(--bbs-accent);
  color: var(--bbs-accent-ink);
}
.bbs-chat-tools {
  flex: 0 0 auto;
  display: flex;
  gap: 4px;
}
.bbs-chat-tool {
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--bbs-radius-sm);
  background: transparent;
  color: var(--bbs-ink-soft);
  cursor: pointer;
  font-size: 16px;
  transition: background var(--bbs-dur) var(--bbs-ease), color var(--bbs-dur) var(--bbs-ease);
}
.bbs-chat-tool:hover:not(:disabled) {
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
}
.bbs-chat-tool:disabled {
  opacity: 0.35;
  cursor: default;
}

/* —— 消息区:撑满左右 —— */
.bbs-chat-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 0 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bbs-chat-empty {
  margin: auto;
  max-width: 320px;
  text-align: center;
  color: var(--bbs-ink-soft);
  padding: 24px 12px;
}
.bbs-chat-empty-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--bbs-ink);
  margin-bottom: 6px;
}
.bbs-chat-empty-desc {
  margin: 0 0 14px;
  font-size: 13px;
  line-height: 1.7;
}

.bbs-chat-row {
  display: flex;
  width: 100%;
}
.bbs-chat-row.user {
  justify-content: flex-end;
}
.bbs-chat-row.assistant {
  justify-content: flex-start;
}
/* 对话气泡:占满 100% 宽度的整条色块,保留圆角与双色;气泡内文字左对齐 */
.bbs-chat-bubble {
  width: 100%;
  max-width: none;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--bbs-line);
  border-radius: 14px;
  background: var(--bbs-surface);
  color: var(--bbs-ink);
  text-align: left;
}
.bbs-chat-row.user .bbs-chat-bubble {
  background: var(--bbs-accent);
  border-color: transparent;
  color: var(--bbs-accent-ink);
}
.bbs-chat-row.user .bbs-chat-edit {
  text-align: left;
}
.bbs-chat-bubble.is-error {
  border-color: var(--bbs-danger);
}
.bbs-chat-bubble.is-stopped {
  opacity: 0.85;
}
.bbs-chat-bubble.is-editing,
.bbs-chat-row.user .bbs-chat-bubble.is-editing {
  width: 100%;
  max-width: none;
  background: var(--bbs-surface);
  border-color: var(--bbs-line-strong);
  color: var(--bbs-ink);
  border-radius: 14px;
}
.bbs-chat-text {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
  font-size: 14px;
}
.bbs-chat-cursor {
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: -0.15em;
  background: currentColor;
  animation: bbs-chat-blink 1s steps(2, start) infinite;
}
@keyframes bbs-chat-blink {
  to {
    visibility: hidden;
  }
}

/* —— 消息底部:时间 + 操作 —— */
.bbs-chat-meta {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
  font-size: 11px;
  opacity: 0.72;
}
.bbs-chat-acts {
  display: inline-flex;
  gap: 2px;
}
.bbs-chat-act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 13px;
  opacity: 0.7;
}
.bbs-chat-act:hover:not(:disabled) {
  opacity: 1;
  background: rgba(127, 127, 127, 0.16);
}
.bbs-chat-act:disabled {
  opacity: 0.3;
  cursor: default;
}

/* —— 编辑框 —— */
.bbs-chat-edit {
  display: block;
  width: 100%;
  min-width: 0;
  max-height: 420px;
  box-sizing: border-box;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  color: var(--bbs-ink);
  font-family: inherit;
  font-size: 14px;
  line-height: 1.6;
  padding: 7px 9px;
  resize: none;
  overflow-y: auto;
}
.bbs-chat-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}

/* —— 代码/命令块 —— */
.bbs-chat-code {
  margin: 6px 0 0;
  padding: 8px 10px;
  max-height: 260px;
  overflow: auto;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  font-family: var(--bbs-font-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
}
.bbs-chat-proposal-title,
.bbs-chat-init-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
}
.bbs-chat-proposal-actions,
.bbs-chat-init-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}
.bbs-chat-applied {
  font-size: 12px;
  color: var(--bbs-accent);
}
.bbs-chat :deep(.bbs-btn-sm),
.bbs-chat .bbs-btn-sm {
  padding: 5px 11px;
  font-size: 12.5px;
  line-height: 1.4;
}
.bbs-chat-discard:hover:not(:disabled) {
  border-color: var(--bbs-danger);
  color: var(--bbs-danger);
}
.bbs-chat-explanation {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--bbs-ink-soft);
  white-space: pre-wrap;
  word-break: break-word;
}
.bbs-chat-reasoning {
  margin: 0 0 8px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  font-size: 12px;
}
.bbs-chat-reasoning-summary {
  padding: 5px 8px;
  cursor: pointer;
  color: var(--bbs-ink-soft);
  user-select: none;
  list-style: none;
}
.bbs-chat-reasoning-summary::-webkit-details-marker {
  display: none;
}
.bbs-chat-reasoning-summary::before {
  content: '▸';
  display: inline-block;
  margin-right: 6px;
  transition: transform var(--bbs-dur) var(--bbs-ease);
}
.bbs-chat-reasoning[open] .bbs-chat-reasoning-summary::before {
  transform: rotate(90deg);
}
.bbs-chat-reasoning-body {
  padding: 0 8px 8px;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--bbs-ink-soft);
  line-height: 1.55;
}
.bbs-chat-init {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 240px;
}
.bbs-chat-init-block {
  display: flex;
  flex-direction: column;
}
.bbs-chat-prompt-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.bbs-chat-init-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 10px;
  border-left: 3px solid var(--bbs-accent);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--bbs-ink);
  word-break: break-word;
}
.bbs-chat-init-progress-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.bbs-chat-init-progress-label {
  flex: none;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--bbs-accent);
}
.bbs-chat-fields,
.bbs-chat-overlaps {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
  line-height: 1.55;
}
.bbs-chat-field-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.bbs-chat-field-head .bbs-chat-carry {
  margin-left: auto;
}
.bbs-chat-field-path {
  font-family: var(--bbs-font-mono);
  font-size: 12px;
  color: var(--bbs-ink);
}
.bbs-chat-tag {
  flex: 0 0 auto;
  font-size: 10.5px;
  line-height: 1.5;
  padding: 0 5px;
  border-radius: var(--bbs-radius-pill);
  border: 1px solid var(--bbs-accent);
  color: var(--bbs-accent);
  white-space: nowrap;
}
.bbs-chat-field-meaning {
  color: var(--bbs-ink-soft);
  font-size: 12.5px;
}
.bbs-chat-init-note {
  margin: 0;
  font-size: 12.5px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-wb-edit {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-wb-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.bbs-chat-wb-head input[type='checkbox'] {
  flex: none;
  margin: 0;
}
.bbs-chat-wb-old {
  margin-top: 6px;
  font-size: 12px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-wb-old summary {
  cursor: pointer;
  user-select: none;
}
.bbs-chat-wb-new {
  margin-top: 6px;
}
.bbs-chat-wb-label,
.bbs-chat-diff-label {
  font-size: 12px;
  color: var(--bbs-ink-soft);
  margin-top: 4px;
}

/* —— 底部输入 —— */
.bbs-chat-foot {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  padding: 8px 10px;
  border-top: 1px solid var(--bbs-line);
  background: var(--bbs-surface);
}
.bbs-chat-foot-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.bbs-chat-foot-tokens {
  display: none;
  font-size: 10.5px;
  line-height: 1.2;
  color: var(--bbs-ink-muted);
  white-space: nowrap;
}
.bbs-chat-wb-filter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--bbs-ink-muted);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
}
.bbs-chat-wb-filter:hover,
.bbs-chat-wb-filter.is-on {
  color: var(--bbs-accent);
}
.bbs-chat-attach-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bbs-chat-attach-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 7px 9px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  cursor: pointer;
}
.bbs-chat-attach-row input[type='checkbox'] {
  margin-top: 2px;
}
.bbs-chat-attach-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.bbs-chat-attach-label {
  font-size: 13px;
  color: var(--bbs-ink);
}
.bbs-chat-attach-hint {
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
  line-height: 1.45;
}
.bbs-chat-ctx-scroll {
  max-height: 46vh;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
}
.bbs-chat-ctx-gap {
  margin-top: 6px;
}
.bbs-chat-ctx-round {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-ctx-round-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bbs-chat-ctx-all {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--bbs-ink-soft);
  cursor: pointer;
  white-space: nowrap;
}
.bbs-chat-ctx-all input[type='checkbox'] {
  width: 14px;
  height: 14px;
}
.bbs-chat-ctx-sub {
  margin: 0;
  padding: 0 0 0 6px;
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
}
.bbs-chat-ctx-sub summary {
  cursor: pointer;
  user-select: none;
  padding: 2px 0;
}
.bbs-chat-ctx-indent {
  margin-left: 16px;
}
.bbs-chat-ctx-round-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
}
.bbs-chat-ctx-block {
  padding: 4px 6px;
  background: var(--bbs-surface);
}
.bbs-chat-attach-preview {
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  padding: 6px 8px;
  font-size: 12.5px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-attach-preview > summary {
  cursor: pointer;
  user-select: none;
}
.bbs-chat-attach-preview .bbs-chat-code {
  max-height: 34vh;
  overflow: auto;
  margin: 6px 0 0;
}
.bbs-chat-wb-filter .bbs-icon {
  font-size: 12px;
}
.bbs-chat-foot-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  min-width: 0;
}
.bbs-chat-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 38px;
  max-height: 160px;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  font-family: inherit;
  font-size: 14px;
  line-height: 1.5;
  resize: none;
  outline: none;
}
.bbs-chat-input:focus {
  border-color: var(--bbs-accent);
}
.bbs-chat-send {
  flex: none;
  height: 38px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--bbs-radius);
  background: var(--bbs-accent);
  color: var(--bbs-accent-ink);
  font-family: inherit;
  font-size: 14px;
  cursor: pointer;
  white-space: nowrap;
}
.bbs-chat-send:disabled {
  opacity: 0.45;
  cursor: default;
}
.bbs-chat-send.is-stop {
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  border: 1px solid var(--bbs-line);
}

/* —— 设置弹窗 —— */
.bbs-chat-settings-modal {
  gap: 10px;
}
.bbs-chat-setting-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
}
.bbs-chat-setting-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
}
.bbs-chat-setting-sub {
  font-weight: 400;
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
  margin: 0;
}
.bbs-chat-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-switch-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.bbs-chat-switch-label {
  font-size: 13px;
  color: var(--bbs-ink);
}
.bbs-chat-switch-hint {
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
}
.bbs-chat-settings-proposal {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-settings-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
  margin-bottom: 4px;
}
.bbs-chat-settings-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12.5px;
}
.bbs-chat-settings-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.bbs-chat-setting-name {
  color: var(--bbs-ink);
}
.bbs-chat-setting-change {
  color: var(--bbs-ink-soft);
  font-family: var(--bbs-font-mono);
  font-size: 12px;
}
.bbs-chat-setting-reason {
  color: var(--bbs-ink-muted);
  font-size: 11.5px;
}
.bbs-chat-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 10px 0 6px;
}
.bbs-chat-setting-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 10px;
}
.bbs-chat-prompt {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.55;
  resize: vertical;
}

.bbs-chat-jump {
  position: absolute;
  right: 12px;
  bottom: 64px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 3;
}
.bbs-chat-jump-btn {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid var(--bbs-line-strong);
  border-radius: 999px;
  background: var(--bbs-surface);
  color: var(--bbs-ink-soft);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  cursor: pointer;
  font-size: 16px;
}
.bbs-chat-jump-btn:hover {
  color: var(--bbs-accent);
  border-color: var(--bbs-accent);
}
.bbs-chat-jump-btn .is-up,
.bbs-chat-act .is-up {
  transform: rotate(180deg);
}

/* —— Markdown 渲染 —— */
.bbs-chat-md :deep(p) {
  margin: 0 0 8px;
}
.bbs-chat-md :deep(p:last-child) {
  margin-bottom: 0;
}
.bbs-chat-md :deep(h1),
.bbs-chat-md :deep(h2),
.bbs-chat-md :deep(h3),
.bbs-chat-md :deep(h4) {
  margin: 10px 0 6px;
  line-height: 1.4;
  color: var(--bbs-ink);
}
.bbs-chat-md :deep(h1) { font-size: 1.25em; }
.bbs-chat-md :deep(h2) { font-size: 1.15em; }
.bbs-chat-md :deep(h3) { font-size: 1.05em; }
.bbs-chat-md :deep(h4) { font-size: 1em; }
.bbs-chat-md :deep(ul),
.bbs-chat-md :deep(ol) {
  margin: 4px 0 8px;
  padding-left: 20px;
}
.bbs-chat-md :deep(li) {
  margin: 2px 0;
}
.bbs-chat-md :deep(code) {
  padding: 1px 4px;
  border-radius: 4px;
  background: rgba(127, 127, 127, 0.16);
  font-family: var(--bbs-font-mono);
  font-size: 0.92em;
}
.bbs-chat-md :deep(pre) {
  margin: 8px 0;
  padding: 8px 10px;
  max-height: 280px;
  overflow: auto;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
}
.bbs-chat-md :deep(pre code) {
  padding: 0;
  background: transparent;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
}
.bbs-chat-md :deep(blockquote) {
  margin: 6px 0;
  padding: 2px 0 2px 10px;
  border-left: 3px solid var(--bbs-line-strong);
  color: var(--bbs-ink-soft);
}
.bbs-chat-md :deep(a) {
  color: var(--bbs-accent);
  text-decoration: underline;
  word-break: break-all;
}
.bbs-chat-md :deep(hr) {
  margin: 10px 0;
  border: 0;
  border-top: 1px solid var(--bbs-line);
}
.bbs-chat-md :deep(table) {
  width: 100%;
  margin: 8px 0;
  border-collapse: collapse;
  font-size: 12.5px;
}
.bbs-chat-md :deep(th),
.bbs-chat-md :deep(td) {
  padding: 4px 6px;
  border: 1px solid var(--bbs-line);
  text-align: left;
}
.bbs-chat-md :deep(th) {
  background: var(--bbs-surface-2);
}
.bbs-chat-init-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bbs-chat-init-head-acts {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.bbs-chat-carry {
  flex: none;
  padding: 1px 7px;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-pill);
  background: transparent;
  color: var(--bbs-ink-muted);
  font-family: inherit;
  font-size: 10.5px;
  line-height: 1.6;
  white-space: nowrap;
  cursor: pointer;
}
.bbs-chat-carry:hover {
  color: var(--bbs-accent);
  border-color: var(--bbs-accent);
}
.bbs-chat-carry.is-on {
  color: var(--bbs-accent);
  border-color: var(--bbs-accent);
  background: var(--bbs-accent-soft);
}
.bbs-chat-wbpick-reason {
  margin: 0;
  font-size: 12px;
  color: var(--bbs-ink-soft);
  line-height: 1.5;
}
.bbs-chat-wbpick-sum {
  margin: 0;
  font-size: 12.5px;
  color: var(--bbs-ink);
  line-height: 1.5;
  word-break: break-word;
}
.bbs-chat-wbpick-list {
  margin: 0;
  padding: 6px 8px;
  list-style: none;
  max-height: 40vh;
  overflow: auto;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-wbpick-muted {
  font-size: 12px;
  color: var(--bbs-ink-muted);
}
.bbs-chat-del-warn {
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--bbs-danger);
  border-radius: var(--bbs-radius-sm);
  color: var(--bbs-danger);
  font-size: 12px;
  line-height: 1.5;
}
.bbs-chat-del-undo {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  font-size: 13px;
  color: var(--bbs-ink);
  cursor: pointer;
}
.bbs-chat-del-undo input[type='checkbox'] {
  margin-top: 2px;
}
.bbs-chat-del-undo-sub {
  display: block;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
  line-height: 1.5;
}
.bbs-chat-carry-hint {
  flex: none;
  font-size: 10.5px;
  color: var(--bbs-accent);
  white-space: nowrap;
}
.bbs-chat-init-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
}
.bbs-chat-init-textarea,
.bbs-chat-init-input,
.bbs-chat-init-select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  color: var(--bbs-ink);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.55;
}
.bbs-chat-init-textarea {
  resize: vertical;
  font-family: var(--bbs-font-mono);
}
.bbs-chat-wb-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  cursor: pointer;
}
.bbs-chat-wb-check input[type='checkbox'] {
  flex: none;
  margin: 0;
}
.bbs-chat-tag.is-delete {
  border-color: var(--bbs-danger);
  color: var(--bbs-danger);
}
.bbs-chat-diff-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 4px 0 2px;
  font-size: 11.5px;
}
.bbs-diff-del {
  color: oklch(0.48 0.13 25);
}
.bbs-diff-add {
  color: oklch(0.44 0.11 150);
}
.bbs-chat-diff {
  margin-top: 6px;
  max-height: 320px;
  overflow: auto;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  font-family: var(--bbs-font-mono);
  font-size: 12px;
  line-height: 1.5;
}
.bbs-chat-diff :deep(.bbs-diff-line) {
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
}
.bbs-chat-diff :deep(.bbs-diff-same) {
  color: var(--bbs-ink-soft);
}
.bbs-chat-diff :deep(.bbs-diff-del) {
  background: oklch(0.7 0.15 25 / 0.18);
  color: oklch(0.45 0.13 25);
  border-left: 2px solid oklch(0.62 0.14 25 / 0.55);
}
.bbs-chat-diff :deep(.bbs-diff-add) {
  background: oklch(0.7 0.13 150 / 0.18);
  color: oklch(0.4 0.11 150);
  border-left: 2px solid oklch(0.6 0.12 150 / 0.55);
}
.bbs-chat-spoiler {
  margin-top: 4px;
  border: 1px dashed var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  padding: 4px 8px;
  font-size: 12.5px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-spoiler > summary {
  cursor: pointer;
  user-select: none;
}
.bbs-chat-spoiler-toggle {
  justify-content: space-between;
  margin: 6px 0 0;
}
.bbs-chat-confirm-modal {
  max-width: 420px;
}
.bbs-chat-wb-modal {
  max-width: 520px;
  gap: 8px;
}
.bbs-chat-wb-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bbs-chat-wb-search {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 0 8px;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  color: var(--bbs-ink-muted);
}
.bbs-chat-wb-search .bbs-input {
  border: 0;
  padding-left: 0;
  background: transparent;
}
.bbs-chat-wb-stats {
  margin: 0;
  font-size: 11.5px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-wb-list {
  max-height: 46vh;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}
.bbs-chat-wb-empty {
  padding: 16px 8px;
  text-align: center;
  font-size: 12.5px;
  color: var(--bbs-ink-soft);
}
.bbs-chat-wb-world {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
  margin: 2px 0 4px;
}
.bbs-chat-wb-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 2px;
  font-size: 12.5px;
  cursor: pointer;
}
.bbs-chat-wb-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--bbs-ink);
}
.bbs-chat-wb-tok {
  flex: none;
  font-size: 11px;
  color: var(--bbs-ink-muted);
}
.bbs-chat-wb-tokens {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--bbs-accent);
}
.bbs-chat-wb-confirm-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 220px;
  overflow: auto;
  font-size: 12.5px;
}
.bbs-chat-wb-confirm-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
}

@media (max-width: 640px) {
  .bbs-chat-bubble {
    max-width: none;
    padding: 9px 10px;
  }
  .bbs-chat-list {
    padding: 10px 0 8px;
  }
  .bbs-chat-head {
    padding: 5px 6px;
    gap: 4px;
  }
  .bbs-chat-modes {
    gap: 2px;
  }
  .bbs-chat-mode {
    padding: 3px 6px;
    font-size: 11.5px;
  }
  /* 窄屏把 token 移到输入框上方,顶栏空间留给会话下拉 */
  .bbs-chat-head .bbs-chat-tokens {
    display: none;
  }
  .bbs-chat-foot-tokens {
    display: inline;
  }
  .bbs-chat-head-right {
    gap: 2px;
    flex: 1 1 0;
  }
  .bbs-chat-session-select {
    flex: 1 1 0;
    min-width: 72px;
    max-width: none;
  }
  .bbs-chat-head-right .bbs-chat-tool {
    width: 24px;
    height: 24px;
    font-size: 13px;
  }
  .bbs-chat-jump {
    right: 8px;
    bottom: 58px;
  }
  .bbs-chat-foot {
    padding: 4px 8px 6px;
    gap: 2px;
  }
}

/* —— 上一轮发送给 AI 的全文 —— */
.bbs-chat-sent-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--bbs-ink-muted);
  cursor: pointer;
}
.bbs-chat-sent-btn:hover {
  color: var(--bbs-accent);
  background: var(--bbs-surface-2);
}
.bbs-sent-modal {
  width: min(680px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}
.bbs-sent-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
  margin: 4px 0 6px;
}
.bbs-sent-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 2px;
}
.bbs-sent-mod {
  flex: none;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface-2);
  overflow: hidden;
}
.bbs-sent-mod-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 9px;
  background: var(--bbs-surface);
  border-bottom: 1px solid var(--bbs-line);
  cursor: pointer;
}
.bbs-sent-mod-name {
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bbs-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbs-sent-mod-meta {
  flex: none;
  margin-left: auto;
  font-size: 11px;
  color: var(--bbs-ink-muted);
  white-space: nowrap;
}
.bbs-sent-fold {
  flex: none;
  padding: 2px 6px;
  border: 1px solid var(--bbs-line);
  border-radius: 999px;
  background: transparent;
  color: var(--bbs-ink-muted);
  font-family: inherit;
  font-size: 11px;
  line-height: 1.4;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}
.bbs-sent-fold:hover {
  color: var(--bbs-accent);
  border-color: var(--bbs-accent);
}
.bbs-sent-content {
  margin: 0;
  padding: 8px 10px;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.55;
  color: var(--bbs-ink);
}
/* —— 查看器:精致的关闭按钮与折叠箭头 —— */
.bbs-sent-close {
  flex: none;
  width: 26px;
  height: 26px;
  border: 1px solid var(--bbs-line);
  border-radius: 50%;
  background: var(--bbs-surface);
  color: var(--bbs-ink-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.bbs-sent-close:hover {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
}
.bbs-fold-ic {
  width: 12px;
  height: 12px;
  flex: none;
  transition: transform 0.15s;
}
.bbs-fold-ic.is-open {
  transform: rotate(180deg);
}
.bbs-fold-ic.is-shut {
  transform: none;
}
.bbs-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
