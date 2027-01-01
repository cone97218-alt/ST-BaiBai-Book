import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as context from '@/st/context';
import type { STContext, STMessage, WorldInfoEntry } from '@/st/context';
import { apiSettings } from '@/api/settings';
import { fetchWorldInfo, renderWorldInfoText } from './engine';

const msg = (isUser: boolean): STMessage => ({
  name: isUser ? 'User' : 'Char',
  is_user: isUser,
  is_system: false,
  mes: 'text',
});

function entry(comment: string, content: string, uid = 1): WorldInfoEntry {
  return { world: 'Book', comment, content, uid, position: 0, order: 100 };
}

let prepareCalls: Array<{ env: Record<string, unknown>; floor: number | undefined }>;
let evalCalls: Array<{ text: string; env: Record<string, unknown> }>;

beforeEach(() => {
  prepareCalls = [];
  evalCalls = [];
  vi.spyOn(context, 'getContext').mockReturnValue({
    chat: [msg(false), msg(true), msg(false)],
    name1: 'User',
    name2: 'Char',
    getCurrentChatId: () => 'c1',
  } as STContext);
  // 假 EjsTemplate:记录 prepareContext 的 env/floor,按文本内容返回渲染结果
  vi.spyOn(context, 'getEjsTemplate').mockReturnValue({
    prepareContext: async (env: Record<string, unknown> = {}, floor?: number) => {
      prepareCalls.push({ env, floor });
      return { ...env };
    },
    evalTemplate: async (text: string, env?: Record<string, unknown> | null) => {
      evalCalls.push({ text, env: env ?? {} });
      if (text.includes('COND_HIDE')) return '   ';
      if (text.includes('COND_SHOW')) return '显示内容';
      return text.replace(/<%.*?%>/g, '');
    },
  });
});

afterEach(() => {
  apiSettings.renderWorldInfoTemplates = true;
  vi.restoreAllMocks();
});

describe('fetchWorldInfo: 世界书 EJS(提示词模板)兼容', () => {
  it('按 stateFloor 把 message_id / runID 传给模板插件,并丢弃渲染为空的条目', async () => {
    const entries = [
      entry('条件条目', '<% if (getvar("stat_data.x") > 0) { %>COND_SHOW<% } %>', 1),
      entry('隐藏条目', '<% if (getvar("stat_data.x") > 99) { %>COND_HIDE<% } %>', 2),
      entry('普通条目', '纯文本内容', 3),
    ];
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(async () => ({ allActivatedEntries: new Set(entries) }));

    const out = await fetchWorldInfo([msg(false), msg(true), msg(false)], [2], 'User', 'Char', undefined, { stateFloor: 1 });

    expect(out).toContain('显示内容');
    expect(out).not.toContain('COND_');
    expect(out).not.toContain('隐藏条目');
    expect(out).toContain('纯文本内容');
    // 每条带 <% 的条目各调一次 prepareContext,env 必须带 world_info + message_id + runID
    const cond = prepareCalls.find(c => (c.env.world_info as WorldInfoEntry | undefined)?.comment === '条件条目');
    expect(cond).toBeTruthy();
    expect(cond!.floor).toBe(1);
    expect(cond!.env.message_id).toBe(1);
    expect(typeof cond!.env.runID).toBe('number');
    // 同一批渲染串行执行(不会并发调用 prepareContext)
    expect(evalCalls.length).toBe(2);
  });

  it('stateFloor=latest 时不带 message_id(模板插件默认取最新楼)', async () => {
    const entries = [entry('条件条目', '<% if (1) { %>COND_SHOW<% } %>', 1)];
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(async () => ({ allActivatedEntries: new Set(entries) }));

    await fetchWorldInfo([msg(false), msg(true), msg(false)], [1, 2], 'User', 'Char', undefined, { stateFloor: 'latest' });

    expect(prepareCalls[0].env.message_id).toBeUndefined();
    expect(prepareCalls[0].floor).toBeUndefined();
  });

  it('省略 stateFloor 时默认取最后一个 target 楼', async () => {
    const entries = [entry('条件条目', '<% if (1) { %>COND_SHOW<% } %>', 1)];
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(async () => ({ allActivatedEntries: new Set(entries) }));

    await fetchWorldInfo([msg(false), msg(true), msg(false)], [1, 2], 'User', 'Char');

    expect(prepareCalls[0].floor).toBe(2);
    expect(prepareCalls[0].env.message_id).toBe(2);
  });

  it('关闭「世界书渲染模板与宏」时不执行 EJS,保留原文', async () => {
    apiSettings.renderWorldInfoTemplates = false;
    const entries = [entry('条件条目', '<% if (1) { %>COND_SHOW<% } %>', 1)];
    vi.spyOn(context, 'getCheckWorldInfo').mockResolvedValue(async () => ({ allActivatedEntries: new Set(entries) }));

    const out = await fetchWorldInfo([msg(false), msg(true), msg(false)], [2], 'User', 'Char', undefined, { stateFloor: 1 });

    expect(out).toContain('COND_SHOW');
    expect(prepareCalls).toHaveLength(0);
  });
});

describe('renderWorldInfoText: 非条目文本(MVU 变量更新规则)的宏+EJS 渲染', () => {
  it('执行 EJS 并把 floor 传成 message_id(读那一楼的变量快照)', async () => {
    const out = await renderWorldInfoText('<% if (getvar("stat_data.x") > 0) { %>COND_SHOW<% } %>', 2);
    expect(out).toBe('显示内容');
    expect(prepareCalls[0].env.message_id).toBe(2);
    expect(prepareCalls[0].floor).toBe(2);
  });

  it('无 EJS 标签的纯文本不调模板插件;floor 省略时不带 message_id(默认最新楼)', async () => {
    expect(await renderWorldInfoText('纯规则文本')).toBe('纯规则文本');
    expect(prepareCalls).toHaveLength(0);
    await renderWorldInfoText('<% if (1) { %>X<% } %>');
    expect(prepareCalls[0].env.message_id).toBeUndefined();
    expect(prepareCalls[0].floor).toBeUndefined();
  });
});
