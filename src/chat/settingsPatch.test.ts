import { afterEach, describe, expect, it } from 'vitest';
import { apiSettings } from '@/api/settings';
import { applySettingChanges, editableSettingsSnapshot, extractSettingsPatch } from './settingsPatch';

const saved = {
  items: apiSettings.injection.items,
  keepRecent: apiSettings.keepRecent,
  verbosity: apiSettings.verbosity,
  vector: apiSettings.vector?.enabled,
};

afterEach(() => {
  apiSettings.injection.items = saved.items;
  apiSettings.keepRecent = saved.keepRecent;
  apiSettings.verbosity = saved.verbosity;
  if (apiSettings.vector) apiSettings.vector.enabled = saved.vector;
});

describe('settingsPatch', () => {
  it('解析 <SettingsPatch> 块并去掉正文里的块', () => {
    const raw = '好的,我帮你关掉物品注入。\n<SettingsPatch>\n{"changes":[{"key":"injection.items","value":false,"reason":"不需要物品"}]}\n</SettingsPatch>';
    const r = extractSettingsPatch(raw);
    expect(r.clean).toBe('好的,我帮你关掉物品注入。');
    expect(r.changes).toEqual([{ key: 'injection.items', value: false, reason: '不需要物品' }]);
  });

  it('忽略未知键和类型不对的值', () => {
    const raw = '<SettingsPatch>{"changes":[{"key":"nope.x","value":true},{"key":"injection.items","value":"不是布尔"},{"key":"keepRecent","value":8}]}</SettingsPatch>';
    const r = extractSettingsPatch(raw);
    expect(r.changes).toEqual([{ key: 'keepRecent', value: 8, reason: undefined }]);
  });

  it('应用设置并记录旧值,可用来撤回', () => {
    apiSettings.injection.items = true;
    const res = applySettingChanges([
      { key: 'injection.items', value: false },
      { key: 'keepRecent', value: 6 },
    ]);
    expect(res.errors).toEqual([]);
    expect(apiSettings.injection.items).toBe(false);
    expect(apiSettings.keepRecent).toBe(6);
    expect(res.applied.map(a => a.oldValue)).toEqual([true, saved.keepRecent]);
  });

  it('快照包含常用可改设置', () => {
    const keys = editableSettingsSnapshot().map(s => s.key);
    expect(keys).toContain('injection.items');
    expect(keys).toContain('promptModules.items');
    expect(keys).toContain('autoSummaryEnabled');
    expect(keys).toContain('mvuTakeover');
  });
});
