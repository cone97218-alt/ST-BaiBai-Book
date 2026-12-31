import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { buildSessionAttachmentText, chatState, deleteMessage, deleteSession, historyContentFor, loadChatState, newSession, saveChatState, setSessionWorldbookFilter, switchSession } from './store';
import type { ChatItem } from './types';

const memByChat: Record<string, Record<string, unknown>> = {};

function setupTt(): void {
  (globalThis as unknown as { window: Record<string, unknown> }).window = {
    __TAURITAVERN__: {
      ready: Promise.resolve(),
      api: {
        chat: {
          current: {
            handle: () => {
              const id = context.getContext()?.getCurrentChatId?.() ?? 'default';
              const bucket = (memByChat[id] ??= {});
              return {
                store: {
                  getJson: async ({ key }: { key: string }) => bucket[key] ?? null,
                  setJson: async ({ key, value }: { key: string; value: unknown }) => {
                    bucket[key] = value;
                  },
                  deleteJson: async ({ key }: { key: string }) => {
                    delete bucket[key];
                  },
                  listKeys: async () => Object.keys(bucket),
                },
              };
            },
          },
        },
      },
    },
  };
}

function setupCtx(chatId: string): void {
  vi.spyOn(context, 'getContext').mockReturnValue({
    chat: [],
    chatMetadata: {},
    getCurrentChatId: () => chatId,
    saveMetadataDebounced: () => {},
    saveChat: async () => {},
  } as unknown as STContext);
}

beforeEach(() => {
  for (const k of Object.keys(memByChat)) delete memByChat[k];
  setupTt();
  setupCtx('chat-1');
  chatState.loaded = false;
  chatState.chatId = '';
  chatState.sessions = [];
  chatState.active = { free: '', correct: '', init: '' };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('对话记录持久化', () => {
  it('保存后重新加载能读回历史,继续对话时可用', async () => {
    chatState.chatId = 'chat-1';
    chatState.loaded = true;
    chatState.sessions = [
      {
        id: 's1',
        mode: 'free',
        title: '刚才问了什么',
        items: [
          { id: 'u1', role: 'user', content: '刚才问了什么', at: 1 },
          { id: 'a1', role: 'assistant', content: '你问了设定', at: 2 },
        ],
        createdAt: 1,
        updatedAt: 2,
      },
    ];
    chatState.active.free = 's1';
    await saveChatState();

    chatState.sessions = [];
    chatState.active = { free: '', correct: '', init: '' };
    chatState.loaded = false;
    await loadChatState(true);

    expect(chatState.sessions).toHaveLength(1);
    expect(chatState.sessions[0].items[0].content).toBe('刚才问了什么');
    expect(chatState.sessions[0].items[1].content).toBe('你问了设定');
    expect(chatState.active.free).toBe('s1');
  });

  it('换聊天后加载的是另一个聊天的记录,不串', async () => {
    chatState.chatId = 'chat-1';
    chatState.loaded = true;
    chatState.sessions = [
      {
        id: 's1',
        mode: 'free',
        title: '聊天一',
        items: [{ id: 'u1', role: 'user', content: '聊天一', at: 1 }],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    chatState.active.free = 's1';
    await saveChatState();

    setupCtx('chat-2');
    await loadChatState(true);
    expect(chatState.chatId).toBe('chat-2');
    expect(chatState.sessions).toEqual([]);
  });

  it('旧初始化结果缺少新字段时自动补齐,避免渲染报错', async () => {
    memByChat['chat-1'] = {
      threads: {
        version: 2,
        sessions: [
          {
            id: 's1',
            mode: 'init',
            title: '旧初始化',
            items: [
              { id: 'a1', role: 'assistant', content: '完成', at: 1, init: { rule: 'r', vars: null, fields: [], overlaps: [], note: 'n' } },
            ],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        active: { free: '', correct: '', init: 's1' },
      },
    };
    await loadChatState(true);
    expect(chatState.sessions[0].items[0].init?.worldbookEdits).toEqual([]);
    expect(chatState.sessions[0].items[0].init?.fields).toEqual([]);
  });

  it('旧版线程数据能迁移成会话', async () => {
    memByChat['chat-1'] = {
      threads: {
        version: 1,
        free: [{ id: 'u1', role: 'user', content: '旧对话', at: 1 }],
        correct: [],
        init: [],
      },
    };
    await loadChatState(true);
    expect(chatState.sessions).toHaveLength(1);
    expect(chatState.sessions[0].mode).toBe('free');
    expect(chatState.sessions[0].title).toBe('旧对话');
    expect(chatState.active.free).toBe(chatState.sessions[0].id);
  });
});

describe('多会话操作', () => {
  it('新建、切换、删除会话', async () => {
    chatState.chatId = 'chat-1';
    chatState.loaded = true;
    chatState.sessions = [
      {
        id: 's1',
        mode: 'free',
        title: '会话一',
        items: [{ id: 'u1', role: 'user', content: '会话一', at: 1 }],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    chatState.active.free = 's1';

    await newSession('free');
    expect(chatState.sessions.filter(s => s.mode === 'free')).toHaveLength(2);
    const newId = chatState.active.free;
    expect(newId).not.toBe('s1');

    await switchSession('free', 's1');
    expect(chatState.active.free).toBe('s1');

    await deleteSession('free', 's1');
    expect(chatState.sessions.filter(s => s.mode === 'free')).toHaveLength(1);
    expect(chatState.active.free).toBe(newId);
  });
});

describe('historyContentFor(多轮对话历史)', () => {
  const initItem = (extra: Record<string, unknown> = {}) =>
    ({
      id: 'a1',
      role: 'assistant',
      content: '已分析完成。',
      at: 1,
      init: {
        rule: '变量规则文本',
        vars: { json: { a: 1 }, meaning: '含义', rule: '规则' },
        fields: [{ path: 'a', meaning: '字段a', storyRelated: true, note: '' }],
        overlaps: ['重复1'],
        worldbookEdits: [
          { world: '书A', entry: '条目1', action: 'disable', content: '', reason: '已搬走' },
          { world: '书A', entry: '条目2', action: 'rewrite', content: '只剩剧情', reason: '删规则段' },
        ],
        note: '处理说明',
      },
      ...extra,
    }) as unknown as ChatItem;

  it('初始化结果默认发内容级摘要(不是整份 JSON),并带轮次标记', () => {
    const item = initItem();
    const text = historyContentFor(item, { round: 3, totalRounds: 3 });
    expect(text).toContain('第 3 轮模型 · 初始化结果摘要');
    expect(text).not.toContain('上一轮');
    expect(text).toContain('变量规则文本');
    expect(text).toContain('字段表(1 项)');
    expect(text).toContain('- a: 字段a');
    expect(text).toContain('世界书改写(共 2 条; 已写回 0 条, 未写回 2 条)');
    expect(text).toContain('改写后的新内容全文');
    expect(text).toContain('只剩剧情');
    expect(text).toContain('处理说明');
    expect(() => JSON.parse(text)).toThrow();
  });

  it('更早轮次用精简摘要并只标第几轮', () => {
    const item = initItem();
    const text = historyContentFor(item, { round: 2, totalRounds: 3 });
    expect(text).toContain('第 2 轮模型 · 初始化结果摘要');
    expect(text).not.toContain('上上轮');
    expect(text).not.toContain('上一轮');
    expect(text).toContain('字段表: 1 项(a)');
    expect(text).not.toContain('改写后的新内容全文');
  });

  it('已写回条目不重复贴新内容', () => {
    const item = initItem({ worldbookApplied: { '书A::条目1': true } });
    const text = historyContentFor(item, { round: 3, totalRounds: 3 });
    expect(text).toContain('书A › 条目1(禁用, 已写回');
    expect(text).toContain('书A › 条目2(改写, 未写回)');
    expect(text).toContain('改写后的新内容全文');
  });

  it('已写回的改写不再重复贴新内容全文,只给 diff', () => {
    const item = initItem({
      worldbookApplied: { '书A::条目1': true, '书A::条目2': true },
    });
    const text = historyContentFor(item, { round: 3, totalRounds: 3 });
    expect(text).toContain('书A › 条目2(改写, 已写回)');
    expect(text).toContain('已写回:新内容全文不重复贴');
    expect(text).not.toContain('改写后的新内容全文');
  });

  it('已写入设置(规则/变量模板)不重复贴内容,提示去上下文附加', () => {
    const item = initItem({ initApplied: { rule: true, vars: true } });
    const text = historyContentFor(item, { round: 3, totalRounds: 3 });
    expect(text).toContain('变量规则: 已写入 MVU 变量规则(共');
    expect(text).toContain('完整内容可在「上下文」里勾选附加');
    expect(text).not.toContain('变量规则文本');
    expect(text).toContain('自定义变量: 已覆盖当前变量模板(完整内容可在「上下文」里勾选附加)');
    expect(text).not.toContain('含义: 含义');
  });

  it('写回标记按世界书+条目匹配', () => {
    const item = initItem({ worldbookApplied: { '书A::条目1': true } });
    const text = historyContentFor(item);
    expect(text).toContain('已写回 1 条');
    expect(text).toContain('未写回 1 条');
  });

  it('分批结果只写本批内容:带进度/下一步,没做的项不写「未生成」', () => {
    const batch = {
      id: 'a9',
      role: 'assistant',
      content: '本批处理 1 条。',
      at: 1,
      init: {
        rule: '',
        vars: null,
        fields: [],
        overlaps: [],
        worldbookEdits: [{ world: '书A', entry: '条目1', action: 'disable', content: '', reason: '已搬走' }],
        progress: '第 2 批 · 世界书改写 1/3',
        next: '第 3 批:世界书改写 2/3(书A › 条目2)',
        note: '本批处理 1 条纯规则条目。',
      },
    } as unknown as ChatItem;
    const text = historyContentFor(batch, { round: 2, totalRounds: 2 });
    expect(text).toContain('进度: 第 2 批 · 世界书改写 1/3');
    expect(text).toContain('下一步: 第 3 批:世界书改写 2/3(书A › 条目2)');
    expect(text).not.toContain('变量规则: 未生成');
    expect(text).not.toContain('字段表: 0 项');
    expect(text).not.toContain('自定义变量: 未生成');
    expect(text).toContain('世界书改写(共 1 条');
  });

  it('勾选的完整块放进【用户附加的完整资料】,摘要只留指针', async () => {
    const ruleOnly = initItem({ carryKeys: ['rule'] });
    const t1 = historyContentFor(ruleOnly);
    expect(t1).toContain('完整内容已附在【用户附加的完整资料】中');
    expect(t1).not.toContain('变量规则文本');
    const s1 = await buildSessionAttachmentText({
      id: 's',
      mode: 'init',
      title: '',
      items: [{ id: 'u1', role: 'user', content: 'x', at: 1 }, ruleOnly],
      createdAt: 1,
      updatedAt: 1,
      attachments: [],
    });
    expect(s1).toContain('【用户附加的完整资料】');
    expect(s1).toContain('第 1 轮模型 · 变量规则');
    expect(s1).toContain('变量规则文本');

    const oneEdit = initItem({ carryKeys: ['wb:1'] });
    const s2 = await buildSessionAttachmentText({
      id: 's',
      mode: 'init',
      title: '',
      items: [{ id: 'u1', role: 'user', content: 'x', at: 1 }, oneEdit],
      createdAt: 1,
      updatedAt: 1,
      attachments: [],
    });
    expect(s2).toContain('只剩剧情');
    expect(s2).toContain('条目2');
    expect(s2).not.toContain('条目1');
    expect(s2).not.toContain('变量规则文本');

    const oneField = initItem({ carryKeys: ['field:0'] });
    const s3 = await buildSessionAttachmentText({
      id: 's',
      mode: 'init',
      title: '',
      items: [{ id: 'u1', role: 'user', content: 'x', at: 1 }, oneField],
      createdAt: 1,
      updatedAt: 1,
      attachments: [],
    });
    expect(s3).toContain('"路径":"a"');
  });

  it('纠正结果带说明与命令;普通消息原样返回', () => {
    const proposal = {
      id: 'a2',
      role: 'assistant',
      content: "_.set('a', 1);",
      at: 1,
      proposal: { command: "_.set('a', 1);", explanation: '改好了', floor: 1, oldCommand: '' },
    } as unknown as ChatItem;
    expect(JSON.parse(historyContentFor(proposal))).toEqual({ 说明: '改好了', 变量命令: "_.set('a', 1);" });
    const plain = { id: 'u1', role: 'user', content: ' 你好 ', at: 1 } as unknown as ChatItem;
    expect(historyContentFor(plain)).toBe('你好');
  });
});

describe('执行反馈', () => {
  it('初始化结果里写回/写入设置/世界书范围被应用后明确告诉模型', () => {
    const item = {
      id: 'a1',
      role: 'assistant',
      content: '已分析完成。',
      at: 1,
      init: {
        rule: '变量规则文本',
        vars: { json: { a: 1 }, meaning: '含义', rule: '规则' },
        fields: [],
        overlaps: [],
        worldbookEdits: [{ world: '书A', entry: '条目1', action: 'disable', content: '', reason: '' }],
        note: '处理说明',
      },
      worldbookApplied: { '书A::条目1': true },
      initApplied: { rule: true, vars: true },
      worldbookPick: { keep: ['书A::#1'], labels: { '书A::#1': '书A › 条目1' }, reason: '', applied: true },
    } as unknown as ChatItem;
    const text = historyContentFor(item, { round: 2, totalRounds: 3 });
    expect(text).toContain('用户已执行：把你的变量规则写入 MVU 变量规则');
    expect(text).toContain('用户已执行：把你的自定义变量模板覆盖到当前变量模板');
    expect(text).toContain('用户已执行：把你的世界书改写写回世界书 1 条');
    expect(text).toContain('用户已执行：按你的建议把本会话世界书范围调整为保留 1 条(书A › 条目1)');
  });

  it('普通回复与纠正结果后也附执行反馈', () => {
    const plain = {
      id: 'a1',
      role: 'assistant',
      content: '已处理',
      at: 1,
      settingsProposal: { changes: [{ key: 'injection.items', value: false }], applied: true, appliedChanges: [{ key: 'injection.items', label: '物品注入', oldValue: true, newValue: false }] },
    } as unknown as ChatItem;
    expect(historyContentFor(plain)).toContain('用户已执行：应用了你建议的设置修改(物品注入: true→false)');
    const prop = {
      id: 'a2',
      role: 'assistant',
      content: "_.set('a',1);",
      at: 1,
      proposal: { command: "_.set('a',1);", explanation: '改好', floor: 1, oldCommand: '', applied: true },
    } as unknown as ChatItem;
    expect(historyContentFor(prop)).toContain('用户已执行：确认覆盖并写回了该楼变量命令');
  });
});

describe('删除消息级联截断', () => {
  it('删除某条消息会把它和后面的消息一起删掉', async () => {
    setupTt();
    memByChat['chat-1'] = {
      threads: {
        version: 2,
        sessions: [
          {
            id: 's1',
            mode: 'free',
            title: '会话',
            items: [
              { id: 'u1', role: 'user', content: '1', at: 1 },
              { id: 'a1', role: 'assistant', content: '2', at: 2 },
              { id: 'u2', role: 'user', content: '3', at: 3 },
              { id: 'a2', role: 'assistant', content: '4', at: 4 },
            ],
            createdAt: 1,
            updatedAt: 4,
          },
        ],
        active: { free: 's1', correct: '', init: '' },
      },
    };
    await loadChatState(true);
    chatState.mode = 'free';
    await deleteMessage('free', 'u2');
    expect(chatState.sessions[0].items.map(i => i.id)).toEqual(['u1', 'a1']);
  });
});

describe('上一轮发送给 AI 的全文(getLastSentRequest)', () => {
  it('发送后记录系统提示词各模块与对话历史;删除会话时清理', async () => {
    const client = await import('@/api/client');
    const store = await import('./store');
    vi.spyOn(client, 'mainApiAvailable').mockReturnValue(true);
    vi.spyOn(client, 'requestViaMainApi').mockResolvedValue('收到');
    chatState.chatId = 'chat-1';
    chatState.loaded = true;
    chatState.mode = 'free';
    chatState.sessions = [];
    chatState.active = { free: '', correct: '', init: '' };

    await store.sendMessage('你好');
    const sent = store.getLastSentRequest();
    expect(sent).toBeTruthy();
    expect(sent!.mode).toBe('free');
    expect(sent!.blocks.map(b => b.title)).toContain('系统提示词');
    expect(sent!.blocks.map(b => b.title)).toContain('当前设置');
    expect(sent!.history).toHaveLength(1);
    expect(sent!.history[0]).toMatchObject({ role: 'user', label: '第 1 轮用户' });
    expect(sent!.history[0].content).toBe('【第 1 轮用户】\n你好');
    // 系统提示词各模块拼回去就是实际发送的 system 内容
    const joined = sent!.blocks.map(b => b.content).join('\n\n');
    expect(joined).toContain('【当前设置】');

    const sid = chatState.active.free;
    await store.deleteSession('free', sid);
    expect(store.getLastSentRequest(sid)).toBeNull();
  });
});
