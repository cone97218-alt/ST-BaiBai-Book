import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as settings from '@/api/settings';
import * as context from '@/st/context';
import type { STContext, STMessage } from '@/st/context';
import { applyMvuUpdateForFloor, clearMvuManualFlag, collectMvuUpdateEntries, detectMvuStorage, getLastMvuWrite, isMvuBridgeAvailable, readCurrentMvuEditable, recomputeMvuFrom, restoreMvuCommandForFloor, writeCurrentMvuEditable } from './mvuSync';

/* ============ 测试用假环境:window.Mvu / window.TavernHelper / ST context ============ */

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

interface FakeMvuData {
  stat_data: Record<string, unknown>;
  display_data?: Record<string, unknown>;
  delta_data?: Record<string, unknown>;
  schema?: unknown;
}

/** 假 MVU:消息级变量存 Map;parseMessage 认极简命令 "add <key> <n>"(演示用) */
function makeFakeMvu() {
  const store = new Map<number, FakeMvuData>();
  const mvu = {
    events: { VARIABLE_UPDATE_ENDED: 'mag_variable_update_ended' },
    getMvuData(opt: { type: string; message_id?: number }) {
      if (opt.type !== 'message') return {};
      const d = store.get(Number(opt.message_id));
      return d ? clone(d) : {};
    },
    replaceMvuData(data: FakeMvuData, opt: { type: string; message_id?: number }) {
      if (opt.type !== 'message') return;
      store.set(Number(opt.message_id), clone(data));
    },
    async parseMessage(text: string, old: FakeMvuData) {
      const next = clone(old);
      const m = /^add\s+(\S+)\s+(-?\d+)$/.exec(text.trim());
      if (m) {
        const cur = Number(next.stat_data[m[1]] ?? 0);
        next.stat_data[m[1]] = cur + Number(m[2]);
        next.delta_data = { [m[1]]: `${cur}->${next.stat_data[m[1]]}` };
      }
      return next;
    },
  };
  return { store, mvu };
}

function makeFakeTh() {
  return {
    setChatMessages: vi.fn(async () => undefined),
    refreshOneMessage: vi.fn(async () => undefined),
    getWorldbookNames: vi.fn(() => [] as string[]),
    getWorldbook: vi.fn(async (_name: string) => [] as unknown[]),
    getCharWorldbookNames: vi.fn((_name: string) => ({ primary: 'CardBook', additional: ['ExtraBook'] })),
    getGlobalWorldbookNames: vi.fn(() => ['GlobalBook']),
    getChatWorldbookName: vi.fn((_name: string) => 'ChatBook'),
  };
}

interface FakeCtx {
  chat: STMessage[];
  chatMetadata: Record<string, unknown>;
  characters?: { name?: string; avatar?: string }[];
  characterId?: number | string;
  groupId?: string;
  getCurrentChatId: () => string;
  saveMetadataDebounced: ReturnType<typeof vi.fn>;
  saveChat: ReturnType<typeof vi.fn>;
  eventSource: { emit: ReturnType<typeof vi.fn> };
}

function makeCtx(chat: STMessage[]): FakeCtx {
  return {
    chat,
    chatMetadata: {},
    getCurrentChatId: () => 'chat-1',
    saveMetadataDebounced: vi.fn(),
    saveChat: vi.fn(),
    eventSource: { emit: vi.fn() },
  };
}

function msg(isUser: boolean, extra: Record<string, unknown> = {}, swipe = 0): STMessage {
  return {
    name: isUser ? 'User' : 'Character',
    is_user: isUser,
    is_system: false,
    mes: 'text',
    swipe_id: swipe,
    extra,
    ...(isUser ? {} : {}),
  } as STMessage;
}

function leafWithUpdate(update: string, swipe = 0): Record<string, unknown> {
  return { bbs_leaf: { id: 'leaf', text: 'summary', delta: { mvuUpdate: update }, swipe, createdAt: 0, updatedAt: 0, v: 1 } };
}

let fakeMvu: ReturnType<typeof makeFakeMvu>;
let fakeTh: ReturnType<typeof makeFakeTh>;
let ctx: FakeCtx;

beforeEach(() => {
  fakeMvu = makeFakeMvu();
  fakeTh = makeFakeTh();
  (globalThis as unknown as { window?: unknown }).window = { Mvu: fakeMvu.mvu, TavernHelper: fakeTh };
  vi.spyOn(settings, 'engineActiveHere').mockReturnValue(true);
  vi.spyOn(settings, 'isMvuTakeoverHere').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function useCtx(chat: STMessage[], meta: Record<string, unknown> = {}, character?: { name?: string; avatar?: string }): void {
  ctx = makeCtx(chat);
  ctx.chatMetadata = meta;
  if (character) {
    ctx.characters = [character];
    ctx.characterId = 0;
  }
  vi.spyOn(context, 'getContext').mockReturnValue(ctx as unknown as STContext);
}

describe('recomputeMvuFrom: 写回与重放', () => {
  it('把本楼 mvuUpdate 应用到本楼变量并只刷新一次', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 0 } });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 5 });
    expect(fakeMvu.store.get(0)!.stat_data).toEqual({ a: 0 }); // 前面楼层不动
    expect(fakeTh.setChatMessages).toHaveBeenCalledTimes(1);
    expect(fakeTh.setChatMessages).toHaveBeenCalledWith([{ message_id: 1 }], { refresh: 'affected' });
  });

  it('mvuUpdate 为空或数值没变时不写、不刷新', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate(''))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 0 } });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([]);
    expect(fakeTh.setChatMessages).not.toHaveBeenCalled();
  });

  it('多楼按顺序重放:后楼基于前楼结果,值未变的中间楼不写', async () => {
    const chat = [
      msg(true),
      msg(false, leafWithUpdate('add a 5')),
      msg(false), // 无更新:沿用上一楼
      msg(false, leafWithUpdate('add a 2')),
    ];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 0 } });
    fakeMvu.store.set(2, { stat_data: { a: 5 } });
    fakeMvu.store.set(3, { stat_data: { a: 5 } });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1, 3]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 5 });
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 5 });
    expect(fakeMvu.store.get(3)!.stat_data).toEqual({ a: 7 });
    expect(fakeTh.setChatMessages).toHaveBeenCalledWith(
      [{ message_id: 1 }, { message_id: 3 }],
      { refresh: 'affected' },
    );
  });

  it('翻页/ swipe 不匹配的旧叶子不参与重放', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 9', 1), 0)];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 0 } });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 0 });
  });

  it('没有 MVU 变量的楼层跳过,不改变基准', async () => {
    const chat = [msg(true), msg(false), msg(false, leafWithUpdate('add a 3'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    // 第 1 楼没有变量
    fakeMvu.store.set(2, { stat_data: { a: 0 } });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([2]);
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 3 });
  });

  it('未开启接管或未检测到 MVU 时直接返回空', async () => {
    useCtx([msg(true), msg(false, leafWithUpdate('add a 5'))]);
    fakeMvu.store.set(1, { stat_data: { a: 0 } });

    vi.spyOn(settings, 'isMvuTakeoverHere').mockReturnValue(false);
    expect(await recomputeMvuFrom(1)).toEqual([]);
    vi.spyOn(settings, 'isMvuTakeoverHere').mockReturnValue(true);

    (globalThis as unknown as { window: Record<string, unknown> }).window = { TavernHelper: fakeTh };
    expect(await recomputeMvuFrom(1)).toEqual([]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 0 });
  });
});

describe('recomputeMvuFrom: 删楼 / 重摘回退', () => {
  it('删掉中间楼的叶子后,该楼与后面楼层按新基准重放回退', async () => {
    const chat = [
      msg(true),
      msg(false, leafWithUpdate('add a 5')),
      msg(false),
      msg(false, leafWithUpdate('add a 2')),
    ];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 5 } });
    fakeMvu.store.set(2, { stat_data: { a: 5 } });
    fakeMvu.store.set(3, { stat_data: { a: 7 } });

    // 模拟删掉第 1 楼叶子(回退)
    delete (chat[1].extra as Record<string, unknown>).bbs_leaf;
    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1, 2, 3]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 0 }); // 回到第 0 楼基准
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 0 });
    expect(fakeMvu.store.get(3)!.stat_data).toEqual({ a: 2 }); // 第 3 楼自己的 +2 仍保留
  });

  it('重摘某楼(换新命令)后从该楼起重放,不重复叠加', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5')), msg(false, leafWithUpdate('add a 1'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 5 } });
    fakeMvu.store.set(2, { stat_data: { a: 6 } });

    // 第 1 楼重摘为 +3:第 1 楼=3,第 2 楼=3+1=4
    chat[1].extra = leafWithUpdate('add a 3');
    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1, 2]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 3 });
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 4 });
  });

  it('第 0 楼重摘用保存的初始基准,重复重摘不会越加越多', async () => {
    const chat = [msg(false, leafWithUpdate('add a 4'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });

    const first = await recomputeMvuFrom(0);
    expect(first).toEqual([0]);
    expect(fakeMvu.store.get(0)!.stat_data).toEqual({ a: 4 });
    // 基准已保存到元数据与消息 extra 两处
    expect((ctx.chatMetadata.baibai_mvu_base as { data: FakeMvuData }).data.stat_data).toEqual({ a: 0 });
    expect((chat[0].extra as Record<string, unknown>).baibai_mvu_base).toBeTruthy();

    // 再重摘一次(同命令):基准仍是 0 → 结果仍是 4,不会变成 8
    const second = await recomputeMvuFrom(0);
    expect(second).toEqual([]);
    expect(fakeMvu.store.get(0)!.stat_data).toEqual({ a: 4 });
  });
});

describe('detectMvuStorage / collectMvuUpdateEntries', () => {
  it('区分消息级 / 聊天级 / 未读到', () => {
    useCtx([msg(true), msg(false)]);
    expect(detectMvuStorage()).toBe('none');

    fakeMvu.store.set(1, { stat_data: { a: 1 } });
    expect(detectMvuStorage()).toBe('message');
  });

  it('只读取当前角色/聊天启用的世界书,含禁用条目,忽略未启用世界书', async () => {
    useCtx([msg(true)]);
    fakeTh.getWorldbook.mockImplementation(async (name: string) => {
      if (name === 'CardBook') {
        return [
          { name: '变量更新规则 [mvu_update]', content: 'RULE_A', enabled: true },
          { name: '辅助 [mvu_update] 禁用', content: 'RULE_B', enabled: false },
          { name: '剧情 [mvu_plot]', content: 'PLOT', enabled: true },
        ];
      }
      if (name === 'GlobalBook') return [{ name: '全局规则 [mvu_update]', content: 'RULE_G', enabled: true }];
      if (name === 'ChatBook') return [{ name: '聊天规则 [mvu_update]', content: 'RULE_C', enabled: true }];
      if (name === 'ExtraBook') return [{ name: '附加书无规则', content: 'X', enabled: true }];
      return [{ name: '不该被读 [mvu_update]', content: 'RULE_X', enabled: true }];
    });

    const entries = await collectMvuUpdateEntries();

    expect(entries.map(e => e.content)).toEqual(['RULE_A', 'RULE_B', 'RULE_G', 'RULE_C']);
    expect(fakeTh.getWorldbook).not.toHaveBeenCalledWith('OtherBook');
    expect(fakeTh.getWorldbook).toHaveBeenCalledWith('CardBook');
    expect(fakeTh.getWorldbook).toHaveBeenCalledWith('ExtraBook');
    expect(fakeTh.getWorldbook).toHaveBeenCalledWith('GlobalBook');
    expect(fakeTh.getWorldbook).toHaveBeenCalledWith('ChatBook');
  });
});


describe('角色卡自带变量引擎模式(无 window.Mvu)', () => {
  it('把叶子 mvuUpdate 写成正文末尾的 <UpdateVariable> 块并触发 message_updated 重算', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate('_.set(\'cash\', 10);'))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1]);
    const mes = String((chat[1] as unknown as { mes: string }).mes);
    expect(mes).toContain('故事正文');
    expect(mes).toContain('<UpdateVariable>\n_.set(\'cash\', 10);\n</UpdateVariable>');
    expect(fakeTh.setChatMessages).toHaveBeenCalledWith([{ message_id: 1, message: mes }], { refresh: 'none' });
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });

  it('删掉叶子后从正文移除 <UpdateVariable> 块并再次触发重算(回退)', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false)];
    (chat[1] as unknown as { mes: string }).mes = '故事正文\n\n<UpdateVariable>\n_.set(\'cash\', 10);\n</UpdateVariable>';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1]);
    expect(String((chat[1] as unknown as { mes: string }).mes)).toBe('故事正文');
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });
});

describe('卡引擎适配按角色卡绑定(只认「某一日」)', () => {
  it('非「某一日」卡即使置位了引擎标志也不走卡引擎适配', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 10);"))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文';
    useCtx(chat, {}, { name: '别的卡', avatar: 'other.png' });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([]);
    expect(String((chat[1] as unknown as { mes: string }).mes)).toBe('故事正文');
    expect(ctx.eventSource.emit).not.toHaveBeenCalled();
  });

  it('「某一日」卡即使主窗口没看到引擎标志(也没有 window.Mvu)也按卡引擎写回', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 10);"))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1]);
    expect(String((chat[1] as unknown as { mes: string }).mes)).toContain("<UpdateVariable>\n_.set('cash', 10);\n</UpdateVariable>");
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });

  it('「某一日」卡在酒馆助手不可用时直接改聊天正文并保存,仍触发卡脚本重算', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {};
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 10);"))];
    const m1 = chat[1] as unknown as { mes: string; swipes?: string[]; swipe_id?: number };
    m1.mes = '故事正文';
    m1.swipes = ['故事正文'];
    m1.swipe_id = 0;
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const written = await recomputeMvuFrom(1);

    expect(written).toEqual([1]);
    expect(m1.mes).toContain("<UpdateVariable>\n_.set('cash', 10);\n</UpdateVariable>");
    expect(m1.swipes[0]).toBe(m1.mes); // 同步当前页 swipe 文本
    expect(ctx.saveChat).toHaveBeenCalled();
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
    expect(getLastMvuWrite()).toMatchObject({ mode: 'card', status: 'updated', floors: [1] });
  });
});

describe('手动编辑当前 MVU 值', () => {
  it('标准 MVU:读当前 stat_data;写入后打手动标记,重算不再覆盖,后续楼层从它继续', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 5 } });

    const cur = readCurrentMvuEditable();
    expect(cur).toMatchObject({ floor: 1, mode: 'mvu' });
    expect(JSON.parse(cur!.text)).toEqual({ a: 5 });

    const res = await writeCurrentMvuEditable('{"a": 99}');
    expect(res.ok).toBe(true);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 99 });
    expect((chat[1].extra as Record<string, unknown>).bbs_mvu_manual).toBe(true);
    expect(fakeTh.setChatMessages).toHaveBeenCalled();

    // 重算:手动改的楼层保持 99,不被叶子命令 add a 5 覆盖
    expect(await recomputeMvuFrom(1)).toEqual([]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 99 });

    // 新楼从手动值继续:99 + 1 = 100
    chat.push(msg(false, leafWithUpdate('add a 1')));
    fakeMvu.store.set(2, { stat_data: { a: 99 } });
    expect(await recomputeMvuFrom(2)).toEqual([2]);
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 100 });

    // 清掉手动标记后(重摘/删叶会调用),该楼回到按命令重放:5,后楼 5+1=6
    clearMvuManualFlag(1);
    expect(await recomputeMvuFrom(1)).toEqual([1, 2]);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 5 });
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 6 });
  });

  it('标准 MVU:JSON 不合法时不写入', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5'))];
    useCtx(chat);
    fakeMvu.store.set(1, { stat_data: { a: 5 } });

    const res = await writeCurrentMvuEditable('{bad json');
    expect(res.ok).toBe(false);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 5 });
  });

  it('卡引擎(某一日):读命令文本;写入后改叶子命令并写回正文块、触发重算', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 10);"))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const cur = readCurrentMvuEditable();
    expect(cur).toMatchObject({ floor: 1, mode: 'card', text: "_.set('cash', 10);" });

    const res = await writeCurrentMvuEditable("_.set('cash', 20);");
    expect(res.ok).toBe(true);
    const mes = String((chat[1] as unknown as { mes: string }).mes);
    expect(mes).toContain("<UpdateVariable>\n_.set('cash', 20);\n</UpdateVariable>");
    expect(mes).not.toContain("_.set('cash', 10);");
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });
});


describe('applyMvuUpdateForFloor(纠正模式)', () => {
  it('标准 MVU:替换叶子命令并从该楼重放,后续楼层跟着变', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5')), msg(false, leafWithUpdate('add a 1'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 5 } });
    fakeMvu.store.set(2, { stat_data: { a: 6 } });

    const res = await applyMvuUpdateForFloor(1, 'add a 10');

    expect(res.ok).toBe(true);
    expect(((chat[1].extra as Record<string, any>).bbs_leaf as any).delta.mvuUpdate).toBe('add a 10');
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 10 });
    expect(fakeMvu.store.get(2)!.stat_data).toEqual({ a: 11 });
  });

  it('卡引擎(某一日):替换叶子命令并重写正文块、触发重算', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 10);"))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const res = await applyMvuUpdateForFloor(1, "_.set('cash', 20);");

    expect(res.ok).toBe(true);
    const mes = String((chat[1] as unknown as { mes: string }).mes);
    expect(mes).toContain("<UpdateVariable>\n_.set('cash', 20);\n</UpdateVariable>");
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });
});


describe('restoreMvuCommandForFloor(撤回纠正)', () => {
  it('标准 MVU:恢复旧命令并重放;旧命令为空时回到上一楼基准', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 10'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 10 } });

    expect((await restoreMvuCommandForFloor(1, 'add a 5')).ok).toBe(true);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 5 });

    expect((await restoreMvuCommandForFloor(1, '')).ok).toBe(true);
    expect(fakeMvu.store.get(1)!.stat_data).toEqual({ a: 0 });
  });

  it('卡引擎(某一日):旧命令为空时撤回会移除正文块', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 20);"))];
    (chat[1] as unknown as { mes: string }).mes = "故事正文\n\n<UpdateVariable>\n_.set('cash', 20);\n</UpdateVariable>";
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const res = await restoreMvuCommandForFloor(1, '');
    expect(res.ok).toBe(true);
    expect(String((chat[1] as unknown as { mes: string }).mes)).toBe('故事正文');
    expect(ctx.eventSource.emit).toHaveBeenCalledWith('message_updated', 1);
  });

  it('卡引擎(某一日):恢复旧命令并重写正文块', async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __RW_MVU_ENGINE_ACTIVE__: true,
      TavernHelper: { setChatMessages: fakeTh.setChatMessages, getWorldbookNames: vi.fn(() => []), getWorldbook: vi.fn(async () => []) },
    };
    const chat = [msg(true), msg(false, leafWithUpdate("_.set('cash', 20);"))];
    (chat[1] as unknown as { mes: string }).mes = '故事正文\n\n<UpdateVariable>\n_.set(\'cash\', 20);\n</UpdateVariable>';
    useCtx(chat, {}, { name: '某一日', avatar: '某一日.png' });

    const res = await restoreMvuCommandForFloor(1, "_.set('cash', 10);");
    expect(res.ok).toBe(true);
    const mes = String((chat[1] as unknown as { mes: string }).mes);
    expect(mes).toContain("<UpdateVariable>\n_.set('cash', 10);\n</UpdateVariable>");
    expect(mes).not.toContain("cash', 20");
  });
});

describe('变量更新弹窗提示(apiSettings.mvuUpdateNotify)', () => {
  it('开启时成功与失败都会调用左上角 toastUpdate;关闭时不调用', async () => {
    const toastMod = await import('@/st/toast');
    const spy = vi.spyOn(toastMod, 'toastUpdate').mockImplementation(() => {});
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 0 } });

    // 默认关闭:不弹
    settings.apiSettings.mvuUpdateNotify = false;
    await recomputeMvuFrom(1);
    expect(spy).not.toHaveBeenCalled();

    // 开启:成功 → success
    settings.apiSettings.mvuUpdateNotify = true;
    try {
      chat[1] = msg(false, leafWithUpdate('add a 2'));
      await recomputeMvuFrom(1);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('MVU 变量已更新'), 'success', expect.any(Function));

      // 失败(无 window.Mvu 且非适配卡)→ error,带原因
      (globalThis as unknown as { window: Record<string, unknown> }).window = { TavernHelper: fakeTh };
      await recomputeMvuFrom(1);
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('MVU 未写回'), 'error');
    } finally {
      settings.apiSettings.mvuUpdateNotify = false;
    }
  });
});

describe('纠正命令规范化(裸 JSON 补丁自动补 <JSONPatch>)', () => {
  it('applyMvuUpdateForFloor 收到裸 JSON 补丁时,存进叶子前自动包 <JSONPatch>', async () => {
    const chat = [msg(true), msg(false, leafWithUpdate('add a 5'))];
    useCtx(chat);
    fakeMvu.store.set(0, { stat_data: { a: 0 } });
    fakeMvu.store.set(1, { stat_data: { a: 5 } });

    const ops = [{ op: 'replace', path: '/a', value: 7 }];
    const res = await applyMvuUpdateForFloor(1, JSON.stringify(ops));

    expect(res.ok).toBe(true);
    const leaf = (chat[1].extra as { bbs_leaf?: { delta?: { mvuUpdate?: string } } }).bbs_leaf;
    expect(leaf?.delta?.mvuUpdate).toContain('<JSONPatch>');
    expect(leaf?.delta?.mvuUpdate).toContain('"value": 7');
    expect(leaf?.delta?.mvuUpdate).toContain('</JSONPatch>');
  });
});
