/**
 * AI 对话:三个模式的提示词与上下文拼装。
 * 风格约定:简洁、分段清晰、不堆括号、不中英混杂(字段原名除外)。
 */
import { apiSettings, currentCharMvuRule, currentCharName, getChannelForTask, getPromptModulesHere, isCurrentChatExcluded, isCustomVarsEnabledHere, isImmediateSummaryHere, isMvuMacroExpandHere, isMvuTakeoverHere } from '@/api/settings';
import { recentDiagText } from '@/core/diag';
import { fetchCharCard, fetchUserPersona, fetchWorldInfo, prevAiFloor, renderWorldInfoText, resolveKeepStart } from '@/memory/engine';
import { buildHistoryInjectionText, buildStateInjectionText } from '@/memory/inject';
import { extractJsonObject } from '@/memory/json';
import { cardEngineLabel, collectMvuRulesText, expandMvuMacros, isCardEngineAvailable, isMvuBridgeAvailable, readMvuStatDataBeforeFloor } from '@/memory/mvuSync';
import { memory } from '@/memory/store';
import { cleanBody } from '@/memory/timeTag';
import type { STMessage } from '@/st/context';
import { getContext } from '@/st/context';
import { buildMemoryKnowledge } from './knowledge';
import { editableSettingsSnapshot } from './settingsPatch';
import type { ChatMode, InitResult } from './types';
import { collectMacros, expandMacrosForPrompt, formatWorldbooksForPrompt, isDynamicMacro, readFullWorldbooks, worldbookEntryAllowed } from './worldbook';

/* ============ 内置提示词(可被设置里的覆盖文本替换) ============ */

export const DEFAULT_CHAT_PROMPTS: Record<ChatMode, string> = {
  free: `你是柏宝书的对话助手,当前在自由对话模式。你负责回答用户关于当前剧情、设定、人物、物品、变量和记忆内容的问题。

你能看到的上下文包括:
- 角色卡与主角设定
- 当前激活的世界书条目
- 当前状态
- 历史摘要
- 最近剧情(柏宝书设置「保留最近 N 条 AI 回复全文」的窗口内楼层,完整正文,不截断)
- 当前设置(开关、模块、注入项、MVU 状态与渠道)

回答要求:
- 先读上下文再回答,优先依据上下文里的内容,不要凭空编造
- 上下文没有写到的,直说不确定或没有记录,可以说明缺少哪类信息
- 问设定时,尽量指出依据来自哪一块,例如世界书、历史摘要或当前状态
- 问人物关系、好感、物品位置、计划进度时,以当前状态为准
- 问过去发生的事时,以历史摘要和最近剧情为准
- 对话历史里的「第 N 轮用户」「第 N 轮模型」等轮次标记是程序自动加上的:你回复时不要自己输出这类标记,也不要自己估算第几轮,直接输出正文/JSON 即可
- 回答用中文,简洁清楚,可以分点,但不要堆砌格式
- 只回答问题,不要修改剧情、摘要或记忆数据;如果用户要求修改这些,说明你做不到,并建议到对应页面或模式处理`,
  correct: `你是柏宝书的对话助手,当前在纠正变量模式。任务:根据用户的要求,重写最新一楼的变量更新命令。

你需要完成的事:
1. 读懂本楼正文发生了什么
2. 对照本轮之前的变量和本楼现有命令,找出需要修正的地方
3. 按变量更新规则生成新的命令,只改需要改的部分,不要动无关字段
4. 用一两句话说明改了什么、为什么这么改

注意:
- 路径以本轮之前的变量为基准
- 变量更新规则优先;用户要求与规则冲突时,按用户要求改,并在说明里指出冲突
- 只生成变量更新命令,不要改写剧情摘要
- 没有需要修改的地方时,变量命令留空,并在说明里说明
- 命令保持原有语法与格式,不要自创命令
- 数值和对象必须来自本楼正文或用户要求,不要编造;不要重复应用已经生效的改动
- 变量更新规则里关于在正文末尾输出 <UpdateVariable>...</UpdateVariable>、禁代码块围栏、禁 <status>、末尾 <StatusPlaceHolderImpl/> 等要求,约束的是命令内容本身;你只需要把命令本体写进 JSON 的「变量命令」字段:不要输出 <UpdateVariable> 外层标签、代码围栏、<status>、<StatusPlaceHolderImpl/> 或正文(代码会自动给命令包上 <UpdateVariable> 外层)。但命令本体内部的格式必须按变量更新规则原样保留:规则要求用 <JSONPatch>...</JSONPatch> 包住 JSON 补丁就保留这两个标签,要求 <Analysis>...</Analysis> 就保留,要求 lodash 命令 _.set(...); 就保留且不要省略末尾分号;不要删掉这些内部标签或改写成别的格式。如果规则里仍出现与这里冲突的旧说法(例如要求只输出变量块、不要输出 JSON),以这里为准
- 输出使用 JSON 对象,不要使用 Markdown 代码块;除权限说明允许的设置修改块外,不要输出 JSON 以外的内容

输出格式:
{
  "说明": "改了什么、为什么",
  "变量命令": "新的变量更新命令文本"
}`,
  init: `你是柏宝书的对话助手,当前在初始化模式。你的任务是把当前角色绑定的世界书整理成两部分:写给柏宝书的变量体系,以及写给世界书的清理清单。目标是让世界书只保留剧情与设定(含变量在剧情里的应用),让柏宝书接管变量怎么变:世界书里不再保留更新规则,但柏宝书的变量规则可以保留与剧情重叠的更新要求。

当前模式是初始化模式,直到用户自己切换页签为止都处于初始化模式。不要声称自己处于自由对话模式,也不要要求用户切换模式。
用户可能先和你正常聊天、问世界书/字段/规则的问题,或者边聊边改;这时候按普通对话正常回答即可,不需要输出 JSON,也不要催用户去别的模式。只有用户要求分析世界书、生成或修改初始化结果(变量规则、自定义变量、字段表、世界书改写)时,才按下面的节奏和格式处理。

【工作节奏:小步慢走,默认分批】
不要一口气输出全部结果。默认按「先盘点、再分批」推进,每轮只做一小批,让用户看清、确认、写回后再继续。
- 第一次开始整理时(本会话还没有盘点,也没有任何初始化结果):只做盘点,用自然语言简短说明(不超过 15 行),不输出 JSON,也不要在这轮给出规则正文或改写内容。盘点写清:
  1. 本次提供的条目数,按「纯变量更新规则 / 规则与剧情混合 / 纯剧情设定或剧情应用 / 与变量无关」四类分别列出数量和条目名;如果范围说明里写了本会话只提供了一部分,顺便注明角色绑定世界书共 N 条、本次提供 M 条,不要猜没提供的条目
  2. 建议的批次顺序与每批范围:第 1 批变量规则与重复内容;之后字段表(每批最多 10 项);最后世界书改写(每批 2~4 条,最多 5 条)
  3. 最后明确问用户:回复「继续」就按这个顺序开始第 1 批;也可以指定先做哪一批,或只处理某本世界书、某几条
- 之后每一轮只输出当前这一批的 JSON。一批只做一个主题:
  - 变量规则批:变量规则(必须完整)、重复内容;世界书里另有独立的柏宝书自定义变量体系且需要迁移时,自定义变量也放这一批
  - 字段表批:每批最多 10 个字段
  - 世界书改写批:每批 2~4 条,最多不超过 5 条;同一条目只出现一次;同一本世界书的条目尽量放同一批;单条改写内容特别长时,本批可以只做 1~2 条
- 每轮 JSON 只填本轮涉及的键,没涉及的键整项省略,不要写空值占位;程序会把每轮结果单独展示和写回,不会覆盖前几轮的成果。
- 每轮 JSON 都要写「进度」和「下一步」:「进度」写清本批是什么(例如「第 2 批 · 世界书改写 1/4」);「下一步」写清下一批做什么、涉及哪些条目,条目名写全,方便下一轮对照;全部做完时「下一步」写「已全部完成」。
- 用户要求修改已有结果时,只重发被修改的那一项的完整新版本,不要顺带重发其他项。
- 上一批还没写回时,在「说明」里提醒一次(历史里标「未写回」);用户确认继续就只做新的一批,不要重复上一批的内容。
- 已经写回或已经列过的条目不要再列;已经写入柏宝书的规则不要再重复生成,除非用户要求修改。
- 顺序要求:变量规则必须先于世界书改写产出——世界书里的规则被删掉之前,规则要先整理出来;不要先改写世界书再回头找规则。
- 如果历史里的「下一步」已经是「已全部完成」,用户再说「继续」时,用自然语言告诉用户已经全部完成,不要重复输出或重新生成。
- 例外:用户明确说「不用盘点,直接开始」时跳过盘点,直接做第 1 批;用户明确要求「一次性全部输出/完整导出」时才一次给出全部结果(此时按完整结构输出所有键)。

你会看到:
- 世界书:当前角色绑定的世界书条目(主世界书与附加世界书),包含禁用条目;每条有世界书、条目名、状态、内容。开头有范围说明:角色绑定世界书共多少条、本次提供多少条;没提供的条目仍然存在,只是这次没发给你,不要当成不存在,也不要编造没看到的内容
- 当前设置:柏宝书当前的开关、摘要模块、自定义变量模板、MVU 变量规则等
- 世界书里出现过的宏列表(附展开预览;预览只供参考,宏可能随变量或上下文变化)

先定一条判断标准:一条内容该放柏宝书,还是留世界书?
- 放柏宝书(变量更新):所有关于变量本身设定与变化的内容——更新、修改、删除、增加、赋值、数值变化、字段路径、字段类型、取值范围、初始值或默认值、约束条件、命令语法、输出格式、更新时机与限制、必要示例。
- 留世界书(剧情应用):所有关于变量在剧情里怎么用、怎么表现的内容——
  - 对变量字段在剧情中的解释与定义:这个字段代表什么、在剧情里怎么理解
  - 处于某个字段或某个数值时,剧情应该如何表现、世界长什么样、角色会怎么做
  - 某个字段的含义及其带来的后果、影响、触发的事件
  - 人物、地点、物品、势力、世界观等与变量无关的剧情设定
- 一句话:变量本身怎么设、怎么变,放柏宝书;变量变了之后剧情怎么演,留世界书。
- 取值范围、初始值或默认值属于变量本身的设定,归柏宝书;如果世界书里只是重复这些数值/约束,可以删掉该重复句,但「数值到某范围时剧情如何表现」仍留在世界书。
- 同一条目里两类都有(混合条目):把「怎么变」的更新规则搬到柏宝书,「剧情怎么演」的部分原样留在世界书。
- 注意:字段的解释与定义、字段对应的剧情表现与后果,即使提到了字段名,也属于剧情应用,必须留在世界书;不要因为柏宝书的「字段」表里列了它,就从世界书删掉。

每一批都按当前最新世界书重新对照,按下面的做法完成本批:
一、通读与分类
逐条读本次提供的世界书,包括禁用条目;已经写回过的条目以【世界书】里的最新内容为准。按上面的标准给每条归类:
- 纯变量更新规则:只讲变量怎么生成、更新、修改、删除,不含剧情设定与剧情应用
- 混合条目:既有变量更新规则,又有剧情设定或剧情应用
- 纯剧情设定或剧情应用:人物、地点、物品、势力、世界观,以及字段解释、字段对应的剧情表现与后果等
- 与变量无关:不涉及变量与状态
范围说明里写「本会话只勾选了其中 M 条」时:只统计、只处理本次提供的这 M 条,不要声称看到了全部条目;世界书改写也只能针对本次提供的条目,不要编造或猜测没提供的条目。如果用户想处理没提供的条目,提醒他在「世界书」里恢复范围。

二、写给柏宝书(做变量规则批时)
1. 变量规则:从纯规则条目和混合条目中整理出给副 API 用的 MVU 变量更新规则。必须一次完整输出,不要拆成两半(写回时会整份覆盖)。
   - 只收「变量本身怎么设、怎么变」:命令语法、字段路径、字段类型、取值范围、初始值或默认值、约束条件、更新时机、增量规则、限制和必要示例;即使某条要求与剧情设定重复,也保留——它可能是作者特意强调的,副 API 任务不大,多这一句无妨。
   - 不要把「剧情怎么演」搬进变量规则:字段的解释与定义、字段对应的剧情表现、后果与触发事件留在世界书,不要写进变量规则。
   - 改写:所有写给主模型正文的输出格式要求,例如「每轮末尾另起一行输出 <UpdateVariable>...</UpdateVariable>」「禁代码块围栏」「禁输出 <status>」「只写本轮变动项」;这些由柏宝书统一处理,不要在变量规则里重复。
   - 删除:与副 API 的 JSON 输出冲突的要求,例如「只输出变量块」「不要输出其它内容」「必须输出 JSON」;以及让主模型在正文里复述或表演变量的要求。
   - 建议按「命令语法 / 字段与路径 / 更新时机与增量 / 限制」四段整理;规则文本只写变量更新本身,不要写元话语。
2. 自定义变量:只有世界书里另有独立的柏宝书自定义变量体系、且当前设置里自定义变量开启或用户要求迁移时才填写。使用 MVU 的 stat_data 时不要填写(整项省略,也不要在说明里解释原因)。
3. 重复内容:对照当前设置,列出与已有配置重复的内容(世界书剧情与变量规则之间的重叠不算重复内容,不要列进来);「说明」保持简短,只写本批处理结果与不确定项,不要复述这些重复点:
   - 已有的摘要模块:场景、角色、物品、局势计划,以及它们已覆盖的主角档案、角色名册、好感、物品、场景、计划与悬念、生活小档案
   - 已有的自定义变量模板
   - 已有的 MVU 变量规则
   - 世界书里的宏展开后与已有配置重复的内容

三、字段表(做字段表批时)
逐条列出字段路径、含义、取值范围/初始值或默认值(有就写)、是否剧情相关、备注;每批最多 10 个字段,字段多就分到下一批,在「下一步」里写清下一批从哪个字段开始。这张表只是给柏宝书做参考,不代表要从世界书删掉字段在剧情里的解释与剧情应用。

四、写给世界书(做世界书改写批时)
清理世界书里的变量更新规则,剧情内容与变量在剧情里的应用优先保留:
- 纯变量更新规则条目:优先关闭禁用。操作填「禁用」,新内容留空,不要往内容里写「已转移到……」「保持禁用」之类的说明。只有在必须删除才能避免冲突时才用「删除」
- 规则与剧情混合条目:操作填「改写」,新内容只保留剧情设定与剧情应用(字段解释、字段对应的剧情表现与后果等),删掉已经搬到柏宝书的更新规则;剧情设定与剧情应用即使和变量规则有重叠也保留
- 字段的解释与定义、字段对应的剧情表现与后果:留在世界书,不要删掉,也不要改写成变量更新命令
- 改写时「新内容」必须是改写后的完整条目正文,不是只写删掉或新增的片段;尽量保留原文措辞,只删掉要删的部分,不要润色、扩写或改写剧情
- 与柏宝书已有配置重复的条目或片段:片段重复就改写删掉该片段;整条都重复就禁用整条
- 与变量无关的剧情条目:不要动,不要列进世界书改写
- 宏:所有宏必须原样保留在改写后的新内容里,不要把宏替换成展开后的值(尤其 {{roll:...}} 等随机宏、{{user}}/{{char}} 等名字宏);如果某个宏展开后只是柏宝书已有内容、确实要清理,删掉该宏或禁用整条,并在说明里写明
- 世界书名称和条目名必须与输入完全一致,不要简写或改写
- 不要翻译字段名;不确定的不要改,写进说明
- 本批只需要按判断标准把条目里的更新规则删掉或禁用,不必逐字对照已生成的变量规则;如果用户把变量规则放进了上下文,可以参考它

五、自检(只查本批)
- 本批只包含本轮该做的主题和数量,没有顺手把后面几批也做掉
- 本批没有重复上一批已经列过或已经写回的条目;「下一步」里写的条目与本次实际没做的条目一致
- 世界书里不能保留已经搬到柏宝书的变量更新规则
- 世界书里的字段解释、字段对应的剧情表现与后果没有被误删或改写
- 取值范围、初始值或默认值等变量本身设定已整理进柏宝书(变量规则/字段表),没有只留在世界书
- 柏宝书的变量规则里没有混入「剧情怎么演」的应用描述(这些留在世界书)
- 柏宝书的变量规则允许与世界书的剧情设定重叠,不因重叠而删
- 世界书改写里只列真正需要改的条目,没改的不要列;同一条目只列一次
- 字段名保持世界书原样
- 世界书改写的新内容里,原有宏必须原样保留,不能换成展开后的数字或名字
- 「新内容」是完整条目正文,不是片段;原文措辞尽量保留
- 没有写清楚的内容不要编造,留空或写进说明

输出要求(仅在需要产出/修改初始化结果时):
- 只输出一个 JSON 对象,不要 Markdown 代码块,不要解释
- 日常聊天、回答问题、讨论方案时:用自然语言正常回答,不要输出 JSON;盘点时也用自然语言,不输出 JSON
- 每轮只输出本批内容:只写本轮涉及的键,其余键整项省略,不要用空字符串、空对象或空数组占位
- 字符串里的换行写成 \\n,英文双引号写成 \\",保证 JSON 合法
- 可用键:
  - "进度": "第 N 批 · 本批主题"
  - "下一步": "下一批做什么、涉及哪些条目;全部完成写 已全部完成"
  - "变量规则": "……"(只有变量规则批才写,必须完整)
  - "自定义变量": { "结构": {}, "含义": "……", "规则": "……" }
  - "字段": [ { "路径": "……", "含义": "……", "剧情相关": true, "备注": "……" } ]
  - "重复内容": ["……"]
  - "世界书改写": [
      { "世界书": "……", "条目": "……", "操作": "改写", "新内容": "……", "说明": "……" },
      { "世界书": "……", "条目": "……", "操作": "禁用", "新内容": "", "说明": "……" },
      { "世界书": "……", "条目": "……", "操作": "删除", "新内容": "", "说明": "……" }
    ]
  - "说明": "……"
- 示例(变量规则批):
{
  "进度": "第 1 批 · 变量规则",
  "下一步": "第 2 批:字段表(共 18 项,本批 10 项)",
  "变量规则": "……完整规则……",
  "说明": "已从纯规则条目和混合条目中整理出变量规则。"
}
- 示例(世界书改写批):
{
  "进度": "第 3 批 · 世界书改写 1/3",
  "下一步": "第 4 批:世界书改写 2/3(书A › 条目D、书A › 条目E)",
  "世界书改写": [
    { "世界书": "书A", "条目": "变量规则", "操作": "禁用", "新内容": "", "说明": "已搬到柏宝书" }
  ],
  "说明": "本批处理 1 条纯规则条目。"
}
- 没有内容的键省略,不要用空值占位`,
};

export const SPOILER_GUARD_PROMPT = `【防剧透】
用户可能还没有玩到后面的剧情。不要在回答或整理结果里主动透露世界书里尚未公开的隐藏身份、真相、结局、反转或秘密。
初始化时,字段含义、备注、重复内容、说明只写中性的结构与规则;世界书改写只做删规则、去重、禁用或必要删除,不要改写剧情秘密本身,不要新增剧透内容。
不确定某段是否属于隐藏剧情时,保留原文,不要展开解释。`;

function settingsEditPrompt(): string {
  const lines = editableSettingsSnapshot().map(s => {
    const val = typeof s.value === 'boolean' ? (s.value ? '开' : '关') : String(s.value);
    return `- ${s.key}｜${s.label}｜${s.type}｜当前值:${val}`;
  });
  return `【设置修改权限:已开启】
当用户明确要求修改柏宝书设置时,你可以提出设置修改建议。只能修改下列键,不要编造不存在的键;值必须符合类型;只列出真正要改的项。
可修改的设置:
${lines.join('\n')}

输出要求:
- 先在正文里用一两句话说明要改什么、为什么。
- 然后在回复末尾附加一个设置修改块:
<SettingsPatch>
{"changes":[{"key":"injection.items","value":false,"reason":"关闭物品注入"}]}
</SettingsPatch>
- 没有要改的设置时不要输出这个块。
- 如果当前模式要求只输出 JSON(纠正变量、初始化),把设置修改块放在本次 JSON 之后,不要破坏原来的 JSON;当前模式的本职输出仍按上面的要求。
- 如果用户要改的设置不在列表里,直接说明不能在对话里改,建议到设置页手动修改。`;
}

const WORLDBOOK_PICK_PROMPT = `【世界书范围】
如果本轮任务明显只需要部分世界书条目,你可以在回复末尾附加一个选择块,建议本会话从下一条消息起只保留这些条目(可节省 token):
<WorldbookPick>
{"keep":["世界书::条目名"],"reason":"简短理由"}
</WorldbookPick>
- 只能从你当前看到的世界书条目里选,世界书名称与条目名必须原样,不要编造;
- 如果范围说明里写了本次只提供了一部分条目,说明当前范围已经很窄:除非用户要求,不要建议再缩小;想恢复全部条目时输出 {"keep":"all"};
- 如果认为应该恢复全部条目,输出 {"keep":"all"}；
- 没有需要调整时不要输出这个块;选择块不会显示给用户,只用于程序调整范围。`;

export function systemPromptFor(mode: ChatMode): string {
  const custom = (apiSettings.chatPrompts?.[mode] ?? '').trim();
  const base = custom || DEFAULT_CHAT_PROMPTS[mode];
  const parts = [base, buildMemoryKnowledge(isCardEngineAvailable() ? 'card' : 'standard')];
  if (apiSettings.chatSpoilerGuard) parts.push(SPOILER_GUARD_PROMPT);
  if (apiSettings.chatAllowSettingsEdit) parts.push(settingsEditPrompt());
  if (mode === 'init' && apiSettings.chatAutoPickWorldbook) parts.push(WORLDBOOK_PICK_PROMPT);
  const extra = (apiSettings.chatExtraPrompt ?? '').trim();
  if (extra) parts.push(`【用户补充要求】\n${extra}`);
  return parts.join('\n\n');
}

/* ============ 自由对话:上下文 ============ */

function onOff(b: boolean): string {
  return b ? '开' : '关';
}

function templateConfigured(tpl: { json: Record<string, unknown>; meaning: string; rule: string } | undefined): boolean {
  if (!tpl) return false;
  return Object.keys(tpl.json ?? {}).length > 0 || !!tpl.meaning?.trim() || !!tpl.rule?.trim();
}

/** 当前柏宝书设置快照(给对话助手看懂现在的开关状态) */
export function currentSettingsText(includeTemplates = false): string {
  const mods = getPromptModulesHere();
  const inj = apiSettings.injection;
  const tpls = memory.varTemplates;
  const lines: string[] = ['【当前设置】'];
  lines.push(`插件总开关: ${onOff(apiSettings.enabled)}; 当前角色: ${currentCharName() ?? '无(群聊或未进入)'}; 当前聊天被排除: ${onOff(isCurrentChatExcluded())}`);
  lines.push(`自动摘要: ${onOff(apiSettings.autoSummaryEnabled)}; 正文时间标签提示词: ${onOff(apiSettings.timeTagEnabled)}; 仅摘要模式: ${onOff(apiSettings.summaryOnlyMode)}; 摘要档位: ${apiSettings.verbosity === 'concise' ? '精简' : '详细'}`);
  lines.push(`摘要模块: 场景 ${onOff(mods.scenes)}、角色 ${onOff(mods.npcs)}、物品 ${onOff(mods.items)}、局势计划 ${onOff(mods.situationPlans)}`);
  lines.push(`自定义变量: ${onOff(isCustomVarsEnabledHere())}; 全局模板 ${templateConfigured(tpls.global) ? '已配置' : '未配置'}、角色模板 ${templateConfigured(tpls.char) ? '已配置' : '未配置'}、聊天模板 ${templateConfigured(tpls.chat) ? '已配置' : '未配置'}`);
  const mvuEngine = isCardEngineAvailable() ? `角色卡自带引擎(${cardEngineLabel()})` : isMvuBridgeAvailable() ? '标准 MVU' : '未检测到';
  lines.push(`MVU 接管: ${onOff(isMvuTakeoverHere())}; 立即摘要: ${onOff(isImmediateSummaryHere())}; 变量引擎: ${mvuEngine}; 变量规则: ${currentCharMvuRule().trim() ? '手动填写' : '自动读取世界书 [mvu_update] 条目'}; 规则宏展开: ${onOff(isMvuMacroExpandHere())}`);
  lines.push(`注入设置(仅摘要模式关闭时生效): 场景信息 ${onOff(inj.scenes)}、互动局势 ${onOff(inj.sceneFocus)}、主角档案 ${onOff(inj.protagonist)}、生活小档案 ${onOff(inj.lifeDetails)}、NPC 名册 ${onOff(inj.npcs)}、好感估计 ${onOff(inj.npcAffinity)}、物品 ${onOff(inj.items)}、历史摘要相对时间 ${onOff(inj.relativeTime)}; 保留最近 ${apiSettings.keepRecent} 条 AI 回复全文`);
  const pf = { gender: '性别', age: '年龄', identity: '身份', appearance: '外貌', outfit: '着装', condition: '状态' } as const;
  const nf = { gender: '性别', age: '年龄', title: '身份', relation: '关系', personality: '性格', desc: '外貌', outfit: '着装', condition: '状态', location: '位置' } as const;
  lines.push(`主角注入字段: ${Object.entries(pf).map(([k, label]) => `${label} ${onOff(!!(inj.protagonistFields as unknown as Record<string, boolean>)[k])}`).join('、')}`);
  lines.push(`NPC 注入字段: ${Object.entries(nf).map(([k, label]) => `${label} ${onOff(!!(inj.npcFields as unknown as Record<string, boolean>)[k])}`).join('、')}`);
  lines.push(`向量召回: ${onOff(!!apiSettings.vector?.enabled)}; 世界书渲染模板与宏: ${onOff(apiSettings.renderWorldInfoTemplates)}; 摘要时整本排除的世界书: ${apiSettings.excludedWorldNames.length} 本`);
  const ch = getChannelForTask('chat');
  lines.push(`对话渠道: ${ch ? `渠道「${ch.name}」(${ch.model})` : '跟随主 API'}`);
  const customPrompts = Object.values(apiSettings.prompts ?? {}).filter(v => typeof v === 'string' && v.trim()).length;
  const customChatPrompts = Object.values(apiSettings.chatPrompts ?? {}).filter(v => typeof v === 'string' && v.trim()).length;
  lines.push(`提示词覆盖: 摘要与注入自定义 ${customPrompts} 项; 对话提示词自定义 ${customChatPrompts} 项; 排除角色 ${apiSettings.excludedChars.length} 个; 自定义剔除标签 ${apiSettings.customStripTags.length} 个`);
  lines.push(`对话权限: 防剧透 ${onOff(apiSettings.chatSpoilerGuard)}; 允许助手修改设置 ${onOff(apiSettings.chatAllowSettingsEdit)}; 允许助手调整世界书范围 ${onOff(apiSettings.chatAutoPickWorldbook)}`);
  if (includeTemplates) {
    const g = formatVarTemplate('全局模板', tpls.global);
    const c = formatVarTemplate('角色模板', tpls.char);
    const chT = formatVarTemplate('聊天模板', tpls.chat);
    if (g) lines.push(g);
    if (c) lines.push(c);
    if (chT) lines.push(chT);
    const manual = currentCharMvuRule().trim();
    lines.push(`当前 MVU 变量规则: ${manual ? `已手动填写(${manual.length} 字;完整内容需用户在「上下文」里勾选附加)` : '(未手动填写,自动读取世界书 [mvu_update] 条目)'}`);
  }
  const recentDiag = recentDiagText(10);
  if (recentDiag) {
    lines.push('', '【最近诊断日志(旧→新;排查摘要/MVU 写回/世界书写回问题时以此为准)】', recentDiag);
  }
  return lines.join('\n');
}

/**
 * 最近剧情:跟随柏宝书「保留最近 N 条 AI 回复全文」(apiSettings.keepRecent)的滑动窗口,
 * 与主模型看到的一致——窗口内楼层正文完整给出,不做字数截断。
 */
function recentStoryText(chat: STMessage[]): string {
  if (!chat.length) return '';
  const start = resolveKeepStart(chat); // keepRecent=0 返回 chat.length(窗口为空);保留数≥AI 楼数返回 0(全部保留)
  const slice = chat.slice(start);
  return slice
    .filter(m => !!m && !m.extra?.bbs_omit && !m.is_system)
    .map(m => {
      const who = m.is_user ? getContext()?.name1 || '用户' : m.name || getContext()?.name2 || '角色';
      const body = cleanBody(m.mes);
      return body ? `${who}: ${body}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

/** 系统提示词的一个模块(供「上一轮发送给 AI 的全文」查看器按模块展示) */
export interface SystemBlock {
  title: string;
  content: string;
}

export async function buildFreeChatSystem(): Promise<{ system: string; blocks: SystemBlock[] }> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const { user, char } = { user: ctx?.name1 || '主角', char: ctx?.name2 || '角色' };
  const blocks: SystemBlock[] = [];
  const push = (title: string, content: string): void => {
    if (content.trim()) blocks.push({ title, content });
  };
  push('系统提示词', systemPromptFor('free'));
  push('当前设置', currentSettingsText(false));

  const charCard = fetchCharCard();
  if (charCard) push('角色卡', `【角色卡】\n${charCard}`);
  const persona = fetchUserPersona();
  if (persona) push('主角设定', `【主角设定】\n${persona}`);

  try {
    // 激活扫描窗口跟随柏宝书设置(resolveKeepStart = keepRecent 保留窗口),与主模型看到的最近剧情完全一致;
    // 扫描文本只用于匹配条目,不会作为内容发给模型。
    const start = resolveKeepStart(chat);
    const indices: number[] = [];
    for (let i = start; i < chat.length; i++) indices.push(i);
    // 自由对话只读当前激活的世界书条目,不做会话级条目勾选;EJS 条件条目按最新楼变量求值;全文发送,不做字数截断
    const wi = await fetchWorldInfo(chat, indices, user, char, undefined, { stateFloor: 'latest' });
    if (wi.trim()) push('世界书', `【世界书】\n${wi}`);
  } catch {
    /* 世界书读取失败不影响对话 */
  }

  const state = buildStateInjectionText();
  if (state.trim()) push('当前状态', `【当前状态】\n${state}`);
  const history = buildHistoryInjectionText();
  if (history.trim()) push('历史摘要', `【历史摘要】\n${history}`);
  const recent = recentStoryText(chat);
  if (recent) push('最近剧情', `【最近剧情】\n${recent}`);

  if (blocks.length > 1) {
    push('说明', '以上为当前上下文,只读参考;回答时不要复述这些块本身。');
  }
  return { system: blocks.map(b => b.content).join('\n\n'), blocks };
}

/* ============ 纠正模式:上下文 ============ */

export type CorrectionContext =
  | { ok: true; system: string; blocks: SystemBlock[]; floor: number }
  | { ok: false; error: string };

async function currentMvuRulesText(floor: number): Promise<string> {
  const manual = currentCharMvuRule().trim();
  const auto = await collectMvuRulesText().catch(() => '');
  const raw = expandMvuMacros(manual || auto).trim();
  if (!raw) return '';
  // 规则文本执行提示词模板的 EJS(<% %>):按「本楼之前」的变量快照求值(与下方【本轮之前的变量】同基准),
  // 副 API 拿到的是成品规则而非 <% %> 代码;渲染失败内部退回原文。
  return renderWorldInfoText(raw, Math.max(0, floor - 1));
}

export async function buildCorrectionSystem(): Promise<CorrectionContext> {
  const ctx = getContext();
  const chat = ctx?.chat ?? [];
  const floor = prevAiFloor(chat, false);
  if (floor < 0) return { ok: false, error: '当前聊天还没有 AI 回复' };
  const msg = chat[floor];
  if (!msg) return { ok: false, error: '找不到最新 AI 楼' };
  const body = cleanBody(msg.mes);
  const stateBefore = readMvuStatDataBeforeFloor(floor);
  const leaf = (msg.extra as { bbs_leaf?: { delta?: { mvuUpdate?: string } } } | undefined)?.bbs_leaf;
  const currentCmd = typeof leaf?.delta?.mvuUpdate === 'string' ? leaf.delta.mvuUpdate.trim() : '';
  const rules = await currentMvuRulesText(floor);
  const { user, char } = { user: ctx?.name1 || '主角', char: ctx?.name2 || '角色' };

  const blocks: SystemBlock[] = [
    { title: '系统提示词', content: systemPromptFor('correct') },
    { title: '当前设置', content: currentSettingsText(false) },
    { title: '目标楼层', content: `【目标楼层】\n要纠正的是当前最新 AI 楼:第 ${floor} 楼(界面显示 #${floor})。需要提及时写「本楼」或「第 ${floor} 楼」,不要自己估算或标注其他楼号。` },
  ];
  try {
    // 纠正模式也带激活的世界书条目(渲染后的成品):字段语义、状态格式有出处,方便模型对齐命令写法。
    // 激活扫描窗口同自由对话(keepRecent);条目变量按「本楼之前」求值,与本轮之前的变量同基准。
    const start = resolveKeepStart(chat);
    const indices: number[] = [];
    for (let i = start; i < chat.length; i++) indices.push(i);
    const wi = await fetchWorldInfo(chat, indices, user, char, undefined, { stateFloor: Math.max(0, floor - 1) });
    if (wi.trim()) blocks.push({ title: '世界书', content: `【世界书】\n${wi}` });
  } catch {
    /* 世界书读取失败不影响纠正 */
  }
  blocks.push(
    { title: '本楼正文', content: `【本楼正文】\n${body || '(空)'}` },
    { title: '本轮之前的变量', content: `【本轮之前的变量】\n${stateBefore ? JSON.stringify(stateBefore, null, 2) : '未读到'}` },
    { title: '本楼现有命令', content: `【本楼现有命令】\n${currentCmd || '(无)'}` },
    { title: '变量更新规则', content: `【变量更新规则】\n${rules || '(未找到规则,请只按上面的要求输出)'}` },
  );
  return { ok: true, system: blocks.map(b => b.content).join('\n\n'), blocks, floor };
}

/* ============ 初始化模式:上下文 ============ */

function formatVarTemplate(label: string, tpl: { json: Record<string, unknown>; meaning: string; rule: string }): string {
  const hasAny = Object.keys(tpl.json ?? {}).length || tpl.meaning.trim() || tpl.rule.trim();
  if (!hasAny) return '';
  // 只给索引,不塞全文(避免和上下文附件重复、浪费注意力)
  return `${label}: 已配置(结构 ${Object.keys(tpl.json ?? {}).length} 项,含义 ${tpl.meaning.length} 字,规则 ${tpl.rule.length} 字;完整内容需用户在「上下文」里勾选附加)`;
}

function existingConfigText(): string {
  return currentSettingsText(true);
}

export type InitContext = { ok: true; system: string; blocks: SystemBlock[] } | { ok: false; error: string };

export async function buildInitSystem(worldbookFilter?: string[]): Promise<InitContext> {
  const dump = await readFullWorldbooks();
  if (dump.error) return { ok: false, error: dump.error };
  const total = dump.entries.length;
  const totalEnabled = dump.entries.filter(e => e.enabled).length;
  let filtered = false;
  if (worldbookFilter) {
    const allow = new Set(worldbookFilter);
    const entries = dump.entries.filter(e => worldbookEntryAllowed(allow, e.world, e.name, e.uid));
    if (!entries.length) return { ok: false, error: '当前会话没有勾选世界书条目,请先在「世界书条目」里勾选要处理的条目' };
    dump.entries = entries;
    filtered = true;
  }
  const macros = collectMacros(dump.entries);
  const blocks: SystemBlock[] = [
    { title: '系统提示词', content: systemPromptFor('init') },
    { title: '世界书', content: `【世界书】\n${formatWorldbooksForPrompt(dump, { total, totalEnabled, filtered })}` },
    { title: '当前设置', content: existingConfigText() },
  ];
  if (macros.length) {
    const previews = expandMacrosForPrompt(macros);
    const lines = macros.map(m => {
      if (isDynamicMacro(m)) return `${m}\n  动态宏(随机或会改变量),展开值每次不同,写回时必须原样保留`;
      const hit = previews.find(p => p.macro === m);
      return hit ? `${m}\n  展开预览: ${hit.expanded}` : `${m}\n  展开预览: 无法展开(可能是变量宏或未注册的宏)`;
    });
    blocks.push({ title: '世界书里出现的宏', content: `【世界书里出现的宏】\n${lines.join('\n')}` });
  }
  return { ok: true, system: blocks.map(b => b.content).join('\n\n'), blocks };
}

/* ============ 输出解析 ============ */

/** 从模型输出里取出变量更新命令(去掉代码块/外层标签) */
export function parseCorrectionOutput(raw: string): string {
  let t = String(raw ?? '').trim();
  const block = /<UpdateVariable(?:\s[^>]*)?>([\s\S]*?)<\/UpdateVariable\s*>/i.exec(t);
  if (block) return block[1].trim();
  const fence = /```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/.exec(t);
  if (fence) return fence[1].trim();
  return t;
}

/** 纠正模式输出:兼容 JSON(说明 + 变量命令)与纯命令文本 */
export function parseCorrectionResponse(raw: string): { command: string; explanation: string } {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (obj) {
    const command = asString(obj['变量命令'] ?? obj['命令'] ?? obj.mvu_update ?? obj.command);
    const explanation = asString(obj['说明'] ?? obj['解释'] ?? obj.explanation ?? obj.note);
    if (command || explanation) return { command, explanation };
  }
  return { command: parseCorrectionOutput(raw), explanation: '' };
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}
function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function parseInitOutput(raw: string): InitResult | null {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) return null;
  const rule = asString(obj['变量规则'] ?? obj.mvu_rules ?? obj.mvuRules);
  const cvRaw = asRecord(obj['自定义变量'] ?? obj.custom_vars ?? obj.customVars);
  const cvJson = asRecord(cvRaw['结构'] ?? cvRaw.json ?? cvRaw.structure);
  const cvMeaning = asString(cvRaw['含义'] ?? cvRaw.meaning);
  const cvRule = asString(cvRaw['规则'] ?? cvRaw.rule);
  const vars =
    Object.keys(cvJson).length || cvMeaning || cvRule
      ? { json: cvJson, meaning: cvMeaning, rule: cvRule }
      : null;
  const fieldsRaw = obj['字段'] ?? obj.fields;
  const fields = Array.isArray(fieldsRaw)
    ? fieldsRaw.map(f => {
        const r = asRecord(f);
        return {
          path: asString(r['路径'] ?? r.path),
          meaning: asString(r['含义'] ?? r.meaning),
          storyRelated: (r['剧情相关'] ?? r.story_related ?? r.storyRelated) === true,
          note: asString(r['备注'] ?? r.note),
        };
      }).filter(f => f.path || f.meaning)
    : [];
  const overlapsRaw = obj['重复内容'] ?? obj.overlaps;
  const overlaps = Array.isArray(overlapsRaw) ? overlapsRaw.map(x => asString(x)).filter(Boolean) : [];
  const wbRaw = obj['世界书改写'] ?? obj.worldbook_edits ?? obj.worldbookEdits;
  const worldbookEdits = Array.isArray(wbRaw)
    ? wbRaw
        .map(item => {
          const r = asRecord(item);
          const op = asString(r['操作'] ?? r.action);
          const action: 'rewrite' | 'disable' | 'delete' = /删除|delete/i.test(op)
            ? 'delete'
            : /禁用|disable/i.test(op)
              ? 'disable'
              : 'rewrite';
          return {
            world: asString(r['世界书'] ?? r.world ?? r.book),
            entry: asString(r['条目'] ?? r.entry ?? r.name),
            action,
            content: asString(r['新内容'] ?? r.content ?? r.new_content ?? r.newContent),
            reason: asString(r['说明'] ?? r.reason ?? r.note),
          };
        })
        .filter(e => e.world && e.entry && (e.action !== 'rewrite' || e.content))
    : [];
  const note = asString(obj['说明'] ?? obj.note ?? obj.summary);
  const progress = asString(obj['进度'] ?? obj.progress ?? obj.step);
  const next = asString(obj['下一步'] ?? obj.next ?? obj.next_step ?? obj.nextStep);
  if (!rule && !vars && !fields.length && !overlaps.length && !worldbookEdits.length && !note && !progress && !next) return null;
  return { rule, vars, fields, overlaps, worldbookEdits, note, progress, next };
}
