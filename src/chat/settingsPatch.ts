/**
 * 对话助手可修改的设置白名单:键名、标签、当前值读取与写入。
 * 助手只能提出这些键的修改建议,由用户确认后才写回 apiSettings。
 */
import { extractJsonObject } from '@/memory/json';
import {
  apiSettings,
  getPromptModulesHere,
  isCustomVarsEnabledHere,
  isImmediateSummaryHere,
  isMvuMacroExpandHere,
  isMvuTakeoverHere,
  setCustomVarsEnabledHere,
  setImmediateSummaryHere,
  setMvuMacroExpandHere,
  setMvuTakeoverHere,
  setPromptModuleHere,
} from '@/api/settings';

export interface SettingChange {
  key: string;
  value: unknown;
  reason?: string;
}

export interface EditableSetting {
  key: string;
  label: string;
  type: 'boolean' | 'number' | 'enum';
  options?: string[];
  min?: number;
  max?: number;
  get: () => unknown;
  set: (v: unknown) => void;
}

const bool = (key: string, label: string, get: () => boolean, set: (v: boolean) => void): EditableSetting => ({
  key,
  label,
  type: 'boolean',
  get,
  set: v => set(!!v),
});

const injectionBool = (key: string, label: string, field: keyof typeof apiSettings.injection): EditableSetting => ({
  key: `injection.${key}`,
  label,
  type: 'boolean',
  get: () => !!(apiSettings.injection as unknown as Record<string, unknown>)[field],
  set: v => {
    (apiSettings.injection as unknown as Record<string, unknown>)[field] = !!v;
  },
});

const fieldBool = (
  group: 'protagonistFields' | 'npcFields',
  key: string,
  label: string,
): EditableSetting => ({
  key: `injection.${group}.${key}`,
  label,
  type: 'boolean',
  get: () => !!(apiSettings.injection[group] as unknown as Record<string, unknown>)[key],
  set: v => {
    (apiSettings.injection[group] as unknown as Record<string, unknown>)[key] = !!v;
  },
});

export const EDITABLE_SETTINGS: EditableSetting[] = [
  bool('promptModules.scenes', '摘要模块·场景', () => getPromptModulesHere().scenes, v => setPromptModuleHere('scenes', v)),
  bool('promptModules.npcs', '摘要模块·角色', () => getPromptModulesHere().npcs, v => setPromptModuleHere('npcs', v)),
  bool('promptModules.items', '摘要模块·物品', () => getPromptModulesHere().items, v => setPromptModuleHere('items', v)),
  bool('promptModules.situationPlans', '摘要模块·局势计划', () => getPromptModulesHere().situationPlans, v => setPromptModuleHere('situationPlans', v)),
  bool('customVarsEnabled', '自定义变量开关', isCustomVarsEnabledHere, setCustomVarsEnabledHere),
  injectionBool('scenes', '注入·场景信息', 'scenes'),
  injectionBool('sceneFocus', '注入·互动局势', 'sceneFocus'),
  injectionBool('protagonist', '注入·主角档案', 'protagonist'),
  injectionBool('lifeDetails', '注入·生活小档案', 'lifeDetails'),
  injectionBool('npcs', '注入·NPC 名册', 'npcs'),
  injectionBool('npcAffinity', '注入·好感估计', 'npcAffinity'),
  injectionBool('items', '注入·物品', 'items'),
  injectionBool('relativeTime', '注入·历史摘要相对时间', 'relativeTime'),
  fieldBool('protagonistFields', 'gender', '主角字段·性别'),
  fieldBool('protagonistFields', 'age', '主角字段·年龄'),
  fieldBool('protagonistFields', 'identity', '主角字段·身份'),
  fieldBool('protagonistFields', 'appearance', '主角字段·外貌'),
  fieldBool('protagonistFields', 'outfit', '主角字段·着装'),
  fieldBool('protagonistFields', 'condition', '主角字段·状态'),
  fieldBool('npcFields', 'gender', 'NPC 字段·性别'),
  fieldBool('npcFields', 'age', 'NPC 字段·年龄'),
  fieldBool('npcFields', 'title', 'NPC 字段·身份'),
  fieldBool('npcFields', 'relation', 'NPC 字段·关系'),
  fieldBool('npcFields', 'personality', 'NPC 字段·性格'),
  fieldBool('npcFields', 'desc', 'NPC 字段·外貌'),
  fieldBool('npcFields', 'outfit', 'NPC 字段·着装'),
  fieldBool('npcFields', 'condition', 'NPC 字段·状态'),
  fieldBool('npcFields', 'location', 'NPC 字段·位置'),
  bool('autoSummaryEnabled', '自动摘要', () => apiSettings.autoSummaryEnabled, v => { apiSettings.autoSummaryEnabled = v; }),
  bool('timeTagEnabled', '正文时间标签提示词', () => apiSettings.timeTagEnabled, v => { apiSettings.timeTagEnabled = v; }),
  bool('summaryOnlyMode', '仅摘要模式', () => apiSettings.summaryOnlyMode, v => { apiSettings.summaryOnlyMode = v; }),
  {
    key: 'verbosity',
    label: '摘要档位',
    type: 'enum',
    options: ['detailed', 'concise'],
    get: () => apiSettings.verbosity,
    set: v => { apiSettings.verbosity = v === 'concise' ? 'concise' : 'detailed'; },
  },
  bool('mvuTakeover', 'MVU 接管', isMvuTakeoverHere, setMvuTakeoverHere),
  bool('immediateSummary', '立即摘要', isImmediateSummaryHere, setImmediateSummaryHere),
  bool('mvuExpandMacros', 'MVU 规则宏展开', isMvuMacroExpandHere, setMvuMacroExpandHere),
  {
    key: 'keepRecent',
    label: '保留最近 AI 回复全文条数',
    type: 'number',
    min: 0,
    max: 50,
    get: () => apiSettings.keepRecent,
    set: v => { apiSettings.keepRecent = Math.max(0, Math.min(50, Math.floor(Number(v) || 0))); },
  },
  bool('vectorEnabled', '向量召回', () => !!apiSettings.vector?.enabled, v => { if (apiSettings.vector) apiSettings.vector.enabled = v; }),
];

const BY_KEY = new Map(EDITABLE_SETTINGS.map(s => [s.key, s]));

export function settingByKey(key: string): EditableSetting | undefined {
  return BY_KEY.get(key);
}

export function validateSettingValue(def: EditableSetting, value: unknown): { ok: boolean; value?: unknown; error?: string } {
  if (def.type === 'boolean') {
    if (typeof value !== 'boolean') return { ok: false, error: '需要布尔值 true/false' };
    return { ok: true, value };
  }
  if (def.type === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return { ok: false, error: '需要数字' };
    return { ok: true, value: Math.max(def.min ?? -Infinity, Math.min(def.max ?? Infinity, Math.floor(n))) };
  }
  if (def.type === 'enum') {
    const s = String(value);
    if (!def.options?.includes(s)) return { ok: false, error: `需要 ${def.options?.join('/')}` };
    return { ok: true, value: s };
  }
  return { ok: false, error: '未知类型' };
}

export function formatSettingValue(def: EditableSetting, value: unknown): string {
  if (def.type === 'boolean') return value ? '开' : '关';
  if (def.type === 'enum') {
    if (def.key === 'verbosity') return value === 'concise' ? '精简' : '详细';
    return String(value);
  }
  return String(value);
}

/** 给提示词用的可修改设置清单(含当前值) */
export function editableSettingsSnapshot(): { key: string; label: string; type: string; value: unknown }[] {
  return EDITABLE_SETTINGS.map(s => ({ key: s.key, label: s.label, type: s.type, value: s.get() }));
}

export interface AppliedSetting {
  key: string;
  label: string;
  oldValue: unknown;
  newValue: unknown;
  reason?: string;
}

export function applySettingChanges(changes: SettingChange[]): { applied: AppliedSetting[]; errors: string[] } {
  const applied: AppliedSetting[] = [];
  const errors: string[] = [];
  for (const ch of changes) {
    const def = settingByKey(ch.key);
    if (!def) {
      errors.push(`不支持的设置:${ch.key}`);
      continue;
    }
    const valid = validateSettingValue(def, ch.value);
    if (!valid.ok) {
      errors.push(`${def.label}:${valid.error}`);
      continue;
    }
    const oldValue = def.get();
    try {
      def.set(valid.value);
      applied.push({ key: def.key, label: def.label, oldValue, newValue: valid.value, reason: ch.reason });
    } catch (e) {
      errors.push(`${def.label}:${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { applied, errors };
}


/** 从模型输出里取出 <SettingsPatch> 块:返回去掉块后的正文与校验过的改动 */
export function extractSettingsPatch(text: string): { clean: string; changes: SettingChange[] } {
  const raw = String(text ?? '');
  const re = /<SettingsPatch>([\s\S]*?)<\/SettingsPatch>/i;
  const m = re.exec(raw);
  if (!m) return { clean: raw.trim(), changes: [] };
  const clean = raw.replace(re, '').trim();
  const obj = extractJsonObject<Record<string, unknown>>(m[1]) ?? (() => {
    try {
      return JSON.parse(m[1]) as Record<string, unknown>;
    } catch {
      return null;
    }
  })();
  const arr = Array.isArray(obj) ? obj : Array.isArray(obj?.changes) ? (obj!.changes as unknown[]) : [];
  const changes: SettingChange[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const key = typeof r.key === 'string' ? r.key.trim() : '';
    const def = settingByKey(key);
    if (!def) continue;
    const valid = validateSettingValue(def, r.value);
    if (!valid.ok) continue;
    changes.push({
      key,
      value: valid.value,
      reason: typeof r.reason === 'string' ? r.reason.trim() : undefined,
    });
  }
  return { clean, changes };
}

/** 流式显示时隐藏尚未闭合或已闭合的 <SettingsPatch> 块 */
export function stripSettingsPatchForStreaming(text: string): string {
  return String(text ?? '')
    .replace(/<SettingsPatch>[\s\S]*?<\/SettingsPatch>/gi, '')
    .replace(/<SettingsPatch>[\s\S]*$/i, '')
    .replace(/<SettingsPatch$/i, '')
    .trim();
}
