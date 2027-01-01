<script setup lang="ts">
/**
 * 自定义变量页(MVU 式:一个 JSON 状态树 + 路径命令)。三块:
 *  ① 当前状态:AI 在剧情里用命令建/改出来的 JSON(派生,只读展示;可手动编辑整份 → 写回最新叶子)。
 *  ② 初始模板与说明:三层(全局/角色/聊天)各一份初始结构 + 给 AI 的说明,合并作为重放起点。
 *  ③ 导入/导出:分享变量结构(模板+说明,不含值)。
 * 值永远每聊天独立(从各聊天叶子的 varOps 重放);改模板不需摘要,改「当前值」需要有摘要(写最新叶子)。
 */
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import Collapsible from '@/components/Collapsible.vue';
import JsonTreeEditor from '@/components/JsonTreeEditor.vue';
import {
  apiSettings,
  currentCharKey,
  currentCharMvuRule,
  isImmediateSummaryHere,
  isMvuMacroExpandHere,
  isMvuTakeoverHere,
  setCurrentCharMvuRule,
  setMvuMacroExpandHere,
  setImmediateSummaryHere,
  setMvuTakeoverHere,
} from '@/api/settings';
import { cardEngineLabel, collectMvuUpdateEntries, describeMvuBridge, detectMvuStorage, expandMvuMacros, getLastMvuWrite, isCardEngineAvailable, isMvuBridgeAvailable, readCurrentMvuEditable, readLatestMvuStatData, recomputeMvuFrom, subscribeMvuWrite, writeCurrentMvuEditable, type MvuWriteInfo } from '@/memory/mvuSync';
import { regenerateFloor, scanVarProcessing, type VarReprocessScan } from '@/memory/engine';
import { formatDiagLog } from '@/core/diag';
import { openVarDiff } from '@/state/ui';
import { buildMvuRulesSection, buildMvuStateBlock, MVU_FIELD_TMPL } from '@/memory/promptModules';
import { mergeTemplates, setVarsRoot } from '@/memory/apply';
import { refreshInjection } from '@/memory/inject';
import { derivedMeta, memory, replaceVarsTemplate } from '@/memory/store';
import type { JsonValue, VarTier } from '@/memory/types';
import { toast } from '@/st/toast';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

const hasLeaf = computed(() => derivedMeta.hasLeaf);
// rev 每次重算派生(含切聊天/切角色)自增,借它让「是否有角色」「当前状态」随之刷新
const charAvailable = computed(() => { void derivedMeta.rev; return currentCharKey() !== null; });

const TIER_META: Record<VarTier, { label: string; hint: string }> = {
  global: { label: '全局', hint: '所有角色所有聊天共享初始模板' },
  char: { label: '角色', hint: '当前角色的所有聊天共享初始模板' },
  chat: { label: '聊天', hint: '仅当前聊天' },
};
const TIER_ORDER: VarTier[] = ['global', 'char', 'chat'];

/* ============ 页签:自定义变量 / MVU 变量(角色卡级设置) ============ */
const varTab = ref<'custom' | 'mvu'>(apiSettings.ui.varsTab === 'mvu' ? 'mvu' : 'custom');
const mvuTakeoverOn = ref(isMvuTakeoverHere());
const mvuImmediateOn = ref(isImmediateSummaryHere());
/** 每次变量更新(成功/失败)左上角弹窗提示(全局开关,存 apiSettings.mvuUpdateNotify) */
const mvuNotifyOn = ref(apiSettings.mvuUpdateNotify === true);
function onMvuNotifyToggle(): void {
  apiSettings.mvuUpdateNotify = mvuNotifyOn.value === true;
}
const mvuRuleDraft = ref(currentCharMvuRule());
const mvuRuleSaved = ref(currentCharMvuRule());
const mvuMacroOn = ref(isMvuMacroExpandHere());
/* 上次写回:最近一次 MVU 写回的时间、状态与写入内容 */
const lastWrite = ref<MvuWriteInfo | null>(getLastMvuWrite());
let unsubMvuWrite: (() => void) | null = null;
onMounted(() => {
  unsubMvuWrite = subscribeMvuWrite(info => { lastWrite.value = info; });
});
onUnmounted(() => { unsubMvuWrite?.(); });
const lastWriteTime = computed(() => {
  const t = lastWrite.value?.at;
  if (!t) return '';
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
});
const lastWriteFloors = computed(() => {
  const w = lastWrite.value;
  if (!w) return '';
  const list = w.floors.length ? w.floors : w.updates.map(u => u.floor);
  return list.length ? list.join('、') + ' 楼' : '';
});
/** 上次写回涉及的楼层(去重、升序),用于「查看变化」 */
const lastWriteFloorList = computed(() => {
  const w = lastWrite.value;
  if (!w) return [] as number[];
  const list = w.floors.length ? w.floors : w.updates.map(u => u.floor);
  return [...new Set(list.filter(f => Number.isFinite(f) && f >= 0))].sort((a, b) => a - b);
});
function openLastWriteDiff(): void {
  const list = lastWriteFloorList.value;
  if (!list.length) return;
  openVarDiff(list, list.length > 1 ? `变量变化（第 ${list.join('、')} 楼）` : `第 ${list[0]} 楼变量变化`);
}
const lastWriteText = computed(() => (lastWrite.value?.updates ?? []).map(u => `第 ${u.floor} 楼\n${u.text}`).join('\n\n'));

/* ============ 重新处理:扫描各楼状态 + 本地重放写回 + 单楼重摘 ============ */
const reScan = ref<VarReprocessScan | null>(null);
const reScanning = ref(false);
const reWriting = ref(false);
const reBusyFloor = ref(-1);

function runReprocessScan(): void {
  reScanning.value = true;
  try {
    reScan.value = scanVarProcessing();
  } finally {
    reScanning.value = false;
  }
}

/** 楼层列表展示:超过 12 个折叠成「a、b、c… 等 N 楼」 */
function fmtFloors(list: number[]): string {
  if (!list.length) return '';
  const shown = list.slice(0, 12).join('、');
  return list.length > 12 ? `${shown} 等 ${list.length} 楼` : `${shown} 楼`;
}

/**
 * 重新写回(不消耗额度):把已有楼层的变量命令从最早的命令楼起整体重放一遍。
 * 幂等——只写「算出来和现在不一样」的楼层;救「当时被跳过/包装不规范」两类失败。
 */
async function reprocessWriteback(): Promise<void> {
  if (reWriting.value) return;
  reWriting.value = true;
  try {
    const scan = reScan.value ?? scanVarProcessing();
    reScan.value = scan;
    if (!scan.commandFloors.length) {
      toast('没有存有变量命令的楼层可重放', 'info');
      return;
    }
    await recomputeMvuFrom(scan.commandFloors[0]);
    toast('已重新写回变量,结果见「上次写回」', 'success');
  } catch (e) {
    console.warn('[柏宝书] 重新写回变量失败', e);
    toast('重新写回变量失败,详见诊断日志', 'error');
  } finally {
    reWriting.value = false;
  }
}

/** 单楼重摘(消耗一次副 API 额度):重新生成该楼摘要与变量命令;失败保留旧摘要 */
async function regenMissingCommand(floor: number): Promise<void> {
  if (reBusyFloor.value >= 0) return;
  reBusyFloor.value = floor;
  try {
    const ok = await regenerateFloor(floor);
    toast(ok ? `第 ${floor} 楼已重摘并写回变量` : `第 ${floor} 楼重摘失败(保留原摘要)`, ok ? 'success' : 'error');
    runReprocessScan();
  } catch (e) {
    console.warn('[柏宝书] 重摘楼层失败', e);
    toast(`第 ${floor} 楼重摘失败: ${e instanceof Error ? e.message : String(e)}`, 'error');
  } finally {
    reBusyFloor.value = -1;
  }
}
/** 当前检测到的变量引擎(变量页提示用;每次渲染现算) */
function engineHint(): string {
  if (isCardEngineAvailable()) return `当前引擎:角色卡自带变量引擎${cardEngineLabel() ? '（' + cardEngineLabel() + '）' : ''}`;
  if (isMvuBridgeAvailable()) return '当前引擎:标准 MVU（window.Mvu）';
  return '当前引擎:未检测到（标准 MVU 或已适配的角色卡引擎）';
}
async function copyMvuDiag(): Promise<void> {
  try {
    await navigator.clipboard.writeText(formatDiagLog());
    toast('已复制诊断日志,可直接粘贴给 AI 或作者', 'success');
  } catch {
    toast('复制失败,请到设置页「诊断日志」手动复制', 'error');
  }
}

/* 小铅笔:手动编辑当前 MVU 值(标准 MVU 改 stat_data;卡引擎改本楼变量命令) */
const mvuEditOpen = ref(false);
const mvuEditMode = ref<'mvu' | 'card'>('mvu');
const mvuEditText = ref('');
const mvuEditErr = ref('');
function openMvuEdit(): void {
  const cur = readCurrentMvuEditable();
  if (!cur) {
    toast('当前没有可编辑的 MVU 变量(确认已开启接管且本聊天有变量)', 'error');
    return;
  }
  mvuEditMode.value = cur.mode;
  mvuEditText.value = cur.text;
  mvuEditErr.value = '';
  mvuEditOpen.value = true;
}
async function saveMvuEdit(): Promise<void> {
  mvuEditErr.value = '';
  const res = await writeCurrentMvuEditable(mvuEditText.value);
  if (!res.ok) {
    mvuEditErr.value = res.error ?? '保存失败';
    return;
  }
  mvuEditOpen.value = false;
  toast(mvuEditMode.value === 'card' ? '已写回变量命令并让卡脚本重算' : '已写入当前 MVU 变量', 'success');
  void refreshMvuPreview();
}

const mvuPreviewLoading = ref(false);
const mvuPreview = ref<{
  manual: boolean;
  mvuAvailable: boolean;
  cardEngine: boolean;
  cardEngineLabel: string;
  mvuDiag: { self: boolean; parent: boolean; top: boolean; tavernHelper: boolean };
  storage: 'message' | 'chat' | 'none';
  entries: { world: string; name: string; enabled: boolean; chars: number }[];
  assembled: string;
} | null>(null);

function onMvuTakeoverToggle(): void {
  setMvuTakeoverHere(mvuTakeoverOn.value);
  // 接管 MVU 的意义就是新回复落定即摘要并写回变量:开启时自动打开「立即摘要」
  if (mvuTakeoverOn.value && !mvuImmediateOn.value) {
    mvuImmediateOn.value = true;
    setImmediateSummaryHere(true);
  }
  void refreshMvuPreview();
}
function onMvuMacroToggle(): void {
  setMvuMacroExpandHere(mvuMacroOn.value);
  void refreshMvuPreview();
}
function onMvuImmediateToggle(): void {
  setImmediateSummaryHere(mvuImmediateOn.value);
}
function saveMvuRule(): void {
  setCurrentCharMvuRule(mvuRuleDraft.value);
  mvuRuleSaved.value = currentCharMvuRule();
  mvuRuleDraft.value = mvuRuleSaved.value;
  toast(mvuRuleSaved.value ? '已保存该角色的 MVU 变量规则' : '已清空,回落自动读取世界书条目', 'success');
  void refreshMvuPreview();
}
function clearMvuRule(): void {
  mvuRuleDraft.value = '';
  saveMvuRule();
}

/** 预览:自动读到的 [mvu_update] 条目 + 副 API 实际会多读到的 MVU 部分 */
async function refreshMvuPreview(): Promise<void> {
  mvuPreviewLoading.value = true;
  try {
    const manual = currentCharMvuRule().trim();
    const entries = await collectMvuUpdateEntries();
    const rulesBody = expandMvuMacros(manual || entries.map(e => e.content).join('\n\n'));
    const stat = readLatestMvuStatData();
    const assembled = [
      '【副 API 提示词里追加的 MVU 段】',
      buildMvuRulesSection(rulesBody).trim(),
      '',
      '【输出 JSON 多出的字段】',
      MVU_FIELD_TMPL.replace(/^\n*/, '').trim(),
      '',
      '【输入材料里追加的 MVU 当前变量】',
      buildMvuStateBlock(stat).trim(),
    ].join('\n');
    mvuPreview.value = {
      manual: !!manual,
      mvuAvailable: isMvuBridgeAvailable(),
      cardEngine: isCardEngineAvailable(),
      cardEngineLabel: cardEngineLabel(),
      mvuDiag: describeMvuBridge(),
      storage: detectMvuStorage(),
      entries: entries.map(e => ({ world: e.world, name: e.name, enabled: e.enabled, chars: e.content.length })),
      assembled,
    };
  } catch {
    mvuPreview.value = null;
  } finally {
    mvuPreviewLoading.value = false;
  }
}

function switchVarTab(tab: 'custom' | 'mvu'): void {
  varTab.value = tab;
  apiSettings.ui.varsTab = tab; // 持久化:切到别的界面再回来仍停在上次页签
  if (tab === 'mvu') void refreshMvuPreview();
}

// 切角色/切聊天(rev 自增)时,刷新角色卡级 MVU 设置
watch(
  () => derivedMeta.rev,
  () => {
    mvuTakeoverOn.value = isMvuTakeoverHere();
    mvuImmediateOn.value = isImmediateSummaryHere();
    mvuRuleDraft.value = currentCharMvuRule();
    mvuRuleSaved.value = currentCharMvuRule();
    mvuMacroOn.value = isMvuMacroExpandHere();
    mvuNotifyOn.value = apiSettings.mvuUpdateNotify === true;
    if (varTab.value === 'mvu') void refreshMvuPreview();
  },
);

/** 解析成 JSON 对象(根须是对象);失败返回 null。 */
function parseObj(text: string): Record<string, JsonValue> | null {
  try {
    const o = JSON.parse(text || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/* ============ 当前状态 ============ */
const stateJson = computed(() => {
  void derivedMeta.rev;
  try {
    return JSON.stringify(memory.vars, null, 2);
  } catch {
    return '{}';
  }
});
const hasState = computed(() => Object.keys(memory.vars).length > 0);

const editStateOpen = ref(false);
const stateEdit = ref('');
const stateEditErr = ref('');
function openEditState() {
  if (!hasLeaf.value) return;
  stateEdit.value = stateJson.value;
  stateEditErr.value = '';
  editStateOpen.value = true;
}
function saveState() {
  const json = parseObj(stateEdit.value);
  if (!json) { stateEditErr.value = 'JSON 无效或根不是对象 {…}'; return; }
  if (!setVarsRoot(json)) { stateEditErr.value = '保存失败:需要先有摘要才能写入'; return; }
  refreshInjection();
  editStateOpen.value = false;
}

/* ============ 初始模板与说明(三层) ============ */
const defaultEditorTier = (): VarTier => (charAvailable.value ? 'char' : 'chat');
const editorTier = ref<VarTier>(defaultEditorTier());
const editorMode = ref<'tree' | 'source'>('tree'); // 结构编辑器(默认)/ 源码
const editorTree = ref<Record<string, JsonValue>>({}); // 树形模式的工作副本
const editorJson = ref(''); // 源码模式文本
const editorMeaning = ref(''); // 含义:各字段是什么(主/副API都拿)
const editorRule = ref('');    // 变化规则:何时怎么改/可否新建(仅副API)
const jsonError = ref('');

function loadTier(t: VarTier) {
  const tpl = memory.varTemplates[t];
  editorTree.value = JSON.parse(JSON.stringify(tpl.json ?? {}));
  editorJson.value = Object.keys(tpl.json).length ? JSON.stringify(tpl.json, null, 2) : '{\n\n}';
  editorMeaning.value = tpl.meaning;
  editorRule.value = tpl.rule;
  jsonError.value = '';
}
function switchTier(t: VarTier) {
  if (t === 'char' && !charAvailable.value) return;
  editorTier.value = t;
  loadTier(t);
}
loadTier(editorTier.value); // 初始优先载入角色层;群聊/未进入时回退聊天层

// 树形编辑改动 → 同步一份到源码文本(切到源码时不落后)
watch(editorTree, v => { editorJson.value = JSON.stringify(v, null, 2); }, { deep: true });

// 切模式:进树形时用源码文本重解析(接住用户在源码里的编辑);进源码时用树重渲染
function switchMode(m: 'tree' | 'source') {
  if (m === editorMode.value) return;
  if (m === 'tree') {
    const obj = parseObj(editorJson.value);
    if (!obj) { jsonError.value = '源码 JSON 无效,修正后才能切到结构视图'; return; }
    editorTree.value = obj;
    jsonError.value = '';
  } else {
    editorJson.value = JSON.stringify(editorTree.value, null, 2);
  }
  editorMode.value = m;
}

/** 取当前编辑中的 json(按模式来源);无效返回 null。 */
function currentEditorJson(): Record<string, JsonValue> | null {
  return editorMode.value === 'tree' ? editorTree.value : parseObj(editorJson.value);
}

function saveTemplate() {
  const t = editorTier.value;
  if (t === 'char' && !charAvailable.value) return;
  const json = currentEditorJson();
  if (!json) { jsonError.value = 'JSON 无效或根不是对象 {…}'; return; }
  jsonError.value = '';
  replaceVarsTemplate(t, { json, meaning: editorMeaning.value, rule: editorRule.value });
  refreshInjection();
  toast(`已保存${TIER_META[t].label}模板`, 'success');
}

/* ============ 导入 / 导出(模板+说明,不含值) ============ */
const exportOpen = ref(false);
const importOpen = ref(false);
const importText = ref('');
const importTier = ref<VarTier>('chat');

const exportText = computed(() => {
  const json = mergeTemplates(memory.varTemplates);
  const meaning = TIER_ORDER.map(t => memory.varTemplates[t].meaning.trim()).filter(Boolean).join('\n\n');
  const rule = TIER_ORDER.map(t => memory.varTemplates[t].rule.trim()).filter(Boolean).join('\n\n');
  return JSON.stringify({ app: 'ST-BaiBai-Book', kind: 'vars', version: 3, json, meaning, rule }, null, 2);
});
const hasAnyTemplate = computed(() => {
  void derivedMeta.rev;
  return TIER_ORDER.some(t => Object.keys(memory.varTemplates[t].json).length || memory.varTemplates[t].meaning.trim() || memory.varTemplates[t].rule.trim());
});

function openExport() {
  if (!hasAnyTemplate.value) return;
  exportOpen.value = true;
}
function openImport() {
  importText.value = '';
  importTier.value = 'chat';
  importOpen.value = true;
}
async function copyExport() {
  try {
    await navigator.clipboard.writeText(exportText.value);
    toast('已复制到剪贴板', 'success');
  } catch {
    toast('复制失败,请在框里手动选择复制', 'error');
  }
}
function downloadExport() {
  const blob = new Blob([exportText.value], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'baibai-vars.json';
  a.click();
  URL.revokeObjectURL(url);
}
function onImportFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { importText.value = String(reader.result ?? ''); };
  reader.readAsText(f);
}
function applyImport() {
  let parsed: unknown;
  try { parsed = JSON.parse(importText.value); } catch { toast('JSON 解析失败,请检查', 'error'); return; }
  // 接受 {json,meaning,rule} 包裹(兼容旧 guide → 并入 rule),或裸对象(当作 json)
  let json: Record<string, JsonValue> = {};
  let meaning = '';
  let rule = '';
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    if (o.json && typeof o.json === 'object' && !Array.isArray(o.json)) {
      json = o.json as Record<string, JsonValue>;
      meaning = typeof o.meaning === 'string' ? o.meaning : '';
      rule = typeof o.rule === 'string' ? o.rule : '';
      if (!meaning && !rule && typeof o.guide === 'string') rule = o.guide; // 兼容旧单一说明
    } else if (!o.kind) {
      json = o as Record<string, JsonValue>; // 裸对象
    }
  }
  if (!Object.keys(json).length && !meaning.trim() && !rule.trim()) { toast('没解析到可导入的结构', 'error'); return; }
  let tier = importTier.value;
  if (tier === 'char' && !charAvailable.value) tier = 'chat';
  const cur = memory.varTemplates[tier];
  const mergedJson = { ...cur.json, ...json }; // 顶层浅合并(同名整体覆盖)
  const mergedMeaning = [cur.meaning.trim(), meaning.trim()].filter(Boolean).join('\n\n');
  const mergedRule = [cur.rule.trim(), rule.trim()].filter(Boolean).join('\n\n');
  replaceVarsTemplate(tier, { json: mergedJson, meaning: mergedMeaning, rule: mergedRule });
  refreshInjection();
  if (editorTier.value === tier) loadTier(tier); // 正在编辑该层则刷新编辑器
  importOpen.value = false;
  toast(`已导入到${TIER_META[tier].label}模板`, 'success');
}
</script>

<template>
  <section class="bbs-page">
    <div class="bbs-section-head">
      <div class="bbs-var-head-left">
        <h2 class="bbs-title bbs-title-sub">变量</h2>
        <div class="bbs-var-tabs" role="tablist" aria-label="变量类型">
          <button type="button" role="tab" class="bbs-var-tab" :class="{ 'is-on': varTab === 'custom' }" :aria-selected="varTab === 'custom'" @click="switchVarTab('custom')">自定义变量</button>
          <button type="button" role="tab" class="bbs-var-tab" :class="{ 'is-on': varTab === 'mvu' }" :aria-selected="varTab === 'mvu'" @click="switchVarTab('mvu')">MVU 变量</button>
        </div>
      </div>
      <div class="bbs-var-tools">
        <button class="bbs-add-mini" type="button" :disabled="!hasAnyTemplate" title="导出模板(分享)" @click="openExport">
          <Icon name="upload" />
        </button>
        <button class="bbs-add-mini" type="button" title="导入模板" @click="openImport">
          <Icon name="download" />
        </button>
      </div>
    </div>

    <hr class="bbs-rule" />

    <template v-if="varTab === 'custom'">

    <!-- 当前状态 -->
    <div class="bbs-var-blockhead">
      <span class="bbs-var-sub">当前状态</span>
      <button class="bbs-mini-btn" type="button" :disabled="!hasLeaf" title="手动编辑整份 JSON" @click="openEditState">
        <Icon name="edit" />编辑
      </button>
    </div>
    <pre v-if="hasState" class="bbs-json-view">{{ stateJson }}</pre>
    <p v-else class="bbs-var-emptyline">还没有变量状态。到下面定义初始模板,或让 AI 在剧情里自行创建(如新势力、新条目)。</p>
    <p v-if="hasState && !hasLeaf" class="bbs-modal-hint">改「当前值」需先有摘要;现在显示的是初始状态。</p>

    <!-- 初始模板与说明 -->
    <div class="bbs-var-blockhead bbs-var-tmplhead">
      <span class="bbs-var-sub">初始模板与说明</span>
    </div>
    <p class="bbs-modal-hint bbs-var-tmpltip">
      初始结构 + 给 AI 的说明。三层合并(聊天 &gt; 角色 &gt; 全局)作为重放起点,AI 在剧情里用命令增删改。改初始值会影响整条聊天的当前值。
    </p>

    <div class="bbs-typegrid bbs-var-tierpick">
      <button
        v-for="t in TIER_ORDER"
        :key="t"
        class="bbs-typebtn"
        :class="{ on: editorTier === t }"
        type="button"
        :disabled="t === 'char' && !charAvailable"
        @click="switchTier(t)"
      >
        {{ TIER_META[t].label }}
      </button>
    </div>
    <span class="bbs-modal-hint">
      {{ editorTier === 'char' && !charAvailable ? '当前无单一角色(群聊/未进入),暂不能编辑角色层' : TIER_META[editorTier].hint }}
    </span>

    <div class="bbs-modal-field">
      <div class="bbs-jte-fieldhead">
        <span class="bbs-modal-label">初始结构(可留空让 AI 从零建)</span>
        <div class="bbs-mode-toggle">
          <button class="bbs-mode-btn" :class="{ on: editorMode === 'tree' }" type="button" @click="switchMode('tree')">结构</button>
          <button class="bbs-mode-btn" :class="{ on: editorMode === 'source' }" type="button" @click="switchMode('source')">源码</button>
        </div>
      </div>
      <div v-if="editorMode === 'tree'" class="bbs-jte-wrap">
        <JsonTreeEditor v-model="editorTree" />
        <p v-if="!Object.keys(editorTree).length" class="bbs-jte-empty">空结构。点「加字段」搭出想追踪的结构,或留空让 AI 在剧情里自建。</p>
      </div>
      <textarea v-else v-model="editorJson" class="bbs-input bbs-json-edit" spellcheck="false" rows="7"></textarea>
      <span v-if="jsonError" class="bbs-json-err">{{ jsonError }}</span>
    </div>
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">含义(各字段是什么;正文 AI 与摘要 AI 都会看到,用于理解当前值)</span>
      <textarea
        v-model="editorMeaning"
        class="bbs-input bbs-modal-textarea"
        rows="5"
        placeholder="如:xxx好感度指的是该角色对{{user}}的好感度,角色好感度的不同,行为表现也会不同。"
      ></textarea>
    </label>
    <label class="bbs-modal-field">
      <span class="bbs-modal-label">变化规则(何时怎么改、可否新建;只发摘要 AI,不进正文,避免正文复述变量)</span>
      <textarea
        v-model="editorRule"
        class="bbs-input bbs-modal-textarea"
        rows="5"
        placeholder="如: 角色每次和{{user}}触发事件时,好感度都会变化,但每次浮动不得超过5"
      ></textarea>
    </label>
    <div class="bbs-modal-foot bbs-var-savefoot">
      <button
        class="bbs-btn bbs-btn-primary"
        type="button"
        :disabled="editorTier === 'char' && !charAvailable"
        @click="saveTemplate"
      >
        <Icon name="check" />保存{{ TIER_META[editorTier].label }}模板
      </button>
    </div>

    <!-- 编辑当前值 -->
    </template>

    <!-- ===== MVU 变量(角色卡级设置:换卡互不影响) ===== -->
    <div v-else class="bbs-mvu-panel">
      <div class="bbs-mvu-top">
        <p class="bbs-modal-hint">按角色卡保存,换卡互不影响。由柏宝书的副 API 顺便更新 MVU 变量,状态栏照常读取。</p>
        <button class="bbs-mvu-edit" type="button" title="复制诊断日志(含引擎检测、上次写回、最近日志)" aria-label="复制诊断日志" @click="copyMvuDiag">
          <Icon name="copy" />
        </button>
        <button class="bbs-mvu-edit" type="button" title="编辑当前 MVU 变量" aria-label="编辑当前 MVU 变量" @click="openMvuEdit">
          <Icon name="edit" />
        </button>
      </div>

      <div class="bbs-mvu-lastwrite" :class="lastWrite ? lastWrite.status : 'none'">
        <div class="bbs-mvu-lastwrite-head">
          <span class="bbs-var-sub">上次写回</span>
          <span class="bbs-mvu-lastwrite-status">{{ lastWrite ? (lastWrite.status === 'updated' ? '已更新' : '无变化') : '暂无记录' }}</span>
        </div>
        <template v-if="lastWrite">
          <p class="bbs-modal-hint">{{ lastWriteFloors || '无改动楼层' }} · {{ lastWriteTime }} · {{ lastWrite.mode === 'card' ? '写回正文变量块' : '写入 MVU 变量' }}</p>
          <div v-if="lastWriteFloorList.length || lastWrite.reason" class="bbs-mvu-lastwrite-actions">
            <button v-if="lastWriteFloorList.length" class="bbs-mini-btn" type="button" title="查看这一轮变量从什么变成了什么" @click="openLastWriteDiff">查看变化</button>
            <button v-if="lastWrite.reason" class="bbs-mini-btn" type="button" :disabled="reWriting" title="把已有楼层的变量命令重放写回一遍(不消耗额度)" @click="reprocessWriteback">重新处理</button>
          </div>
          <pre v-if="lastWriteText" class="bbs-json-view bbs-mvu-preview-body bbs-mvu-lastwrite-body">{{ lastWriteText }}</pre>
          <p v-else class="bbs-modal-hint">上次没有产生变量更新。</p>
          <p v-if="lastWrite.reason" class="bbs-modal-hint">未写回原因:{{ lastWrite.reason }}</p>
        </template>
        <template v-else>
          <p class="bbs-modal-hint">摘要完成并写回后会显示在这里。</p>
          <p class="bbs-modal-hint">{{ engineHint() }}</p>
        </template>
      </div>

      <Collapsible title="重新处理" :open="false">
        <p class="bbs-modal-hint">有的楼变量没更新成功、事后才发现?这里统一补救。先扫描每一楼的摘要与变量命令,再按情况处理。</p>
        <div class="bbs-mvu-actions">
          <button class="bbs-btn bbs-btn-sm" type="button" :disabled="reScanning" @click="runReprocessScan">
            {{ reScan ? '重新扫描' : '扫描各楼状态' }}
          </button>
        </div>
        <template v-if="reScan">
          <div class="bbs-repair-row">
            <div class="bbs-repair-head">
              <span class="bbs-repair-label">有变量命令</span>
              <span class="bbs-repair-count" :class="{ ok: reScan.commandFloors.length }">{{ reScan.commandFloors.length }} 楼</span>
            </div>
            <p class="bbs-modal-hint">{{ fmtFloors(reScan.commandFloors) || '没有存有变量命令的楼层' }}。</p>
            <div v-if="reScan.commandFloors.length" class="bbs-mvu-actions">
              <button class="bbs-btn bbs-btn-primary bbs-btn-sm" type="button" :disabled="reWriting" :title="`把已有命令从第 ${reScan.commandFloors[0]} 楼起重放一遍;幂等,只写有差异的楼层`" @click="reprocessWriteback">
                {{ reWriting ? '写回中…' : '重新写回变量（不耗额度）' }}
              </button>
            </div>
            <p class="bbs-modal-hint">救两类失败:当时写回被整体跳过(没检测到引擎/接口缺失)、命令包装不规范。单条操作被 MVU 拒绝(如 delta 时路径不存在)重放救不了,看诊断日志定位后用小铅笔手改或重摘。</p>
          </div>
          <div v-if="reScan.missingCommand.length" class="bbs-repair-row">
            <div class="bbs-repair-head">
              <span class="bbs-repair-label">缺变量命令</span>
              <span class="bbs-repair-count warn">{{ reScan.missingCommand.length }} 楼</span>
            </div>
            <p class="bbs-modal-hint">{{ fmtFloors(reScan.missingCommand) }}:有摘要但当时没生成变量命令(接管没开或模型没输出),重放救不了,只能重摘重新生成。</p>
            <div class="bbs-repair-chips">
              <button
                v-for="f in reScan.missingCommand.slice(0, 10)"
                :key="f"
                class="bbs-floor-chip"
                type="button"
                :disabled="reBusyFloor >= 0"
                :title="`重摘第 ${f} 楼,重新生成摘要与变量命令(消耗一次副 API 额度)`"
                @click="regenMissingCommand(f)"
              >{{ reBusyFloor === f ? '…' : '#' + f }}</button>
              <span v-if="reScan.missingCommand.length > 10" class="bbs-modal-hint">其余 {{ reScan.missingCommand.length - 10 }} 楼请到摘要页逐楼处理</span>
            </div>
            <p class="bbs-modal-hint">重摘会消耗一次副 API 额度;失败会保留原摘要。</p>
          </div>
          <div v-if="reScan.missingLeaf.length" class="bbs-repair-row">
            <div class="bbs-repair-head">
              <span class="bbs-repair-label">未摘要</span>
              <span class="bbs-repair-count warn">{{ reScan.missingLeaf.length }} 楼</span>
            </div>
            <p class="bbs-modal-hint">{{ fmtFloors(reScan.missingLeaf) }}:这些楼还没有摘要,自然也没有变量。到摘要页用「批量补摘」或逐楼补摘补齐(消耗 API 额度)。</p>
          </div>
          <p v-if="!reScan.totalAi" class="bbs-modal-hint">当前聊天还没有 AI 楼。</p>
        </template>
      </Collapsible>

      <Collapsible :title="'接管设置 · ' + (mvuTakeoverOn ? '已开启' : '未开启')" :open="false">
        <label class="bbs-mvu-row">
          <span class="bbs-var-sub">接管 MVU 变量</span>
          <input v-model="mvuTakeoverOn" type="checkbox" class="bbs-checkbox" @change="onMvuTakeoverToggle" />
        </label>
        <p class="bbs-modal-hint">保持 MVU 启用;自行关掉给主模型看的 [mvu_update] 世界书条目。开启会自动打开下面的「立即摘要」。</p>
        <label class="bbs-mvu-row">
          <span class="bbs-var-sub">立即摘要</span>
          <input v-model="mvuImmediateOn" type="checkbox" class="bbs-checkbox" @change="onMvuImmediateToggle" />
        </label>
        <p class="bbs-modal-hint">AI 新回复落定就立刻摘要该楼并写回 MVU 变量。</p>
        <label class="bbs-mvu-row">
          <span class="bbs-var-sub">每次变量更新弹窗提示</span>
          <input v-model="mvuNotifyOn" type="checkbox" class="bbs-checkbox" @change="onMvuNotifyToggle" />
        </label>
        <p class="bbs-modal-hint">开启后每次变量更新(无论成功还是失败)都会在页面左上角弹出一个小提示,可点 × 关闭;全局生效,不分角色。</p>
      </Collapsible>

      <Collapsible :title="'MVU 变量规则 · ' + (mvuRuleSaved ? '已手动填写' : '自动读取世界书')" :open="false">
        <p class="bbs-modal-hint">留空 = 自动读取该角色当前启用的世界书里名字带 [mvu_update] 的条目;填了就用手动内容替换自动读取。规则只发给副 API,按角色卡保存。</p>
        <label class="bbs-mvu-row">
          <span class="bbs-var-sub">展开规则里的酒馆宏</span>
          <input v-model="mvuMacroOn" type="checkbox" class="bbs-checkbox" @change="onMvuMacroToggle" />
        </label>
        <p class="bbs-modal-hint">把规则里的 <code v-pre>{{user}}</code>、<code v-pre>{{getvar::…}}</code> 等宏展开成实际内容再发给副 API;随机宏如 <code v-pre>{{roll:1d20}}</code> 只掷一次。</p>
        <textarea
          v-model="mvuRuleDraft"
          class="bbs-input bbs-modal-textarea bbs-mvu-rule-area"
          rows="10"
          placeholder="留空 = 自动读取世界书里的 [mvu_update] 条目;也可以把卡里的变量定义 / 更新规则贴到这里"
        ></textarea>
        <div class="bbs-mvu-actions">
          <button class="bbs-btn bbs-btn-primary bbs-btn-sm" type="button" @click="saveMvuRule">保存规则</button>
          <button class="bbs-mini-btn" type="button" :disabled="!mvuRuleDraft.trim()" title="清空手动规则,回落自动读取" @click="clearMvuRule">恢复自动读取</button>
          <span v-if="mvuRuleSaved !== mvuRuleDraft.trim()" class="bbs-modal-hint">有未保存的修改</span>
        </div>
      </Collapsible>

      <Collapsible title="提示词预览" :open="false">
        <p class="bbs-modal-hint">看看副 API 实际会多读到什么:抓到的世界书条目、MVU 规则段、输出字段和当前 MVU 变量。
          <button class="bbs-mini-btn" type="button" @click="refreshMvuPreview">刷新</button>
        </p>
        <div v-if="mvuPreviewLoading" class="bbs-modal-hint">读取中…</div>
        <template v-else-if="mvuPreview">
          <p v-if="mvuPreview.cardEngine" class="bbs-modal-hint">检测到角色卡自带变量引擎{{ mvuPreview.cardEngineLabel ? '（' + mvuPreview.cardEngineLabel + '）' : '' }}:接管会把副 API 生成的 &lt;UpdateVariable&gt; 块写回该楼正文,由卡脚本自己结算变量并刷新状态栏。</p>
          <template v-else>
            <p v-if="!mvuPreview.mvuAvailable" class="bbs-modal-hint">未检测到 window.Mvu,也没检测到角色卡自带变量引擎:接管暂时用不了,请确认 MVU 或卡脚本已启用。</p>
            <p v-if="!mvuPreview.mvuAvailable" class="bbs-modal-hint">检测明细:window.Mvu {{ mvuPreview.mvuDiag.self ? '有' : '无' }} / parent {{ mvuPreview.mvuDiag.parent ? '有' : '无' }} / top {{ mvuPreview.mvuDiag.top ? '有' : '无' }} / 酒馆助手变量接口 {{ mvuPreview.mvuDiag.tavernHelper ? '有' : '无' }}</p>
          </template>
          <p v-if="mvuPreview.storage === 'chat'" class="bbs-modal-hint">检测到 MVU 变量存在聊天级(整局一份):本接管只用消息级变量(每楼一份),请把 MVU 的变量存储位置改为按消息存储。</p>
          <p v-else-if="mvuPreview.storage === 'none' && !mvuPreview.mvuAvailable && !mvuPreview.cardEngine" class="bbs-modal-hint">当前聊天没读到 MVU 的 stat_data,也没有 window.Mvu。如果这张卡用的是自带脚本维护自己的变量,请确认脚本已启用;没有可识别的变量引擎时接管无法工作。</p>
          <p v-else-if="mvuPreview.storage === 'none'" class="bbs-modal-hint">当前聊天还没读到 MVU 变量(可能本聊天尚未初始化 stat_data)。</p>
          <div v-if="!mvuPreview.manual" class="bbs-mvu-entries">
            <div class="bbs-mvu-entries-head">抓到的 [mvu_update] 条目 <span class="bbs-mvu-entries-count">共 {{ mvuPreview.entries.length }} 条</span></div>
            <ul v-if="mvuPreview.entries.length" class="bbs-mvu-entry-list">
              <li v-for="e in mvuPreview.entries" :key="e.world + '|' + e.name">
                <span class="bbs-mvu-entry-world">{{ e.world }}</span>
                <span class="bbs-mvu-entry-name">{{ e.name }}</span>
                <span class="bbs-mvu-entry-meta">{{ e.enabled ? '启用' : '禁用' }} · {{ e.chars }} 字</span>
              </li>
            </ul>
            <p v-else class="bbs-modal-hint">该角色当前启用的世界书里没找到带 [mvu_update] 标记的条目,可在上面「MVU 变量规则」里手动填写。</p>
          </div>
          <pre class="bbs-json-view bbs-mvu-preview-body">{{ mvuPreview.assembled }}</pre>
        </template>
        <p v-else class="bbs-modal-hint">点「刷新」加载预览。</p>
      </Collapsible>
    </div>

    <ModalMask :open="mvuEditOpen" @close="mvuEditOpen = false">
      <div class="bbs-modal" role="dialog" aria-modal="true" :aria-label="mvuEditMode === 'card' ? '编辑本楼变量命令' : '编辑当前 MVU 变量'">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">{{ mvuEditMode === 'card' ? '编辑本楼变量命令' : '编辑当前 MVU 变量' }}</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="mvuEditOpen = false"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">
          {{ mvuEditMode === 'card'
            ? '直接改 <UpdateVariable> 里的命令文本,保存后写回正文并让卡脚本重算。'
            : '直接改该楼 stat_data 的 JSON,保存即写入 MVU 并刷新状态栏;之后重算会以这里的值为准,直到该楼被重新摘要或删叶。' }}
        </p>
        <textarea v-model="mvuEditText" class="bbs-input bbs-json-edit bbs-io-area" spellcheck="false"></textarea>
        <span v-if="mvuEditErr" class="bbs-json-err">{{ mvuEditErr }}</span>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="mvuEditOpen = false">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="saveMvuEdit">保存</button>
        </footer>
      </div>
    </ModalMask>

    <ModalMask :open="editStateOpen" @close="editStateOpen = false">
      <div class="bbs-modal" role="dialog" aria-modal="true" aria-label="编辑当前变量值">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">编辑当前值</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="editStateOpen = false"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">直接改整份 JSON,保存即写进最新摘要楼层(删该楼可回退)。</p>
        <textarea v-model="stateEdit" class="bbs-input bbs-json-edit bbs-io-area" spellcheck="false"></textarea>
        <span v-if="stateEditErr" class="bbs-json-err">{{ stateEditErr }}</span>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="editStateOpen = false">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="saveState">保存</button>
        </footer>
      </div>
    </ModalMask>

    <!-- 导出 -->
    <ModalMask :open="exportOpen" @close="exportOpen = false">
      <div class="bbs-modal" role="dialog" aria-modal="true" aria-label="导出变量模板">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">导出变量模板</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="exportOpen = false"><Icon name="close" /></button>
        </header>
        <p class="bbs-modal-hint">三层合并后的初始结构 + 说明(不含具体值)。复制发给别人即可分享。</p>
        <textarea class="bbs-input bbs-json-edit bbs-io-area" readonly :value="exportText"></textarea>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="downloadExport"><Icon name="download" />下载文件</button>
          <button class="bbs-btn bbs-btn-primary" type="button" @click="copyExport"><Icon name="check" />复制</button>
        </footer>
      </div>
    </ModalMask>

    <!-- 导入 -->
    <ModalMask :open="importOpen" @close="importOpen = false">
      <div class="bbs-modal" role="dialog" aria-modal="true" aria-label="导入变量模板">
        <header class="bbs-modal-head">
          <span class="bbs-modal-title">导入变量模板</span>
          <button class="bbs-item-act" type="button" title="关闭" @click="importOpen = false"><Icon name="close" /></button>
        </header>
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">粘贴模板 JSON</span>
          <textarea v-model="importText" class="bbs-input bbs-json-edit bbs-io-area" spellcheck="false" placeholder="把分享来的变量模板 JSON 粘到这里,或用下面的文件选择"></textarea>
        </label>
        <label class="bbs-modal-field">
          <span class="bbs-modal-label">或从文件导入</span>
          <input class="bbs-input" type="file" accept="application/json,.json" @change="onImportFile" />
        </label>
        <div class="bbs-modal-field">
          <span class="bbs-modal-label">导入到哪层</span>
          <div class="bbs-typegrid">
            <button
              v-for="t in TIER_ORDER"
              :key="t"
              class="bbs-typebtn"
              :class="{ on: importTier === t }"
              type="button"
              :disabled="t === 'char' && !charAvailable"
              @click="importTier = t"
            >
              {{ TIER_META[t].label }}
            </button>
          </div>
          <span class="bbs-modal-hint">合并进该层模板(顶层同名字段会被覆盖);说明会追加。</span>
        </div>
        <footer class="bbs-modal-foot">
          <button class="bbs-btn" type="button" @click="importOpen = false">取消</button>
          <button class="bbs-btn bbs-btn-primary" type="button" :disabled="!importText.trim()" @click="applyImport">导入</button>
        </footer>
      </div>
    </ModalMask>
  </section>
</template>

<style scoped>
/* 不设 height:100% —— 本页是自然文档流,靠 .bbs-body 滚动。
   钉死高度会让 flex 列把「当前状态」pre(自带 overflow)挤到几乎没高度,什么都看不到。 */
.bbs-page {
  display: flex;
  flex-direction: column;
}
.bbs-var-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

/* 小节标题行 */
.bbs-var-blockhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.bbs-var-tmplhead {
  margin-top: 22px;
}
.bbs-var-sub {
  font-size: 13px;
  font-weight: 600;
  color: var(--bbs-ink);
  letter-spacing: 0.02em;
}
.bbs-mini-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  color: var(--bbs-ink-soft);
  font-size: 12px;
  cursor: pointer;
}
.bbs-mini-btn:hover:not(:disabled) {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
}
.bbs-mini-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 当前状态 JSON 视图 */
.bbs-json-view {
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink-soft);
  font-family: var(--bbs-font-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  min-height: 160px;
  max-height: 60vh;
  overflow-y: auto;
}
.bbs-var-emptyline {
  margin: 0;
  padding: 14px;
  border: 1px dashed var(--bbs-line-strong);
  border-radius: var(--bbs-radius);
  color: var(--bbs-ink-muted);
  font-size: 12.5px;
  line-height: 1.6;
}
.bbs-var-tmpltip {
  margin-top: -2px;
  margin-bottom: 10px;
}

.bbs-var-tierpick {
  margin-bottom: 6px;
}
.bbs-typegrid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.bbs-typebtn {
  flex: 1 1 auto;
  padding: 7px 10px;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  color: var(--bbs-ink-soft);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background var(--bbs-dur) var(--bbs-ease), border-color var(--bbs-dur) var(--bbs-ease), color var(--bbs-dur) var(--bbs-ease);
}
.bbs-typebtn:hover:not(:disabled) {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
}
.bbs-typebtn.on {
  background: var(--bbs-accent);
  border-color: var(--bbs-accent);
  color: var(--bbs-accent-ink);
}
.bbs-typebtn:disabled {
  opacity: 0.5;
  cursor: default;
}

.bbs-json-edit {
  resize: vertical;
  min-height: 120px;
  font-family: var(--bbs-font-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre;
}
/* 结构 / 源码 模式切换 */
.bbs-jte-fieldhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.bbs-mode-toggle {
  display: inline-flex;
  border: 1px solid var(--bbs-line-strong);
  border-radius: var(--bbs-radius-sm);
  overflow: hidden;
}
.bbs-mode-btn {
  padding: 4px 12px;
  border: 0;
  background: var(--bbs-surface);
  color: var(--bbs-ink-muted);
  font-size: 12px;
  cursor: pointer;
}
.bbs-mode-btn.on {
  background: var(--bbs-accent);
  color: var(--bbs-accent-ink);
}
.bbs-jte-wrap {
  padding: 12px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
}
.bbs-jte-empty {
  margin: 0;
  font-size: 12px;
  color: var(--bbs-ink-muted);
  line-height: 1.6;
}
.bbs-json-err {
  font-size: 11.5px;
  color: var(--bbs-danger);
}
.bbs-modal-textarea {
  resize: vertical;
  min-height: 56px;
  font-family: inherit;
}
.bbs-modal-hint {
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
  line-height: 1.55;
}
.bbs-var-savefoot {
  margin-top: 12px;
}
.bbs-var-head-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex-wrap: wrap;
}
.bbs-var-tabs {
  display: inline-flex;
  gap: 4px;
}
.bbs-var-tab {
  padding: 6px 14px;
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-pill, 999px);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  font-family: var(--bbs-font-sans);
  font-size: 0.9em;
  cursor: pointer;
  transition: background var(--bbs-dur) var(--bbs-ease), color var(--bbs-dur) var(--bbs-ease), border-color var(--bbs-dur) var(--bbs-ease);
}
.bbs-var-tab.is-on {
  background: var(--bbs-accent);
  border-color: var(--bbs-accent);
  color: var(--bbs-accent-ink);
}
.bbs-mvu-lastwrite {
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
  padding: 8px 12px;
  margin: 6px 0 4px;
}
.bbs-mvu-lastwrite-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bbs-mvu-lastwrite-actions {
  display: flex;
  justify-content: flex-end;
  margin: 2px 0 4px;
}
.bbs-mvu-lastwrite-status {
  font-size: 0.82em;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--bbs-line);
  opacity: 0.75;
}
.bbs-mvu-lastwrite.updated .bbs-mvu-lastwrite-status {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
  opacity: 1;
}
.bbs-mvu-lastwrite-body {
  max-height: 180px;
  overflow: auto;
  margin: 6px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
}
/* —— 重新处理 —— */
.bbs-repair-row {
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
  padding: 8px 12px;
  margin: 6px 0;
}
.bbs-repair-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bbs-repair-label {
  font-size: 0.88em;
  font-weight: 600;
}
.bbs-repair-count {
  font-size: 0.8em;
  padding: 1px 9px;
  border-radius: 999px;
  border: 1px solid var(--bbs-line);
  opacity: 0.8;
  white-space: nowrap;
}
.bbs-repair-count.ok {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
  opacity: 1;
}
.bbs-repair-count.warn {
  border-color: var(--bbs-warning, #c47f17);
  color: var(--bbs-warning, #c47f17);
  opacity: 1;
}
.bbs-repair-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin: 6px 0 2px;
}
.bbs-floor-chip {
  min-width: 34px;
  padding: 2px 8px;
  font-size: 0.82em;
  text-align: center;
  border: 1px solid var(--bbs-line);
  border-radius: 999px;
  background: var(--bbs-surface);
  color: var(--bbs-text);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.bbs-floor-chip:hover:not(:disabled) {
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
}
.bbs-floor-chip:disabled {
  opacity: 0.5;
  cursor: default;
}
.bbs-mvu-panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bbs-mvu-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.bbs-mvu-top .bbs-modal-hint {
  flex: 1;
  margin: 0;
}
.bbs-mvu-edit {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--bbs-line);
  border-radius: 6px;
  background: transparent;
  color: var(--bbs-ink);
  cursor: pointer;
  opacity: 0.75;
  transition: opacity 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.bbs-mvu-edit:hover {
  opacity: 1;
  border-color: var(--bbs-accent);
  color: var(--bbs-accent);
}
.bbs-mvu-panel :deep(.bbs-collapsible) {
  margin: 0;
}
.bbs-mvu-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  cursor: pointer;
}
.bbs-mvu-rule-area {
  width: 100%;
  box-sizing: border-box;
  min-height: 140px;
  resize: vertical;
  font-family: var(--bbs-font-sans);
  line-height: 1.55;
}
.bbs-mvu-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 8px 0 4px;
}
.bbs-mvu-entries {
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius);
  background: var(--bbs-surface-2);
  margin: 6px 0 10px;
  overflow: hidden;
}
.bbs-mvu-entries-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--bbs-line);
  background: var(--bbs-surface);
  font-weight: 600;
  font-size: 0.88em;
}
.bbs-mvu-entries-count {
  font-weight: 400;
  font-size: 0.85em;
  opacity: 0.55;
}
.bbs-mvu-entry-list {
  list-style: none;
  margin: 0;
  padding: 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.86em;
}
.bbs-mvu-entry-list li {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.bbs-mvu-entry-world {
  flex: 0 0 auto;
  opacity: 0.55;
}
.bbs-mvu-entry-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbs-mvu-entry-meta {
  flex: 0 0 auto;
  opacity: 0.55;
  font-size: 0.92em;
}
.bbs-mvu-preview-body {
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.bbs-io-area {
  min-height: 200px;
}
</style>
