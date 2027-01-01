import { describe, expect, it, vi } from 'vitest';
import { apiSettings } from '@/api/settings';
import { currentSettingsText, parseCorrectionOutput, parseCorrectionResponse, parseInitOutput, systemPromptFor } from './prompts';

describe('parseCorrectionOutput', () => {
  it('直接返回命令文本', () => {
    expect(parseCorrectionOutput("_.set('a', 1);")).toBe("_.set('a', 1);");
  });

  it('剥掉 <UpdateVariable> 外层标签', () => {
    expect(parseCorrectionOutput("<UpdateVariable>\n_.set('a', 1);\n</UpdateVariable>")).toBe("_.set('a', 1);");
  });

  it('剥掉 Markdown 代码块', () => {
    expect(parseCorrectionOutput("```\n_.set('a', 1);\n```")).toBe("_.set('a', 1);");
  });
});

describe('parseInitOutput', () => {
  it('解析中文键的初始化结果', () => {
    const raw = JSON.stringify({
      变量规则: '规则文本',
      自定义变量: { 结构: { 好感: 0 }, 含义: '好感含义', 规则: '好感规则' },
      字段: [{ 路径: '好感', 含义: '对主角的好感', 剧情相关: true, 备注: '互动时变化' }],
      重复内容: ['主角档案已在柏宝书设置里'],
      说明: '共拆出 1 个字段',
    });
    const r = parseInitOutput(raw);
    expect(r).not.toBeNull();
    expect(r!.rule).toBe('规则文本');
    expect(r!.vars).toEqual({ json: { 好感: 0 }, meaning: '好感含义', rule: '好感规则' });
    expect(r!.fields).toEqual([{ path: '好感', meaning: '对主角的好感', storyRelated: true, note: '互动时变化' }]);
    expect(r!.overlaps).toEqual(['主角档案已在柏宝书设置里']);
    expect(r!.note).toBe('共拆出 1 个字段');
  });

  it('兼容英文键', () => {
    const raw = JSON.stringify({
      mvu_rules: 'r',
      custom_vars: { json: { a: 1 }, meaning: 'm', rule: 'x' },
      fields: [{ path: 'a', meaning: 'ma', story_related: false, note: 'n' }],
      overlaps: ['o'],
      note: 'n',
    });
    const r = parseInitOutput(raw);
    expect(r).not.toBeNull();
    expect(r!.rule).toBe('r');
    expect(r!.vars?.json).toEqual({ a: 1 });
    expect(r!.fields[0]).toMatchObject({ path: 'a', meaning: 'ma', storyRelated: false, note: 'n' });
  });

  it('解析世界书改写清单(改写与禁用)', () => {
    const raw = JSON.stringify({
      变量规则: 'r',
      世界书改写: [
        { 世界书: '书A', 条目: '变量规则', 操作: '禁用', 新内容: '', 说明: '已搬到柏宝书' },
        { 世界书: '书A', 条目: '人物设定', 操作: '改写', 新内容: '只剩剧情设定', 说明: '删掉规则段' },
      ],
    });
    const r = parseInitOutput(raw);
    expect(r!.worldbookEdits).toEqual([
      { world: '书A', entry: '变量规则', action: 'disable', content: '', reason: '已搬到柏宝书' },
      { world: '书A', entry: '人物设定', action: 'rewrite', content: '只剩剧情设定', reason: '删掉规则段' },
    ]);
  });

  it('不是 JSON 时返回 null', () => {
    expect(parseInitOutput('抱歉,我无法完成')).toBeNull();
  });

  it('解析分批输出的进度与下一步,只含本批内容也能解析', () => {
    const raw = JSON.stringify({
      进度: '第 2 批 · 世界书改写 1/3',
      下一步: '第 3 批:世界书改写 2/3(书A › 条目D)',
      世界书改写: [{ 世界书: '书A', 条目: '变量规则', 操作: '禁用', 新内容: '', 说明: '已搬到柏宝书' }],
      说明: '本批处理 1 条纯规则条目。',
    });
    const r = parseInitOutput(raw);
    expect(r).not.toBeNull();
    expect(r!.progress).toBe('第 2 批 · 世界书改写 1/3');
    expect(r!.next).toBe('第 3 批:世界书改写 2/3(书A › 条目D)');
    expect(r!.rule).toBe('');
    expect(r!.fields).toEqual([]);
    expect(r!.worldbookEdits).toHaveLength(1);
  });

  it('只有进度/下一步的 JSON 也能解析(空批次提示)', () => {
    const r = parseInitOutput(JSON.stringify({ 进度: '第 4 批 · 收尾', 下一步: '已全部完成', 说明: '没有更多要改的了。' }));
    expect(r).not.toBeNull();
    expect(r!.progress).toBe('第 4 批 · 收尾');
    expect(r!.next).toBe('已全部完成');
  });
});


describe('parseCorrectionResponse', () => {
  it('解析 JSON 里的说明与变量命令', () => {
    const raw = JSON.stringify({ 说明: '好感加多了,改成加 2', 变量命令: "_.add('好感', 2)" });
    expect(parseCorrectionResponse(raw)).toEqual({ explanation: '好感加多了,改成加 2', command: "_.add('好感', 2)" });
  });

  it('只有说明、没有命令(无需修改)也能解析', () => {
    const raw = JSON.stringify({ 说明: '本楼变量没有问题', 变量命令: '' });
    expect(parseCorrectionResponse(raw)).toEqual({ explanation: '本楼变量没有问题', command: '' });
  });

  it('不是 JSON 时回退成纯命令文本', () => {
    expect(parseCorrectionResponse("_.set('a', 1);")).toEqual({ command: "_.set('a', 1);", explanation: '' });
  });
});

describe('systemPromptFor 附带柏宝书基础知识', () => {
  it('三种模式都包含基础知识', () => {
    for (const mode of ['free', 'correct', 'init'] as const) {
      const p = systemPromptFor(mode);
      expect(p).toContain('柏宝书的基础知识');
      expect(p).toContain('叶子');
      expect(p).toContain('场景树');
      expect(p).toContain('生活小档案');
      expect(p).toContain('自定义变量');
      expect(p).toContain('MVU 变量');
    }
  });
});


describe('currentSettingsText', () => {
  it('包含主要开关与渠道信息', () => {
    const t = currentSettingsText(false);
    expect(t).toContain('插件总开关');
    expect(t).toContain('自动摘要');
    expect(t).toContain('摘要模块');
    expect(t).toContain('自定义变量');
    expect(t).toContain('MVU 接管');
    expect(t).toContain('注入设置');
    expect(t).toContain('向量召回');
    expect(t).toContain('对话渠道');
  });
});


describe('对话权限开关控制提示词', () => {
  it('防剧透与允许修改设置按开关附加', () => {
    const prevS = apiSettings.chatSpoilerGuard;
    const prevE = apiSettings.chatAllowSettingsEdit;
    try {
      apiSettings.chatSpoilerGuard = false;
      apiSettings.chatAllowSettingsEdit = false;
      let p = systemPromptFor('free');
      expect(p).not.toContain('【防剧透】');
      expect(p).not.toContain('设置修改权限');

      apiSettings.chatSpoilerGuard = true;
      apiSettings.chatAllowSettingsEdit = true;
      p = systemPromptFor('free');
      expect(p).toContain('【防剧透】');
      expect(p).toContain('设置修改权限');
      expect(p).toContain('SettingsPatch');
    } finally {
      apiSettings.chatSpoilerGuard = prevS;
      apiSettings.chatAllowSettingsEdit = prevE;
    }
  });
});

describe('对话补充提示词槽位', () => {
  it('chatExtraPrompt 会附在三种模式系统提示词末尾', () => {
    const prev = apiSettings.chatExtraPrompt;
    try {
      apiSettings.chatExtraPrompt = '回答尽量简短，不要用表格';
      for (const mode of ['free', 'correct', 'init'] as const) {
        const p = systemPromptFor(mode);
        expect(p).toContain('【用户补充要求】');
        expect(p).toContain('回答尽量简短，不要用表格');
      }
      apiSettings.chatExtraPrompt = '   ';
      expect(systemPromptFor('free')).not.toContain('【用户补充要求】');
    } finally {
      apiSettings.chatExtraPrompt = prev;
    }
  });
});

describe('初始化提示词:默认分批小步输出', () => {
  it('先盘点再分批,每轮只输出本批内容并带进度/下一步', () => {
    const p = systemPromptFor('init');
    expect(p).toContain('【工作节奏:小步慢走,默认分批】');
    expect(p).toContain('不要一口气输出全部结果');
    expect(p).toContain('每轮只做一小批');
    expect(p).toContain('只做盘点');
    expect(p).toContain('只填本轮涉及的键');
    expect(p).toContain('"进度"');
    expect(p).toContain('"下一步"');
    expect(p).toContain('每批最多 10 个字段');
    expect(p).toContain('每批 2~4 条,最多不超过 5 条');
  });
});

describe('初始化提示词:世界书范围说明', () => {
  it('只处理本次提供的条目,不把子集说成全部', () => {
    const p = systemPromptFor('init');
    expect(p).toContain('范围说明');
    expect(p).toContain('没提供的条目仍然存在');
    expect(p).toContain('不要声称看到了全部条目');
    expect(p).toContain('【世界书】');
    expect(p).not.toContain('完整世界书:当前角色绑定的世界书条目');
  });
});

describe('初始化提示词:柏宝书 vs 世界书的归属', () => {
  it('明确变量更新放柏宝书、剧情应用留世界书', () => {
    const p = systemPromptFor('init');
    expect(p).toContain('放柏宝书(变量更新)');
    expect(p).toContain('留世界书(剧情应用)');
    expect(p).toContain('变量本身怎么设、怎么变,放柏宝书;变量变了之后剧情怎么演,留世界书');
    expect(p).toContain('字段在剧情中的解释与定义');
    expect(p).toContain('取值范围、初始值或默认值属于变量本身的设定,归柏宝书');
    expect(p).toContain('不要把「剧情怎么演」搬进变量规则');
  });
});

describe('MVU 基础知识', () => {
  it('知识库包含 MVU 两种模式与常见命令形态', () => {
    const p = systemPromptFor('init');
    expect(p).toContain('MVU 变量');
    expect(p).toContain('stat_data');
    expect(p).toContain('mvu_update');
    expect(p).toContain('_.set');
    expect(p).toContain('_.add');
  });
});

describe('基础知识按变量引擎注入', () => {
  it('标准 MVU 版与角色卡自带引擎版互不混入', async () => {
    const { buildMemoryKnowledge } = await import('./knowledge');
    const std = buildMemoryKnowledge('standard');
    const card = buildMemoryKnowledge('card');
    expect(std).toContain('写进每楼的消息变量 stat_data');
    expect(std).not.toContain('角色卡自带变量引擎');
    expect(card).toContain('角色卡自带变量引擎');
    expect(card).toContain('UpdateVariable 块');
    expect(card).not.toContain('写进每楼的消息变量 stat_data');
    expect(card).not.toContain('不修改正文');
  });
});

describe('世界书范围建议只在初始化模式出现', () => {
  it('自由/纠正不注入 WorldbookPick 提示,初始化注入', () => {
    const prev = apiSettings.chatAutoPickWorldbook;
    try {
      apiSettings.chatAutoPickWorldbook = true;
      expect(systemPromptFor('init')).toContain('WorldbookPick');
      expect(systemPromptFor('free')).not.toContain('WorldbookPick');
      expect(systemPromptFor('correct')).not.toContain('WorldbookPick');
    } finally {
      apiSettings.chatAutoPickWorldbook = prev;
    }
  });
});

describe('初始化模式允许自然聊天', () => {
  it('不因用户闲聊就自称自由对话模式,也不强制输出 JSON', () => {
    const p = systemPromptFor('init');
    expect(p).toContain('当前模式是初始化模式');
    expect(p).toContain('不要声称自己处于自由对话模式');
    expect(p).toContain('日常聊天、回答问题、讨论方案时');
    expect(p).toContain('不要输出 JSON');
  });
});

describe('自由对话上下文:最近剧情跟随 keepRecent 且不截断', () => {
  it('保留窗口内的正文完整给出,窗口外不出现;轮次标记提示已写入系统提示词', async () => {
    const context = await import('@/st/context');
    const { buildFreeChatSystem } = await import('./prompts');
    const longText = '完整正文'.repeat(1200); // 4800 字,验证不被截断
    const chat = [
      { name: 'Char', is_user: false, is_system: false, mes: 'OPENER_MARKER' },
      { name: 'User', is_user: true, is_system: false, mes: 'OLD_USER_MARKER' },
      { name: 'Char', is_user: false, is_system: false, mes: longText },
      { name: 'User', is_user: true, is_system: false, mes: 'MID_USER_MARKER' },
      { name: 'Char', is_user: false, is_system: false, mes: 'LATEST_AI_MARKER' },
    ];
    const spy = vi.spyOn(context, 'getContext').mockReturnValue({
      chat,
      name1: 'User',
      name2: 'Char',
      getCurrentChatId: () => 'c1',
    } as unknown as import('@/st/context').STContext);
    const prevKeep = apiSettings.keepRecent;
    try {
      apiSettings.keepRecent = 2; // 保留最近 2 条 AI 回复全文 → 从第 3 条(索引 2)开始
      const sys = (await buildFreeChatSystem()).system;
      expect(sys).toContain(longText); // 完整,不截断
      expect(sys).toContain('LATEST_AI_MARKER');
      expect(sys).toContain('MID_USER_MARKER');
      expect(sys).not.toContain('OPENER_MARKER');
      expect(sys).not.toContain('OLD_USER_MARKER');
      expect(sys).toContain('不要自己输出这类标记');

      apiSettings.keepRecent = 1; // 只保留最近 1 条 AI → 只剩最后一条
      const sys1 = (await buildFreeChatSystem()).system;
      expect(sys1).toContain('LATEST_AI_MARKER');
      expect(sys1).not.toContain('MID_USER_MARKER');
    } finally {
      apiSettings.keepRecent = prevKeep;
      spy.mockRestore();
    }
  });
});

describe('自由对话:世界书激活窗口跟随 keepRecent 且全文不截断', () => {
  it('扫描文本覆盖保留窗口全部楼层;激活条目全文发送(14000 字不被 12000 上限截断)', async () => {
    const context = await import('@/st/context');
    const { buildFreeChatSystem } = await import('./prompts');
    const chat = [
      { name: 'User', is_user: true, is_system: false, mes: 'OLD_USER_MARKER' },
      { name: 'Char', is_user: false, is_system: false, mes: 'OLD_AI_MARKER' },
      { name: 'User', is_user: true, is_system: false, mes: 'MID_USER_MARKER' },
      { name: 'Char', is_user: false, is_system: false, mes: 'KEEP_AI_MARKER' },
      { name: 'Char', is_user: false, is_system: false, mes: 'LATEST_AI_MARKER' },
    ];
    const spy = vi.spyOn(context, 'getContext').mockReturnValue({
      chat,
      name1: 'User',
      name2: 'Char',
      getCurrentChatId: () => 'c1',
    } as unknown as import('@/st/context').STContext);
    let capturedScan: string[] = [];
    const hugeContent = 'W'.repeat(14000) + 'WORLDBOOK_TAIL_MARKER';
    const entry = { world: 'Book', comment: '长条目', content: hugeContent, uid: 1, position: 0, order: 100 };
    vi.spyOn(context, 'getCheckWorldInfo').mockImplementation(async () =>
      async (scanText: string[]) => {
        capturedScan = scanText;
        return { allActivatedEntries: new Set([entry]) } as never;
      },
    );
    const prevKeep = apiSettings.keepRecent;
    try {
      apiSettings.keepRecent = 2; // AI 楼 1、3、4 → 保留窗口从第 3 条(索引 3)起
      const { system } = await buildFreeChatSystem();
      // 全文发送:14000+ 字条目不被截断
      expect(system).toContain('WORLDBOOK_TAIL_MARKER');
      expect(system).toContain(hugeContent);
      // 激活扫描窗口 = keepRecent 保留窗口:只扫第 3、4 楼
      const scan = capturedScan.join('\n');
      expect(scan).toContain('KEEP_AI_MARKER');
      expect(scan).toContain('LATEST_AI_MARKER');
      expect(scan).not.toContain('OLD_AI_MARKER');
      expect(scan).not.toContain('OLD_USER_MARKER');
      expect(scan).not.toContain('MID_USER_MARKER');
    } finally {
      apiSettings.keepRecent = prevKeep;
      spy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
