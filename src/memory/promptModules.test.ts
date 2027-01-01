import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apiSettings, type PromptModuleSettings } from '@/api/settings';
import { buildSummaryPrompt, buildSummaryThinking, isBuiltinSummaryPrompt, SUMMARY_PROMPT } from './prompts';
import { DEFAULT_PROMPT_MODULES, filterDeltaByModules } from './promptModules';
import type { SummaryDelta } from './types';

const baseArgs: Parameters<typeof buildSummaryPrompt>[0] = {
  user: 'User',
  char: 'Character',
  time: '2026/9/8 10:00',
  location: 'School',
  protagonist: { identity: 'PROFILE_SENTINEL' },
  sceneFocus: null,
  lifeDetails: [],
  items: [],
  itemLog: [],
  scenes: [],
  npcs: [],
  openPlans: [],
  resolvedPlans: [],
  history: 'Earlier events.',
  content: 'The current passage.',
  hasTimeTags: true,
  varsState: {},
  varsMeaning: '',
  varsRule: '',
};

function combined(mods: Partial<PromptModuleSettings>): { system: string; user: string; thinking: string; all: string } {
  apiSettings.promptModulesByChar = { '': { ...DEFAULT_PROMPT_MODULES, ...mods } };
  const parts = buildSummaryPrompt(baseArgs);
  const thinking = buildSummaryThinking(baseArgs.user);
  return { system: parts.system, user: parts.user, thinking, all: `${parts.system}\n\n${parts.user}\n\n${thinking}` };
}

const originalModulesByChar = { ...apiSettings.promptModulesByChar };
const originalPrompts = { ...apiSettings.prompts };

const originalMvu = { mvuTakeoverByChar: { ...apiSettings.mvuTakeoverByChar }, immediateSummaryByChar: { ...apiSettings.immediateSummaryByChar }, mvuRuleByChar: { ...apiSettings.mvuRuleByChar }, moduleRulesByChar: { ...apiSettings.moduleRulesByChar } };

beforeEach(() => {
  apiSettings.promptModulesByChar = {};
  Object.assign(apiSettings, { mvuTakeoverByChar: {}, immediateSummaryByChar: {}, mvuRuleByChar: {}, moduleRulesByChar: {} });
  Object.assign(apiSettings.prompts, { summary: '' });
});

afterEach(() => {
  apiSettings.promptModulesByChar = originalModulesByChar;
  Object.assign(apiSettings, originalMvu);
  Object.assign(apiSettings.prompts, originalPrompts);
});

describe('prompt modules: all on keeps the complete built-in prompt', () => {
  it('includes every module section, field, input block and checklist item, with no leftover placeholders', () => {
    const { system, user, thinking } = combined({});
    for (const heading of ['【摘要】', '【位置】', '【场景地点】', '【互动局势】', '【User 档案】', '【伤势】', '【物品】', '【NPC 名册】', '【好感与态度】', '【计划与悬念】']) {
      expect(system).toContain(heading);
    }
    for (const field of ['"location":', '"locationPath":', '"sceneFocus":', '"protagonist":', '"items":', '"scenes":', '"npcs":', '"plans":', '"lifeDetails":']) {
      expect(system).toContain(field);
    }
    for (const block of ['当前互动局势', '当前档案', '已登场 NPC', '现有物品', '近期物品变动', '已知地点', '未了结的计划/悬念', '近期已了结的计划/悬念']) {
      expect(user).toContain(block);
    }
    expect(system).toContain('【伤情局部更新协议】');
    expect(thinking).toContain('在场核对');
    expect(thinking).toContain('物品按本楼新事件更新记录');
    expect(thinking).toContain('局势只留末态');
    for (const text of [system, user, thinking]) {
      expect(text).not.toMatch(/\{\{\w+\}\}/);
    }
  });

  it('emits stateChanges containing every module field plus vars', () => {
    const { system } = combined({});
    expect(system).toContain('"stateChanges": ["location", "locationPath", "scenes", "protagonist", "npcs", "lifeDetails", "items", "sceneFocus", "plans", "vars"]');
  });
});

describe('prompt modules: switching a module off removes it from prompt, input, fields and checklist', () => {
  it('items off', () => {
    const { system, user, thinking } = combined({ items: false });
    expect(system).not.toContain('【物品】');
    expect(system).not.toContain('"items":');
    expect(user).not.toContain('现有物品');
    expect(user).not.toContain('近期物品变动');
    expect(thinking).not.toContain('物品按本楼新事件更新记录');
    // 其它模块保留
    expect(system).toContain('【NPC 名册】');
    expect(system).toContain('【计划与悬念】');
    expect(system).not.toMatch(/\{\{\w+\}\}/);
  });

  it('npcs off removes 主角档案/伤势/NPC/好感/生活小档案 and the injury protocol', () => {
    const { system, user, thinking } = combined({ npcs: false });
    for (const gone of ['【User 档案】', '【伤势】', '【NPC 名册】', '【好感与态度】', '"protagonist":', '"npcs":', '"lifeDetails":', 'conditionPatch', '【伤情局部更新协议】']) {
      expect(system).not.toContain(gone);
    }
    expect(user).not.toContain('当前档案');
    expect(user).not.toContain('已登场 NPC');
    expect(thinking).not.toContain('人物档案与伤情');
    expect(thinking).not.toContain('conditionPatch');
    // 其它模块保留
    expect(system).toContain('【物品】');
    expect(system).toContain('"items":');
    expect(system).not.toMatch(/\{\{\w+\}\}/);
  });

  it('scenes off removes 位置/场景地点 and strips location fields from 角色/物品', () => {
    const { system, user } = combined({ scenes: false });
    for (const gone of ['【位置】', '【场景地点】', '"location":', '"locationPath":', '"scenes":', '"locationEvidence":']) {
      expect(system).not.toContain(gone);
    }
    expect(user).not.toContain('已知地点');
    // 角色/物品模块仍保留,但不再有 location/follow 字段
    expect(system).toContain('"protagonist":');
    expect(system).toContain('"items":');
    expect(system).not.toContain('"follow":');
    expect(system).not.toMatch(/\{\{\w+\}\}/);
  });

  it('situationPlans off removes 互动局势/计划与悬念', () => {
    const { system, user, thinking } = combined({ situationPlans: false });
    for (const gone of ['【互动局势】', '【计划与悬念】', '"sceneFocus":', '"plans":']) {
      expect(system).not.toContain(gone);
    }
    expect(user).not.toContain('当前互动局势');
    expect(user).not.toContain('未了结的计划/悬念');
    expect(thinking).not.toContain('局势只留末态');
    expect(system).toContain('【物品】');
    expect(system).not.toMatch(/\{\{\w+\}\}/);
  });

  it('only summary left is much smaller than the full prompt (token saving)', () => {
    const all = combined({});
    const onlySummary = combined({ items: false, npcs: false, scenes: false, situationPlans: false });
    expect(onlySummary.system).toContain('【摘要】');
    expect(onlySummary.system).not.toContain('【物品】');
    expect(onlySummary.system).not.toContain('【NPC 名册】');
    expect(onlySummary.system).not.toMatch(/\{\{\w+\}\}/);
    expect(onlySummary.system.length + onlySummary.user.length).toBeLessThan((all.system.length + all.user.length) * 0.6);
  });
});

describe('prompt modules: per-module custom rule override', () => {
  it('replaces only that module rule section and is dropped when the module is off', () => {
    apiSettings.moduleRulesByChar = { '': { items: 'CUSTOM_ITEM_RULE for {{user}}' } };
    const on = combined({ items: true });
    expect(on.system).toContain('CUSTOM_ITEM_RULE for User');
    expect(on.system).not.toContain('【物品】');
    expect(on.system).toContain('"items":');
    const off = combined({ items: false });
    expect(off.system).not.toContain('CUSTOM_ITEM_RULE');
  });
});

describe('prompt modules: saved built-in default still honours switches', () => {
  it('treats saved SUMMARY_PROMPT as built-in and applies module toggles', () => {
    apiSettings.prompts.summary = SUMMARY_PROMPT;
    apiSettings.promptModulesByChar = { '': { ...DEFAULT_PROMPT_MODULES, items: false } };
    expect(isBuiltinSummaryPrompt()).toBe(true);
    const parts = buildSummaryPrompt(baseArgs);
    expect(parts.system).not.toContain('"items":');
    expect(parts.system).not.toMatch(/\{\{\w+\}\}/);
  });

  it('custom full template is untouched by module switches', () => {
    apiSettings.prompts.summary = 'CUSTOM {{content}}';
    apiSettings.promptModulesByChar = { '': { ...DEFAULT_PROMPT_MODULES, items: false } };
    expect(isBuiltinSummaryPrompt()).toBe(false);
    const parts = buildSummaryPrompt(baseArgs);
    expect(parts.user).toContain('CUSTOM The current passage.');
  });
});

describe('filterDeltaByModules', () => {
  const fullDelta = (): SummaryDelta => ({
    summary: 'text',
    stateChanges: ['location', 'locationPath', 'scenes', 'protagonist', 'npcs', 'lifeDetails', 'items', 'sceneFocus', 'plans', 'vars'],
    location: 'Hall',
    locationPath: ['Hall'],
    scenes: { add: [{ path: ['Hall'], desc: 'x' }] },
    protagonist: { outfit: 'coat' },
    npcs: { update: [{ name: 'Alice', location: 'Hall', locationEvidence: 'she stood in the hall', follow: true, outfit: 'dress' }] },
    lifeDetails: { add: [{ subject: 'Alice', text: 'likes tea', topics: ['tea'], anchors: ['tea'] }] },
    items: { add: [{ name: 'Key', qty: 1, location: 'Hall' }] },
    sceneFocus: { situation: 'talk', participants: ['Alice'] },
    plans: { add: [{ kind: 'plan', content: 'meet' }] },
    vars: [{ op: 'set', path: 'a', value: 1 }],
  });

  it('all on keeps everything', () => {
    const out = filterDeltaByModules(fullDelta(), DEFAULT_PROMPT_MODULES);
    expect(out.items).toBeDefined();
    expect(out.npcs).toBeDefined();
    expect(out.location).toBe('Hall');
    expect(out.sceneFocus).toBeDefined();
    expect(out.plans).toBeDefined();
    expect(out.stateChanges).toEqual(fullDelta().stateChanges);
  });

  it('drops fields of disabled modules but keeps summary/time/vars', () => {
    const out = filterDeltaByModules(fullDelta(), { scenes: true, npcs: false, items: false, situationPlans: false });
    expect(out.summary).toBe('text');
    expect(out.vars).toHaveLength(1);
    expect(out.items).toBeUndefined();
    expect(out.protagonist).toBeUndefined();
    expect(out.npcs).toBeUndefined();
    expect(out.lifeDetails).toBeUndefined();
    expect(out.sceneFocus).toBeUndefined();
    expect(out.plans).toBeUndefined();
    expect(out.location).toBe('Hall');
    expect(out.stateChanges).toEqual(['location', 'locationPath', 'scenes', 'vars']);
  });

  it('scenes off strips location fields from npcs and items as well', () => {
    const out = filterDeltaByModules(fullDelta(), { scenes: false, npcs: true, items: true, situationPlans: true });
    expect(out.location).toBeUndefined();
    expect(out.locationPath).toBeUndefined();
    expect(out.scenes).toBeUndefined();
    const npc = out.npcs!.update![0] as unknown as Record<string, unknown>;
    expect(npc.location).toBeUndefined();
    expect(npc.locationEvidence).toBeUndefined();
    expect(npc.follow).toBeUndefined();
    expect(npc.outfit).toBe('dress');
    const item = out.items!.add![0] as unknown as Record<string, unknown>;
    expect(item.location).toBeUndefined();
    expect(item.name).toBe('Key');
    expect(out.stateChanges).not.toContain('location');
    expect(out.stateChanges).not.toContain('scenes');
    expect(out.stateChanges).toContain('npcs');
    expect(out.stateChanges).toContain('items');
  });

  it('does not mutate the input delta', () => {
    const delta = fullDelta();
    filterDeltaByModules(delta, { scenes: false, npcs: false, items: false, situationPlans: false });
    expect(delta.items).toBeDefined();
    expect(delta.npcs).toBeDefined();
    expect(delta.location).toBe('Hall');
  });
});


describe('MVU 变量接管:提示词附加段', () => {
  it('off by default: no MVU section, field or state block', () => {
    const { system, user, thinking } = combined({});
    expect(system).not.toContain('【MVU 变量】');
    expect(system).not.toContain('mvu_update');
    expect(user).not.toContain('MVU 当前变量');
    expect(thinking).not.toContain('MVU 变量');
  });

  it('on: appends rules, mvu_update output field and current stat_data block', () => {
    apiSettings.mvuTakeoverByChar = { '': true };
    apiSettings.promptModulesByChar = { '': { ...DEFAULT_PROMPT_MODULES } };
    const parts = buildSummaryPrompt({ ...baseArgs, mvuRules: 'MVU_RULE_SENTINEL {{user}}', mvuState: { 好感度: [66, '说明'] } });
    expect(parts.system).toContain('【MVU 变量】');
    expect(parts.system).toContain('MVU_RULE_SENTINEL');
    expect(parts.system).toContain('"mvu_update":');
    expect(parts.user).toContain('MVU 当前变量');
    expect(parts.user).toContain('"好感度"');
    const thinking = buildSummaryThinking(baseArgs.user);
    expect(thinking).toContain('MVU 变量');
    expect(thinking).not.toMatch(/\{\{\w+\}\}/);
  });

  it('uses the passed mvuRules verbatim (manual>auto precedence now enforced by engine before EJS render)', () => {
    apiSettings.mvuTakeoverByChar = { '': true };
    apiSettings.mvuRuleByChar = { '': 'MANUAL_MVU_RULE' };
    apiSettings.promptModulesByChar = {};
    // 1.5.43 起 engine 在调 buildSummaryPrompt 前就完成「手动优先于自动读取」的合并 + {{宏}} + EJS 渲染,
    // 所以这里传了 mvuRules 就直接用它;只有调用方没传(旧路径)才回落手动规则。
    const parts = buildSummaryPrompt({ ...baseArgs, mvuRules: 'AUTO_RULE_SENTINEL', mvuState: null });
    expect(parts.system).toContain('AUTO_RULE_SENTINEL');
    expect(parts.system).not.toContain('MANUAL_MVU_RULE');
    expect(parts.user).toContain('MVU 当前变量:未读到');
  });

  it('falls back to the manual rule when caller passes no mvuRules (legacy callers)', () => {
    apiSettings.mvuTakeoverByChar = { '': true };
    apiSettings.mvuRuleByChar = { '': 'MANUAL_MVU_RULE' };
    apiSettings.promptModulesByChar = {};
    const parts = buildSummaryPrompt({ ...baseArgs, mvuState: null });
    expect(parts.system).toContain('MANUAL_MVU_RULE');
    expect(parts.user).toContain('MVU 当前变量:未读到');
  });

  it('module filter keeps mvu_update for the MVU writer', () => {
    const delta: SummaryDelta = { summary: 's', items: { add: [{ name: 'Key', qty: 1 }] }, mvu_update: '<UpdateVariable>_.set(\'a\', 1);</UpdateVariable>' };
    const out = filterDeltaByModules(delta, { scenes: true, npcs: true, items: false, situationPlans: true });
    expect(out.items).toBeUndefined();
    expect(out.mvu_update).toContain('_.set');
  });
});


describe('模块解耦:场景关闭时 物品/角色 不再出现位置与随行规则', () => {
  it('scenes on: items and npcs include their location/follow sections', () => {
    const { system } = combined({});
    expect(system).toContain('九、随身与存放');
    expect(system).toContain('五、位置与随行');
    expect(system).toContain('六、定位证据');
  });

  it('scenes off: those sections disappear while items and npcs stay', () => {
    const { system } = combined({ scenes: false });
    expect(system).not.toContain('九、随身与存放');
    expect(system).not.toContain('五、位置与随行');
    expect(system).not.toContain('六、定位证据');
    expect(system).toContain('【物品】');
    expect(system).toContain('【NPC 名册】');
    expect(system).toContain('五、主要角色');
    expect(system).toContain('六、退场与复用');
  });

  it('situationPlans off: other modules no longer reference sceneFocus or plans fields', () => {
    const { system } = combined({ situationPlans: false });
    expect(system).not.toContain('sceneFocus');
    expect(system).not.toContain('【计划与悬念】');
    expect(system).not.toContain('【互动局势】');
    expect(system).toContain('【物品】');
    expect(system).toContain('【NPC 名册】');
  });

  it('npcs off: other modules no longer reference protagonist/npcs fields', () => {
    const { system } = combined({ npcs: false });
    expect(system).not.toContain('protagonist');
    expect(system).not.toContain('NPC 名册');
    expect(system).not.toContain('outfit 或对应 NPC');
    expect(system).toContain('【物品】');
  });
});
