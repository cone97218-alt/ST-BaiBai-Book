import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiSettings } from '@/api/settings';
import { applyWorldbookEdits, formatWorldbooksForPrompt, isDynamicMacro, readFullWorldbooks, restoreWorldbookBackup, stripBaibaiTitlePrefix, stripLegacyWorldbookTitlePrefixes, undoWorldbookLogEntry, worldbookEntryAllowed, worldbookEntryKey } from './worldbook';

const mem: Record<string, unknown> = {};

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as unknown as { window?: unknown }).window;
  for (const k of Object.keys(mem)) delete mem[k];
});

function setupTt(): void {
  (globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURITAVERN__: {
      ready: Promise.resolve(),
      api: {
        chat: {
          current: {
            handle: () => ({
              store: {
                getJson: async ({ key }: { key: string }) => mem[key] ?? null,
                setJson: async ({ key, value }: { key: string; value: unknown }) => {
                  mem[key] = value;
                },
                deleteJson: async ({ key }: { key: string }) => {
                  delete mem[key];
                },
                listKeys: async () => Object.keys(mem),
              },
            }),
          },
        },
      },
    },
  };
}

function setupWorldbook(entries: Record<string, unknown>[]): { update: ReturnType<typeof vi.fn> } {
  const update = vi.fn(async (_name: string, updater: (wb: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    entries.splice(0, entries.length, ...updater(entries));
  });
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window ?? {};
  w.TavernHelper = {
    getCharWorldbookNames: () => ({ primary: '书A', additional: [] }),
    getWorldbook: async (_name: string) => JSON.parse(JSON.stringify(entries)),
    updateWorldbookWith: update,
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window = w;
  return { update };
}

describe('applyWorldbookEdits 写回世界书', () => {
  it('按条目名改写内容与禁用条目,保留其它字段', async () => {
    setupTt();
    const entries = [
      { name: '变量规则', content: '旧规则', enabled: true, uid: 1 },
      { name: '人物设定', content: '规则 + 剧情', enabled: true, uid: 2 },
      { name: '无关条目', content: '别动', enabled: true, uid: 3 },
    ];
    const { update } = setupWorldbook(entries);

    const res = await applyWorldbookEdits([
      { world: '书A', entry: '变量规则', action: 'disable', content: '', reason: '已搬走' },
      { world: '书A', entry: '人物设定', action: 'rewrite', content: '只剩剧情', reason: '删规则段' },
    ]);

    expect(res.ok).toBe(true);
    expect(res.applied).toBe(2);
    expect(res.backupId).toBeTruthy();
    expect(update).toHaveBeenCalledTimes(1);
    expect(entries[0]).toMatchObject({ name: '变量规则', enabled: false, uid: 1 });
    expect(entries[1]).toMatchObject({ name: '人物设定', content: '只剩剧情', enabled: true, uid: 2 });
    expect(entries[2]).toMatchObject({ name: '无关条目', content: '别动' });
  });

  it('找不到条目时报告错误且不写入', async () => {
    setupTt();
    const entries = [{ name: '存在', content: 'x', enabled: true }];
    const { update } = setupWorldbook(entries);

    const res = await applyWorldbookEdits([
      { world: '书A', entry: '不存在', action: 'rewrite', content: 'y', reason: '' },
    ]);

    expect(res.ok).toBe(false);
    expect(res.applied).toBe(0);
    expect(res.errors.join('')).toContain('没找到条目');
    expect(update).not.toHaveBeenCalled();
  });

  it('支持删除条目与改标题,撤回时补回被删条目并还原标题', async () => {
    setupTt();
    const entries = [
      { name: '变量规则', content: '规则', enabled: true, uid: 1 },
      { name: '人物设定', content: '设定', enabled: true, uid: 2 },
    ];
    setupWorldbook(entries);
    const res = await applyWorldbookEdits([
      { world: '书A', entry: '变量规则', action: 'delete', content: '', reason: '' },
      { world: '书A', entry: '人物设定', action: 'disable', content: '', reason: '' },
    ]);
    expect(res.ok).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: '人物设定', enabled: false, uid: 2 });

    const undo = await restoreWorldbookBackup(res.backupId!, [
      { world: '书A', entry: '变量规则' },
      { world: '书A', entry: '人物设定' },
    ]);
    expect(undo.ok).toBe(true);
    expect(entries).toHaveLength(2);
    expect(entries.find(e => e.uid === 1)).toMatchObject({ name: '变量规则', content: '规则', enabled: true });
    expect(entries.find(e => e.uid === 2)).toMatchObject({ name: '人物设定', content: '设定', enabled: true });
  });

  it('条目没有 uid 时撤回也能还原标题与内容', async () => {
    setupTt();
    const entries = [
      { name: '变量规则', content: '旧规则', enabled: true },
      { name: '人物设定', content: '规则 + 剧情', enabled: true },
    ];
    setupWorldbook(entries);
    const res = await applyWorldbookEdits([
      { world: '书A', entry: '变量规则', action: 'rewrite', content: '新规则', reason: '' },
      { world: '书A', entry: '人物设定', action: 'disable', content: '', reason: '' },
    ]);
    expect(res.ok).toBe(true);
    expect(entries[0]).toMatchObject({ name: '变量规则', content: '新规则' });
    expect(entries[1]).toMatchObject({ name: '人物设定', enabled: false });

    const undo = await restoreWorldbookBackup(res.backupId!, [
      { world: '书A', entry: '变量规则' },
      { world: '书A', entry: '人物设定' },
    ]);
    expect(undo.ok).toBe(true);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ name: '变量规则', content: '旧规则', enabled: true });
    expect(entries[1]).toMatchObject({ name: '人物设定', content: '规则 + 剧情', enabled: true });
  });

  it('ST 原始 comment 标题格式:撤回还原 comment 标题', async () => {
    setupTt();
    const entries = [{ comment: '旧标题', content: '旧内容', disable: false, uid: 7 }];
    setupWorldbook(entries);
    const res = await applyWorldbookEdits([{ world: '书A', entry: '旧标题', action: 'rewrite', content: '新内容', reason: '' }]);
    expect(res.ok).toBe(true);
    expect(entries[0]).toMatchObject({ comment: '旧标题', content: '新内容' });

    const undo = await restoreWorldbookBackup(res.backupId!, [{ world: '书A', entry: '旧标题' }]);
    expect(undo.ok).toBe(true);
    expect(entries[0]).toMatchObject({ comment: '旧标题', content: '旧内容', disable: false, uid: 7 });
  });

  it('按备份撤回写回', async () => {
    setupTt();
    const entries = [
      { name: '变量规则', content: '旧规则', enabled: true, uid: 1 },
      { name: '人物设定', content: '规则 + 剧情', enabled: true, uid: 2 },
    ];
    setupWorldbook(entries);
    const res = await applyWorldbookEdits([
      { world: '书A', entry: '变量规则', action: 'disable', content: '', reason: '' },
      { world: '书A', entry: '人物设定', action: 'rewrite', content: '只剩剧情', reason: '' },
    ]);
    expect(res.ok).toBe(true);
    expect(entries[0].enabled).toBe(false);

    const undo = await restoreWorldbookBackup(res.backupId!, [
      { world: '书A', entry: '变量规则' },
      { world: '书A', entry: '人物设定' },
    ]);
    expect(undo.ok).toBe(true);
    expect(undo.restored).toBe(2);
    expect(entries[0]).toMatchObject({ name: '变量规则', content: '旧规则', enabled: true });
    expect(entries[1]).toMatchObject({ name: '人物设定', content: '规则 + 剧情', enabled: true });
  });
});

describe('readFullWorldbooks 读取范围', () => {
  it('只读当前角色绑定的世界书,不读全局/聊天世界书', async () => {
    const books: Record<string, unknown[]> = {
      角色主书: [{ name: '主条目', content: '主内容', enabled: true }],
      角色附加书: [{ name: '附加条目', content: '附加内容', enabled: false }],
      全局书: [{ name: '全局条目', content: '全局内容', enabled: true }],
      聊天书: [{ name: '聊天条目', content: '聊天内容', enabled: true }],
    };
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      TavernHelper: {
        getCharWorldbookNames: () => ({ primary: '角色主书', additional: ['角色附加书'] }),
        getGlobalWorldbookNames: () => ['全局书'],
        getChatWorldbookName: () => '聊天书',
        getWorldbook: async (name: string) => books[name] ?? [],
      },
    };
    const dump = await readFullWorldbooks();
    expect(dump.worlds).toEqual(['角色主书', '角色附加书']);
    expect(dump.entries.map(e => e.name)).toEqual(['主条目', '附加条目']);
    expect(dump.entries[1].enabled).toBe(false);
  });
});


describe('isDynamicMacro 动态宏识别', () => {
  it('随机/骰子/时间/改变量宏都识别为动态', () => {
    for (const m of [
      '{{roll:1d20}}',
      '{{roll 1d20}}',
      '{{d20}}',
      '{{1d6+2}}',
      '{{random::a::b}}',
      '{{pick::a::b}}',
      '{{time}}',
      '{{date}}',
      '{{isotime}}',
      '{{setvar::x::1}}',
      '{{addvar::x::1}}',
      '{{incvar::x}}',
      '{{decvar::x}}',
      '{{setglobalvar::x::1}}',
      '{{deletevar::x}}',
    ]) {
      expect(isDynamicMacro(m), m).toBe(true);
    }
  });

  it('只读/静态宏不当作动态宏', () => {
    for (const m of ['{{user}}', '{{char}}', '{{persona}}', '{{description}}', '{{getvar::x}}', '{{getglobalvar::x}}']) {
      expect(isDynamicMacro(m), m).toBe(false);
    }
  });
});

describe('会话世界书过滤键稳定性(标题加【柏宝书】前缀后不丢条目)', () => {
  it('有 uid 时键用 uid,改名不影响', () => {
    const before = worldbookEntryKey('书A', 'B', 12);
    const after = worldbookEntryKey('书A', '【柏宝书】B', 12);
    expect(before).toBe('书A::#12');
    expect(after).toBe(before);
    expect(worldbookEntryAllowed([before], '书A', '【柏宝书】B', 12)).toBe(true);
  });

  it('旧数据按名字存的键:改名前、改名后(带前缀)都能命中', () => {
    const legacy = ['书A::B'];
    expect(worldbookEntryAllowed(legacy, '书A', 'B', 12)).toBe(true);
    expect(worldbookEntryAllowed(legacy, '书A', '【柏宝书】B', 12)).toBe(true);
    expect(worldbookEntryAllowed(['书A::#12'], '书A', 'B', 12)).toBe(true);
    expect(worldbookEntryAllowed(['书A::#12'], '书A', '别的条目', 99)).toBe(false);
  });

  it('去前缀工具', () => {
    expect(stripBaibaiTitlePrefix('【柏宝书】B')).toBe('B');
    expect(stripBaibaiTitlePrefix('B')).toBe('B');
  });
});

describe('世界书修改记录单条撤回', () => {
  it('按记录里的 backupId 恢复条目并标记已撤回', async () => {
    setupTt();
    const entries = [
      { name: 'A', content: '旧A', enabled: true, uid: 1 },
      { name: 'B', content: '旧B', enabled: true, uid: 2 },
    ];
    setupWorldbook(entries);
    const res = await applyWorldbookEdits([
      { world: '书A', entry: 'A', action: 'rewrite', content: '新A', reason: '' },
      { world: '书A', entry: 'B', action: 'disable', content: '', reason: '' },
    ]);
    expect(res.ok).toBe(true);
    apiSettings.worldbookLog = [
      { id: 'log1', at: 1, world: '书A', entry: 'A', action: 'rewrite', backupId: res.backupId! },
      { id: 'log2', at: 1, world: '书A', entry: 'B', action: 'disable', backupId: res.backupId! },
    ];
    const undo = await undoWorldbookLogEntry('log1');
    expect(undo.ok).toBe(true);
    expect(entries[0]).toMatchObject({ name: 'A', content: '旧A', enabled: true });
    // 另一条没被撤回
    expect(entries[1]).toMatchObject({ name: 'B', enabled: false });
    expect(apiSettings.worldbookLog.find(e => e.id === 'log1')?.undone).toBe(true);
    expect(apiSettings.worldbookLog.find(e => e.id === 'log2')?.undone).toBeFalsy();
    apiSettings.worldbookLog = [];
  });
});

describe('清理旧【柏宝书】标题前缀', () => {
  it('只还原标题,不改正文和启用状态', async () => {
    setupTt();
    const entries = [
      { name: '【柏宝书】变量规则', content: '内容', enabled: false, uid: 1 },
      { name: '人物设定', content: '设定', enabled: true, uid: 2 },
    ];
    setupWorldbook(entries);
    const res = await stripLegacyWorldbookTitlePrefixes();
    expect(res.ok).toBe(true);
    expect(res.fixed).toBe(1);
    expect(entries[0]).toMatchObject({ name: '变量规则', content: '内容', enabled: false });
    expect(entries[1]).toMatchObject({ name: '人物设定', enabled: true });
  });
});

describe('formatWorldbooksForPrompt 范围说明', () => {
  const entry = (name: string, enabled: boolean) => ({ world: '书A', name, enabled, content: `${name}内容`, uid: name });

  it('按会话筛选后写清「共 50 条、本次提供 7 条」,不把子集说成全部', () => {
    const dump = { worlds: ['书A'], entries: [entry('条目1', true), entry('条目2', false)] };
    const text = formatWorldbooksForPrompt(dump, { total: 50, totalEnabled: 30, filtered: true });
    expect(text).toContain('角色绑定的世界书共 50 条(条目自身启用 30 条、禁用 20 条)');
    expect(text).toContain('本会话的世界书范围只勾选了其中 2 条');
    expect(text).toContain('另外 48 条本次没有发给你,但它们仍然存在');
    expect(text).toContain('条目:条目1');
    expect(text).toContain('状态:禁用');
  });

  it('没有筛选时写明本次列出全部条目', () => {
    const dump = { worlds: ['书A'], entries: [entry('条目1', true)] };
    const text = formatWorldbooksForPrompt(dump, { total: 1, totalEnabled: 1, filtered: false });
    expect(text).toContain('角色绑定的世界书共 1 条(条目自身启用 1 条、禁用 0 条)');
    expect(text).toContain('本会话没有限制范围,下面列出全部 1 条');
  });
});
