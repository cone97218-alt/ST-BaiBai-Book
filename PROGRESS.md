# 开发进度记录（供后续接手）

最后更新：2026-12-31。本文件记录这一轮改造做了什么、改在哪、怎么验证、还剩什么没做，方便换人或换 AI 继续开发。

---

## 1. 项目与构建

- 仓库：`cone97218-alt/ST-BaiBai-Book`（SillyTavern 扩展，Vue 3 + TS + Vite，UI 在 Shadow DOM）。
- 本机实际运行目录（直接改在这里，改完构建 `dist/`）：
  `C:\Users\dday9\AppData\Roaming\com.tauritavern.client\data\extensions\third-party\ST-BaiBai-Book`
- 工作区里的 `_repo_st/` 是带 `node_modules` 的构建/测试副本：把真实目录的 `src/` 覆盖过去后运行 `vitest` / `vite build`，再把 `dist/` 拷回真实目录。
- 验证命令（在带 `node_modules` 的目录）：
  - 类型检查：`./node_modules/.bin/vue-tsc --noEmit`（仅剩既有报错：`src/memory/fieldInjection.test.ts`、`vite.config.ts` 缺 node 类型）
  - 测试：`./node_modules/.bin/vitest run`（当前 11 个文件、224 个用例全过）
  - 构建：`./node_modules/.bin/vite build` → 产物在 `dist/`
- 注意：当前真实目录里的改动**未 git commit / push**；`dist/` 已随源码重建。

## 2. 本轮新增/改造的功能

### 2.1 摘要提示词模块化（4 个可开关模块）

- 原 `src/memory/prompts/summary.txt`（72KB 单文件）拆成 `src/memory/prompts/summary/`：
  - `base.txt`：公共基座（任务/总则/输出结构/摘要/模板字段/输出格式/输入区/检查协议），含 `@@MVU_*@@` 占位（在 `fill()` 之后替换，避免卡世界书内容里的 `{{...}}` 被误吞）
  - `mod-scenes.txt`、`mod-npcs.txt`、`mod-npcs-loc.txt`、`mod-npcs-tail.txt`、`mod-items.txt`、`mod-items-loc.txt`、`mod-situation-plans.txt`：模块规则片段（`*-loc` 是依赖「场景」模块的位置/随行规则，场景关闭时不拼入）
  - `fields-*.txt`：各模块在【输出结构】JSON 骨架里的字段行；`input-*.txt`：输入材料块
- 模块定义与拼装：`src/memory/promptModules.ts`
  - 模块：`scenes`（位置+场景地点）、`npcs`（主角档案+伤势+NPC 名册+好感+生活小档案）、`items`（物品）、`situationPlans`（眼下局势+计划/悬念）。摘要始终开启；自定义变量无开关（空模板零开销）。
  - 关键函数：`moduleOn` / `buildModuleFields` / `buildStateChangesFields` / `buildModuleStateInputs` / `buildTemplateFieldRules` / `buildSelfCheckIncrement` / `moduleRulesText` / `moduleDefaultRules` / `filterDeltaByModules`（落盘前丢弃已关模块字段；场景关时同时剥离角色/物品里的 `location`/`locationEvidence`/`follow`）/ 思考清单分段 `THINKING_HEAD`、`THINKING_TAIL`、`THINKING_SELF_CHECK`、`buildModuleThinkingItems`、`buildModuleReviewItems`
  - `base.txt` 中 `@@MVU_RULES@@` / `@@MVU_FIELD@@` / `@@MVU_STATE@@` 由 `prompts.ts` 的 `buildSummaryPrompt` 在 `fill()` 后替换。
- 模块开关与模块规则文本都**按角色卡保存**（见 §2.3）。
- 自定义整份摘要模板（`prompts.summary` 非空且不等于内置）不受模块开关与 MVU 段影响。

### 2.2 MVU 变量接管（不碰 MVU 的「额外模型解析」）

- 目标：由柏宝书副 API 顺便按卡的 `[mvu_update]` 世界书条目更新 MVU 变量，省掉 MVU 自己再调一次模型，也不污染正文。
- 文件：`src/memory/mvuSync.ts`
  - `collectMvuUpdateEntries()`：经 `window.TavernHelper.getWorldbookNames/getWorldbook` 只读**当前角色/聊天启用的世界书**（角色绑定主+附加、全局启用、聊天绑定），取 comment/name 含 `[mvu_update]` 的条目（禁用条目也读）
  - `collectMvuRulesText()`：拼接规则正文
  - `isMvuBridgeAvailable()` / `detectMvuStorage()`（消息级 / 聊天级 / 未读到；**只支持消息级**）/ `readMvuStatDataBeforeFloor` / `readLatestMvuStatData`
  - `recomputeMvuFrom(startFloor)`：串行+合并队列。按楼重放：基准=startFloor-1 楼变量（第 0 楼用 chatMetadata 的 `baibai_mvu_base` 初始基准）；每楼若有有效叶子且 `delta.mvuUpdate` 非空，则 `Mvu.parseMessage(update, prev)`，否则沿用 prev；与现有变量不同才 `Mvu.replaceMvuData(next, {type:'message', message_id})`，随后广播 `mag_variable_update_ended` 并 `setChatMessages([{message_id}], {refresh:'affected'})` 重渲染。
- 数据流：
  1. `engine.ts` 摘要前：若 `isMvuTakeoverHere() && isBuiltinSummaryPrompt()`，取 `mvuRules`（手动规则优先，否则自动读）与 `mvuState`（本轮之前的 stat_data）传入 `buildSummaryPrompt`。
  2. 副 API 返回 JSON 多一个字符串字段 `mvu_update`（`promptModules.ts` 的 `MVU_FIELD_TMPL` / `buildMvuRulesSection` / `buildMvuStateBlock` / `MVU_THINKING_ITEM`）。
  3. `apply.ts` 的 `finalizeDelta` 把 `mvu_update` 存成叶子 `delta.mvuUpdate`（类型见 `types.ts` 的 `SummaryDelta.mvu_update` / `StoredDelta.mvuUpdate`）。
  4. 摘要落定后 `engine.ts` 调 `void recomputeMvuFrom(aiFloor)`。
  5. 删叶/编辑叶/批量删叶（`apply.ts` 的 `deleteLeafAt` / `editLeafFull` / `deleteSummarySubtrees`）后同样从受影响楼层重放，实现回退。
- 已知限制/注意：
  - 只用消息级变量；聊天级会提示不支持（`detectMvuStorage()==='chat'`）。
  - 需要 MVU 提供 `window.Mvu.parseMessage`；缺失时控制台警告并跳过。
  - `parseMessage` 内部会触发一次 MVU 更新事件（针对临时副本），写回后我们又广播一次；监听 `mag_variable_update_ended` 的脚本可能收到两次。
  - `mvu_update` 若含未转义的换行/双引号会导致整楼 JSON 解析失败（提示词里已要求转义）。
  - 主模型可见的 `[mvu_update]` 世界书条目需用户**手动关闭**（柏宝书不自动屏蔽）。

### 2.3 角色卡级（per-character）设置

`src/api/settings.ts` 中按 `currentCharKey() ?? ''` 存（群聊/无角色用空 key 兜底），helper 均在 `settings.ts`：

| 设置字段 | 含义 | helper |
|---|---|---|
| `promptModulesByChar: Record<string, PromptModuleSettings>` | 4 个摘要模块开关（默认全开；全开时删除该角色记录） | `getPromptModulesHere()` / `setPromptModuleHere(id, on)` |
| `moduleRulesByChar: Record<string, Record<string,string>>` | 4 个模块规则文本覆盖（空=内置） | `getModuleRuleHere(id)` / `setModuleRuleHere(id, text)` |
| `mvuTakeoverByChar: Record<string, boolean>` | 接管 MVU 变量 | `isMvuTakeoverHere()` / `setMvuTakeoverHere(on)` |
| `immediateSummaryByChar: Record<string, boolean>` | 立即摘要（开启接管时 UI 自动打开） | `isImmediateSummaryHere()` / `setImmediateSummaryHere(on)` |
| `mvuRuleByChar: Record<string, string>` | MVU 规则手动覆盖（空=自动读世界书） | `currentCharMvuRule()` / `setCurrentCharMvuRule(text)` |

`UiPrefs.varsTab: string`（`custom` | `mvu`）：变量页签持久化。

### 2.4 立即摘要（immediateSummary）

- `engine.ts`：`summarizeLatestImmediate(floor)`；`bindEngine()` 的 `CHARACTER_MESSAGE_RENDERED(messageId, type)` 处理器在非 `first_message`、最新 AI 楼、无有效叶子且**前面已有用户消息**（`hasUserBefore`）时触发。
- 开场白不会被立即摘要；仍按原逻辑在首次发送时摘（除非标记番外）。
- 旧版默认行为（延后一拍）不变。

### 2.5 提示词清理与解耦

- 模块规则里的跨模块字段引用已改写为泛称；场景依赖段落拆成 `*-loc.txt`（见 §2.1）。
- 共用规则常量（`prompts.ts` 的 `RULE_*`、`TIME_RULE_*`）标题去掉 `═══` 装饰与括号注释，如 `【物品】`、`【场景地点】`、`【NPC 名册】`、`【互动局势】`、`【生活小档案】`、`【计划与悬念】`、`【自定义变量】`、`【摘要撰写】`、`【关系线保留】`、`【时间规则】`；`【内心好感与外在态度规则】` 保留「规则」二字（测试依赖）。
- `TIME_FIELD_WITH_TAGS = ''`（原来是一行 `// 注释` 写在 JSON 骨架里，模型照抄会导致 JSON 非法）；`buildTemplateFieldRules` 说明文字不再用 `{{time_field}}` 拼接。
- `base.txt`【输出结构】下新增 5 条「填写规则」（只输出 JSON、三态、省略规则、合法 JSON、stateChanges）。
- `sanitizeModuleRules` 仍保留作兜底（模块关闭时把残留的 `sceneFocus` 等换成泛称）。

### 2.6 界面改动

- **设置页**（`src/pages/settings/index.vue`）：
  - 摘要设置：4 个模块开关（按角色卡，短标签 场景/角色/物品/局势计划，说明在 title 悬停）。
  - 注入设置：分组为 总开关 / 场景与局势 / 人物 / 物品 / 其他；模块关闭时相关注入开关置灰禁用。
  - 自定义提示词：两个页签「副 API 提示词」「主对话注入提示词」；注入页签按注入顺序分块：记忆块包裹说明（前置/后置，两块共用）→ 历史摘要块 → 当前状态块（各标题）→ 固定提示词；带「查看注入预览」（三张卡片展示真实注入文字）。
  - 标题旁「白话说明」标签 → 弹窗展示**当前状态报告**（按当前角色/聊天实际开关计算：副 API 现在总结什么、主模型现在看到什么、MVU 现在什么情况、数据说明）。
  - 旧版默认摘要提示词（拆分前，trim 后 FNV-1a = `b38b5ffa`）在 `normalize` 时自动回落内置。
- **变量页**（`src/pages/vars/index.vue`）：标题同一行有「自定义变量 / MVU 变量」页签（选择持久化在 `ui.varsTab`）。MVU 页签三个折叠块：接管设置（标题带 已开启/未开启）、MVU 变量规则（标题带 已手动填写/自动读取世界书）、提示词预览（抓到的条目列表 + 副 API 实际多读到的 MVU 段 + 存储位置/框架检测提示）。
- **摘要页**：移除了临时的「开场白不摘要」条（与番外重复）；开场白不摘要请用楼层面板的番外键（`setFloorOmit`，写 `message.extra.bbs_omit`，持久化在聊天记录；设置 → 界面开启楼层面板）。
- 文档：`README.md`、`FAQ.md` 补了摘要模块开关说明。

## 3. 已知问题 / 待办（按优先级）

1. **立即摘要缺少异常保护**：生成报错（429/500）、被中止、内容过短、中途截断时不应立即摘要。建议在 `CHARACTER_MESSAGE_RENDERED` 处理器或 `summarizeLatestImmediate` 里检查：消息是否正常结束（错误/中止标志）、正文长度阈值、截断标记；未达标直接跳过。
2. **`continue`（续写）后不会重新摘要**：旧叶子仍 `leafValid`，立即摘要也不触发；如需续写后重算变量需单独处理（注意与既有 `handleGenerationIntercept` 对 continue 的放行逻辑一致）。
3. **聊天级 MVU 变量不支持**：`detectMvuStorage()==='chat'` 只提示；如要支持，需要设计聊天级变量的基准保存与重放（之前实现过一版已撤回）。
4. **MVU 事件可能双发**：见 §2.2 注意。
5. **开场白 / 番外**：`bbs_omit` 是「彻底不参与记忆」（不摘要、不注入、不隐藏、不计数），对规则/选项类开场白够用；若需要「不摘要但仍保留正文给主模型看」是另一种语义，目前没有。
6. **全局 vs 角色级**：注入设置（`injection`）、摘要档位（`verbosity`）、自动摘要开关（`autoSummaryEnabled`）、`summaryOnlyMode`、副 API 渠道等仍是全局设置；用户之前倾向卡相关设置角色级，后续可按需迁移。
7. **自定义整份摘要模板**不受模块开关 / MVU 段影响（设计如此），文档已注明。
8. **模块规则文本覆盖**按角色存，但自定义文本是整段替换（不会自动附带 `*-loc` 片段；场景关闭时若自定义角色/物品规则里写了 location 字段不会自动清理，只靠 JSON 字段剥离与 `filterDeltaByModules` 兜底）。
9. **多楼重放性能**：删早期楼会从该楼起逐楼 `parseMessage`；聊天很长时略慢（只写有差异的楼层），可接受，必要时可加缓存/仅重放有 `mvuUpdate` 的楼。
10. **提示词质量**：本轮只做了标题去括号、跨模块引用清理、输出结构补充规则；模块正文里的括号说明仍多，若用户要求可继续精简（需回归测试摘要质量）。
11. 其它小项：`settings` 页 4 个模块开关的规则文本编辑仍是「自定义提示词 → 副 API 提示词」里的 4 条（按角色存）；`mvuSync` 的初始基准存在 `chatMetadata` 的 `baibai_mvu_base`，清聊天元数据会丢失基准（第 0 楼重摘可能基于已更新值，极端情况）。

## 4. 关键文件索引

- `src/memory/promptModules.ts`：模块定义、拼装、增量过滤、思考清单分段、MVU 提示词片段、`moduleDefaultRules`
- `src/memory/mvuSync.ts`：MVU 读写/重放/世界书条目收集/存储检测
- `src/memory/prompts.ts`：`buildSummaryPrompt` / `buildSummaryThinking` / `isBuiltinSummaryPrompt` / `SUMMARY_PROMPT` / `RULE_*`
- `src/memory/prompts/summary/*`：拆分后的提示词片段（base + mod + fields + input）
- `src/memory/engine.ts`：摘要主流程（`summarizeFloorWork` 内调 `recomputeMvuFrom`）、`summarizeLatestImmediate`、`bindEngine` 事件
- `src/memory/apply.ts`：`finalizeDelta`（存 `mvuUpdate`）、`deleteLeafAt` / `editLeafFull` / `deleteSummarySubtrees`（调 `recomputeMvuFrom` 回退）、`setFloorOmit` 在 engine
- `src/memory/inject.ts`：`buildStateInjectionText`（模块/注入开关门控）、`buildInjectionText`
- `src/api/settings.ts`：所有新增设置字段、normalize/applyInto、角色级 helper
- `src/pages/settings/index.vue`：摘要设置、注入设置、自定义提示词、白话说明弹窗
- `src/pages/vars/index.vue`：变量页两页签 + MVU 面板
- `src/memory/promptModules.test.ts`：模块开关/解耦/MVU 提示词/增量过滤测试

## 5. 设计决策备忘

- 不启用 MVU 的「额外模型解析」；柏宝书只把 MVU 当变量仓库（`Mvu.getMvuData` / `replaceMvuData` / `parseMessage`）。
- 摘要始终开启，不做「只输出变量不输出摘要」模式。
- 模块开关、模块规则文本、MVU 接管、立即摘要、MVU 规则全部按角色卡保存；页签选择全局持久化在 `ui.varsTab`。
- 开场白立即摘要被禁用（`hasUserBefore` 守卫）；开场白要完全不参与记忆用番外（`bbs_omit`）。
- 提示词模块关闭时同时省略：规则段 + 输出 JSON 字段 + stateChanges/思考清单 + 输入材料块；落盘丢弃 + 注入跳过。

---

## 6. 同日后续补充（在上文之后做的改动）

- **立即摘要保护已加**（`engine.ts`）：`IMMEDIATE_MIN_CHARS = 20`（去空白后正文 <20 字不触发）；监听 `GENERATION_STOPPED` 记录时间，8 秒内不触发立即摘要；`GENERATION_STARTED` 时清零。截断无法直接检测，目前靠「过短 + 停止标记」兜底。开场白仍由 `hasUserBefore` 排除。
- **续写 continue 已支持重摘**：`CHARACTER_MESSAGE_RENDERED` 的 `type === 'continue'` 分支调 `resummarizeAfterContinue(floor)`：等当前摘要任务结束后，已有叶子走 `regenerateFloor(floor)` 替换旧叶子（失败保留旧摘要），没有叶子走 `summarizeLatestImmediate`。同样受过短/停止保护。
- **MVU 双发事件已修**：`mvuSync.recomputeOnce` 不再自己 `emitMvuUpdated`，只保留 `Mvu.parseMessage` 内部发出的那一次 `mag_variable_update_ended`（事件参数就是新数据对象），写回后仍 `refreshMessage` 让状态栏 iframe 重读。注意：监听事件时若立刻 `getMvuData` 可能仍读到旧值（replace 在其后），所以 refresh 不能删。
- **`baibai_mvu_base` 基准兜底**：`saveStoredBase` 同时写 chatMetadata 和 `chat[0].extra.bbs_mvu_base`；`readStoredBase` 元数据缺失时从消息 extra 找回。
- **白话说明**删除了「数据存在哪、会不会外传」一节（作者本人不需要）；仍保留当前状态报告四块中的前三块（副 API 现在总结什么 / 主模型现在看到什么 / 现在 MVU 的情况）+ 开场白番外提示。
- **聊天级 MVU 变量仍不支持**（与 MVU 默认的消息级保持一致即可；检测到聊天级会提示改回按消息存储）。
- **模块规则自定义文本**仍为整段替换，场景关闭时不会改写用户自定义文本里的位置字段（JSON 字段剥离 + `filterDeltaByModules` 兜底）。

---

## 7. 再次补充（性能、异常保护、白话说明）

- **立即摘要保护增强**（`engine.ts`）：触发时对目标楼层拍快照 `takeSnapshot`（chatId / 消息对象 / swipe_id / 正文），等到前一个摘要任务结束、真正发请求前用 `snapshotStillValid` 复核，任何一项变了就放弃；保留 `IMMEDIATE_MIN_CHARS = 20` 与 `GENERATION_STOPPED` 8 秒冷却。参考 MVU 原版额外模型：它在 `MESSAGE_RECEIVED` 触发，跳过 <5 字/首楼/自动请求关/最小字数/触发标签不匹配，用 chatId+消息对象+swipe 闭包校验在途请求，聊天级模块卸载用 abort signal 取消，流式等 `CHARACTER_MESSAGE_RENDERED` 对应楼层再写回。
- **MVU 写回性能**（`mvuSync.ts`）：写回后 `refreshMessages(written)` 一次 `setChatMessages` 批量刷新全部被写楼层（原来逐楼调用）；只对与现值不同的楼层写回；只对带 `delta.mvuUpdate` 的叶子调用 `parseMessage`；`collectMvuUpdateEntries` 加 15 秒缓存（key = characterId|chatId），避免每次摘要重读全部世界书。
- **`getMvu()` 查找范围**：依次查 `window` → `window.parent` → `window.top`（MVU 写在 `window.parent` 上）；`getTavernHelper` 仍只查当前 window。
- **白话说明 v2**：只列当前开启/会发生的事（副 API 现在会总结：摘要 + 已开模块 + 自定义变量若配置 + MVU 若接管；主模型现在会看到：历史摘要块 + 当前状态块实际注入项 + 始终带上 + 正文时间标签提示词；MVU 现在的情况），不列已关闭/不注入的项；自定义变量是否配置改为读 `memory.varTemplates` 三层实际内容（修掉「实际空却显示已配置」的 bug）。
- **命名消歧**：注入设置里的「相对时间标签」改名为「历史摘要相对时间」，说明它与「时间标签提示词」（要求 AI 在正文前后标 `<bbs_start>/<bbs_end>`）不是一回事。
- **开场白不摘要的入口**：设置 → 基本设置 → 打开「启用楼层界面」，然后点开场白下方的番外键（`bbs_omit`）。
- **MVU 框架未检测到**：除查找范围问题外，还可能是 MVU 未启用/未加载完，或卡用的是自定义变量脚本而非 MagVarUpdate（没有 `window.Mvu`，接管无法解析命令）；白话说明会给出对应提示。

---

## 8. 补充（立即摘要正文门槛、报错检测、开场白入口、白话说明去重）

- **立即摘要正文门槛**（`engine.ts`）：`IMMEDIATE_MIN_CHARS = 500`；`countMainTextLength` 先去掉 `<think>/<thinking>/<reasoning>/<reflection>/<analysis>` 整块及剩余 `<...>` 标签，再去空白计数，不足 500 视为没出完/失败/截断，不触发。正文开头 200 字若匹配 `ERROR_TEXT_RE`（Error/错误/请求失败/Request failed/429/500/502/503/504 等报错文案）也跳过。
- **报错弹窗检测**：`hookErrorToasts()` 在 `bindEngine` 时包一层 `window.toastr.error`，任何报错弹窗出现即记录 `apiErrorAt`，15 秒内（`API_ERROR_GUARD_MS`）不触发立即摘要；`GENERATION_STOPPED` 仍是 8 秒冷却。
- **番外/不摘要入口**：不依赖楼层界面，摘要页「摘要」标题右侧新增小按钮「开场白不摘要 / 恢复开场白」（仅当前聊天有开场白时显示），点击对开场白调 `setFloorOmit(floor, !omit)`，写 `message.extra.bbs_omit`，随聊天记录持久化；楼层界面保留给后续楼层 UI 大模块。
- **白话说明去重**：开启「仅注入剧情摘要」时只写一次「主模型只会看到：历史摘要块 + 正文时间标签提示词」，不再重复两遍「时间标签提示词」。注意「历史摘要相对时间」（注入设置里控制历史摘要的昨天/前天标签）与「正文时间标签提示词」（让 AI 在正文前后标 `<bbs_start>/<bbs_end>`）是两回事。

---

## 9. 补充（打断保护改为标志位、正文时间标签独立开关）

- **立即摘要打断保护改为标志位**（`engine.ts`）：删除原来的 8 秒/15 秒时间窗口，改用 `genInterrupted` 布尔：`GENERATION_STOPPED` 或 `toastr.error` 置 true → 本次不触发立即摘要；下一次正常 `GENERATION_STARTED`（非 dryRun）清零。**不会定时重试**；只有下一次生成落定才会重新判断。仍保留 500 字（去标签后）门槛与开头报错文本检测。
- **正文时间标签独立开关**：`apiSettings.timeTagEnabled: boolean`（默认 true）。注入条件改为 `autoSummaryEnabled && timeTagEnabled`（`inject.ts` 的 `estimateInjectionTokenBreakdown` / `refreshInjection`、设置页预览与白话说明同步）。摘要设置里新增开关「正文时间标签提示词」，关闭后：主模型不再收到该提示；摘要改用无标签模式（`TIME_RULE_NO_TAGS`）自行推断 timeStart/timeEnd；隐藏旧楼与积压拦截不受影响。也可继续用「自定义提示词 → 主对话注入提示词 → 时间标签提示词」填 `<none>` 关闭（任一方式）。注意：柏宝书只认 `<bbs_start>/<bbs_end>` 标签，预设自带的其他格式时间标记读不到。

---

## 10. 当前遗留问题与风险清单（2026-12-31 收尾盘点）

> 第 7 节说「开场白不摘要入口 = 基本设置→启用楼层界面→番外键」已过时：现在摘要页「摘要」标题右侧有小按钮「开场白不摘要 / 恢复开场白」（仅开场白存在时显示），写 `message.extra.bbs_omit`；楼层界面仍保留。

### 需要留意 / 可能出问题的点

1. **500 字门槛的副作用**：普通短回复（去标签后不足 500 字）不会触发立即摘要，MVU 写回也会等到下一次用户发消息（走延后摘要路径）才发生。这是按需求设的阈值，若嫌太严可调低 `engine.ts` 的 `IMMEDIATE_MIN_CHARS`。
2. **截断仍无可靠检测**：500 字门槛只能挡短截断；长回复被 max_tokens 截断但字数够时仍会摘。ST 未在消息上保留 finish_reason。
3. **报错检测是启发式**：`toastr.error` 挂钩依赖酒馆全局 toastr 对象与 `bindEngine` 的挂载时机；若报错弹窗在 `CHARACTER_MESSAGE_RENDERED` 之后才弹（流式出错路径顺序不保证），该次仍可能漏挡（靠正文报错正则/500 字门槛兜底）。`genInterrupted` 会被任何 toastr.error 置位，直到下一次 `GENERATION_STARTED` 才清零（期间若走非生成路径的立即触发会被跳过）。
4. **MVU `mvu_update` JSON 转义**：模型没把命令里的换行/双引号转义会导致整楼摘要 JSON 解析失败（提示词已要求，但模型仍可能犯错；失败按现有摘要重试逻辑处理）。
5. **MVU 仅消息级**：聊天级变量不支持（只提示）；需要 MVU 提供 `window.Mvu.parseMessage`；旧版 MVU 或自定义变量脚本无 `window.Mvu` 时接管不可用。
6. **MVU 事件依赖 parseMessage 内部那一次**：事件触发时 `replaceMvuData` 尚未执行，监听事件后立刻 `getMvuData` 的脚本会读到旧值（靠随后 `refreshMessages` 重渲染纠正）；若某状态栏既不监听事件也不在重渲染时重读，就不会更新。
7. **模块规则自定义文本**是整段替换，场景关闭时不会改写自定义文本里的位置字段（JSON 字段剥离 + `filterDeltaByModules` 兜底，数据不会错，只是文本可能提到不存在的字段）。
8. **全局设置尚未按角色迁移**：注入设置、摘要档位、自动摘要开关、`timeTagEnabled`、`summaryOnlyMode`、副 API 渠道等仍全局。
9. **世界书条目缓存 15 秒**：刚改完世界书立刻看预览可能还是旧列表；15 秒后或换聊天/角色即刷新。
10. **白话说明/预览的边界**：`varsConfigured` 读 `memory.varTemplates`（聊天未加载时可能全空）；`mvuAvailable` 查 window/parent/top，跨域 iframe 环境可能查不到。
11. **`toastr.error` 挂钩只挂一次**（`__bbsToastrHooked`）：若酒馆之后替换了 toastr 对象，需重新挂载才会生效。
12. **无单元测试覆盖的部分**：`mvuSync`（重放/写回/回退）、立即摘要保护函数、`resummarizeAfterContinue` 目前只靠逻辑审查与真实酒馆手测；新增改动建议补 mock 测试。
13. **短回复/续写的 MVU 回退**：`continue` 后重摘依赖「立即摘要」开启（接管 MVU 时 UI 会自动开，但用户手动关掉立即摘要后 continue 不会重摘）。

---

## 11. mvuSync 单测与写回性能优化

- **新增 `src/memory/mvuSync.test.ts`（11 个用例）**：用假 `window.Mvu`（Map 存消息级变量 + 极简 `add key n` 命令的 parseMessage）、假 `window.TavernHelper`、假 ST context，覆盖：单楼写回并只刷新一次；空更新/数值没变不写不刷新；多楼按顺序重放且值未变的中间楼不写；swipe 不匹配的旧叶子忽略；无 MVU 变量的楼层跳过；未开启接管/无 window.Mvu 直接返回；删叶回退（中间楼及之后重放）；重摘换新命令不重复叠加；第 0 楼用保存的初始基准且重复重摘不越加越多（基准同时落 chatMetadata 与 chat[0].extra）；`detectMvuStorage`；`collectMvuUpdateEntries` 只读启用世界书且含禁用条目。
- **写回性能优化**（`mvuSync.ts`）：
  1. 去掉调用 `Mvu.parseMessage` 前多余的 `cloneJson(prev)`（`parseMessage` 内部已 klona old_data），每楼少一次整份深拷贝；
  2. 写回判定从整份数据深比较改为只比较 `stat_data`：数值没变（如 no-op 更新）直接跳过写盘和重渲染；
  3. 写回后 `refreshMessages(written)` 一次 `setChatMessages` 批量刷新所有被写楼层（不逐楼调用）；
  4. 世界书 `[mvu_update]` 条目 15 秒缓存（按 characterId|chatId）；
  5. 不重写消息正文（原生 MVU 还会给消息追加 `<StatusPlaceHolderImpl/>` 并再解析一遍正文），只做 parseMessage + replaceMvuData + 一次批量重渲染；事件只保留 parseMessage 内部那一次。
- 全量测试：12 个文件、235 个用例通过。

---

## 12. 自定义变量开关、提示词通读修正、提示文案精简

- **自定义变量独立开关**（按角色卡）：`apiSettings.customVarsByChar: Record<string, boolean>`（缺省/未记录 = 开启，关掉存 false）+ `isCustomVarsEnabledHere()` / `setCustomVarsEnabledHere(on)`。关闭时：`prompts.ts` 的 `vars_state_block`/`vars_field`/`vars_rule` 宏全部置空（副 API 提示词里不出现）；`engine.ts` 落盘前 `delete finalDelta.vars`；`inject.ts` 的 `hasVarState` 加开关门控（不注入主模型）；设置页「摘要设置」模块开关组新增「自定义变量」开关；白话说明仅在「已配置模板且开关开启」时显示该条。模板内容不删。
- **提示词通读修正**（本轮逐个读完了 `mod-npcs.txt`、`mod-npcs-loc.txt`、`mod-npcs-tail.txt`、`mod-items.txt`、`mod-items-loc.txt`、`mod-scenes.txt`、`mod-situation-plans.txt`）：场景关闭时角色模块后两节编号顺延（八、主要角色→五、主要角色；九、退场与复用→六、退场与复用）；退场规则「暂时分开、去了别处用位置与随行字段表达」改为「不用 remove 表达」（不依赖场景字段）；悬空的方括号标签改为自然称呼：`【待摘要正文】`→待摘要正文、`【当前地点】`→当前地点、`【现有物品】`/`【近期物品变动】`→去掉方括号、`【已知地点】`→已知地点、`【未了结】`/`【近期已了结】`→未了结清单/近期已了结清单。未改动规则语义。
- **提示文案精简**：摘要设置里「正文时间标签提示词」「历史摘要相对时间」的灰色说明缩短；变量页 MVU 面板的三段说明缩短；白话说明里 MVU 框架未检测到的解释补充「可能是卡自己写的变量脚本，不必逐卡适配」。

---

## 13. 无 window.Mvu 卡的兼容解析 + 提示词全组合校验

- **内置 MVU 命令兼容解析器**（新文件 `src/memory/mvuCommands.ts`）：`applyMvuCommands(text, oldData)` / `extractMvuCommands` / `parsePath`。支持 `_.set(path, value, reason?)`、`_.add(path, delta, reason?)`、`_.assign(path, key, value)` / `_.assign(path, value)`（数组 push）、`_.remove/unset/delete(path, key?)`、`_.move(from, to)`；支持嵌套点号与 `[n]` 下标路径、字符串内逗号/括号、字面量（字符串/数字/布尔/null/数组/对象）。VWD `[值, 描述]` 只换第 0 项保留描述；`display_data`/`delta_data` 写 `旧->新 (原因)`；不改入参；无可识别命令返回 null。不支持 JSON patch 块与特殊自定义命令格式。
- **mvuSync 降级路径**：`recomputeOnce` 不再强制要求 `window.Mvu`。优先级：有 `window.Mvu.parseMessage` → 原生解析；否则若 `TavernHelper.getVariables/replaceVariables` 可用 → 用 `applyMvuCommands` 解析，写回仍走 `writeMvuData`（replaceVariables）+ 批量重渲染；两者都没有才跳过并警告。新增 `isMvuCompatAvailable()`；设置页白话说明与变量页预览会提示当前走「原生 MVU」还是「内置兼容解析」。
- **测试**：新增 `mvuCommands.test.ts`（10 例）+ `mvuSync.test.ts` 降级写回用例（无 window.Mvu、仅 TavernHelper 变量接口时用内置解析写回并保留 VWD）。全量 13 文件 247 用例通过。
- **提示词全组合校验**（临时脚本，跑完即删）：16 种模块组合 × MVU 开/关共 32 种，断言无 `{{}}` / `@@MVU` 残留、关闭模块的字段/小节/规则不泄漏、MVU 段只在开启时出现，全部通过。尺寸参考：全开 system ≈ 28965 字符 / user 562；仅摘要 system ≈ 9810 / user 131。

---

## 14. 只留摘要提示词导出时发现的修复

把「只留摘要」的完整提示词导出检查后发现并修复：
- **【模板字段】标题重复**：base.txt 已有标题，`buildTemplateFieldRules` 又带了一次 → 去掉函数内的标题，并按 `varsOn`/角色模块决定提及的字段与规则段（时间字段 / lifeDetails / vars）。
- **JSON 骨架尾逗号**：原骨架 `{{time_field}}` 自带尾逗号，当没有模块/vars/MVU 字段时变成非法 JSON → 重构为 `"stateChanges": [...]@@OPTIONAL_FIELDS@@`，由 `buildSummaryPrompt` 运行时按「时间字段（无标签时）+ 模块字段 + vars 字段 + MVU 字段」拼接，每块自带前导逗号、无尾逗号；`buildModuleFields` 改为每块自带前导逗号；`TIME_FIELD_NO_TAGS` 去掉尾逗号；可选字段整体再走一次 `fill(macros)` 避免 `{{user}}`/`{{lifetoday_field}}` 宏残留。
- **自定义变量开关联动**：`assembleSummaryTemplate` 的 `stateChanges` 字段列表按 `varsOn` 过滤 vars、缓存 key 加 vars 位；`buildTemplateFieldRules(mods, varsOn)`；`buildSummaryThinking(user, hasVarsModule=true)` 的自定义变量核查项拆成 `THINKING_VARS_ITEM` 按「变量模块开启且配了模板」加入；`engine.ts` 关闭自定义变量时同时从 `stateChanges` 去掉 vars。
- **总则**跨模块措辞泛化（「人物模块的好感规则」→「启用了人物模块时…」；「人物模块的伤势局部协议」→「对应局部规则」）。
- 导出的样例文件：工作区 `只留摘要时的提示词.txt`（SYSTEM / USER / THINKING 三段，只含 任务、总则、输出结构、摘要、模板字段、时间规则、输出格式、输入区、检查清单）。全量测试 13 文件 247 用例通过。

---

## 15. 兼容「角色卡自带变量引擎」(某一日卡) 的接管

- 发现用户卡「某一日」的角色脚本（`某一日 · MVU 增量变量与开场引擎 v6.9`，角色 PNG 的 `extensions.tavern_helper.scripts`）是一套自写变量引擎：变量按楼存在消息变量 `stat_data`（含 `_rw_*` 元数据），并把最新状态发布到聊天变量 `rw_stat_snapshot`；它从 AI 消息正文里的 `<UpdateVariable>…</UpdateVariable>` 块用 `rwApplyUpdateBlock` 结算；监听 ST 的 `message_received / character_message_rendered / message_updated / message_edited / message_swiped / message_deleted / generation_*` 等事件，重算状态链后 `eventEmit('ravenwood:stat_ReloadUI', …)` 刷新状态栏；启动时置位 `window(.parent).__RW_MVU_ENGINE_ACTIVE__ = true`。
- **接管方案（不改卡脚本、不写自己的命令解析）**：检测到 `__RW_MVU_ENGINE_ACTIVE__` 时走 `recomputeCardEngine`（`mvuSync.ts`）：
  1. 按楼把叶子 `delta.mvuUpdate` 规范成 `<UpdateVariable>\n…\n</UpdateVariable>` 块；先 `stripUpdateBlocks` 去掉正文里已有的 UpdateVariable 块（主模型输出的或上次写的），再决定写入正文末尾或（无更新时）只保留干净正文；
  2. 用 `TavernHelper.setChatMessages([{message_id, message}], {refresh:'none'})` 写回，同步更新本地 `chat[f].mes`；
  3. `ctx.eventSource.emit('message_updated', 最早改动楼)` 触发卡脚本重算状态链（卡脚本自己保存变量、发布 `rw_stat_snapshot`、发 `ravenwood:stat_ReloadUI` 刷新状态栏），最后 `refreshMessages(changed)` 批量重渲染。
  4. 删叶/重摘/回退同样走这里：无叶子的楼移除正文里的块并触发重算 → 卡脚本按新正文链回退。
- UI：`isCardEngineAvailable()`；白话说明与变量页预览显示「角色卡自带变量引擎:已检测到」并说明接管方式；`mvuCommands` 内置解析器仅在没有 Mvu 也没有卡引擎时兜底。
- 测试：`mvuSync.test.ts` 新增卡引擎模式 2 例（写入/替换块并 emit message_updated；删叶后移除块回退）。全量 13 文件 249 用例通过。
- 使用要求：变量页 → MVU 变量 打开接管；把卡里「[MVU 纯增量输出规范]」等变量更新规则贴进「MVU 变量规则」（自动读只找 `[mvu_update]` 标记条目，此卡规则不在带标记条目里）；主模型提示词里让主模型自己输出 `<UpdateVariable>` 的段落建议关掉/删掉（我们写回时会替换旧块，但主模型继续输出会浪费 token）。

---

## 16. 收尾说明（供换模型衔接，2026-12-31）

### 当前 MVU 接管的三种模式（按优先级，代码都在 `src/memory/mvuSync.ts` 的 `recomputeOnce`）

1. **标准 MVU 卡**（有 `window.Mvu.parseMessage/replaceMvuData`）：`parseMessage` 解析命令 → `replaceMvuData` 写消息变量 → 批量 `setChatMessages(refresh:'affected')`。不碰正文。
2. **角色卡自带变量引擎**（`window(.parent/.top).__RW_MVU_ENGINE_ACTIVE__ === true`，例如「某一日」卡的角色脚本 v6.9）：`recomputeCardEngine` —— 把叶子 `delta.mvuUpdate` 规范成 `<UpdateVariable>\n…\n</UpdateVariable>`，先 `stripUpdateBlocks` 去掉该楼正文里已有块，再写到正文末尾（无更新则只留干净正文）；`TavernHelper.setChatMessages([{message_id, message}], {refresh:'none'})` 写回并同步本地 `chat[f].mes`；`ctx.eventSource.emit('message_updated', 最早改动楼)` 让卡脚本从该楼重算状态链（它自己改变量、发 `rw_stat_snapshot`、`eventEmit('ravenwood:stat_ReloadUI')` 刷状态栏）；最后 `refreshMessages(changed)` 批量重渲染。**不解析命令、不写变量**，全部由卡脚本做。该卡自带正则已负责隐藏 `<UpdateVariable>`（显示隐藏 + 不发送给主模型），与主模型自己输出时一致。删叶/重摘/回退同理：更新或移除块 → emit → 卡脚本回退。
3. **兜底**：无 `window.Mvu`、无卡引擎，但有酒馆助手 `getVariables/replaceVariables`：`mvuCommands.ts` 内置兼容解析器（认 `_.set/add/assign/remove/unset/delete/move`）。**这张卡用不到**（模式 2 优先）。用户倾向不自己写解析器，如确认不再需要可删 `mvuCommands.ts` 及其测试、`mvuSync.ts` 中的分支、UI 里 `isMvuCompatAvailable` 相关提示。

### 「某一日」卡使用步骤（一次性）

1. 保持角色脚本启用；变量 → MVU 变量 → 打开「接管 MVU 变量」（自动打开立即摘要）。
2. 把卡提示词里的「[MVU 纯增量输出规范]」整段贴进「MVU 变量规则」（自动读只找带 `[mvu_update]` 的条目，这张卡没有；按角色卡保存）。
3. 主模型提示词里让主模型输出 `<UpdateVariable>` 的段落可关掉省 token（不关也不会冲突，写回会替换旧块）。

### 换模型后优先检查 / 待办

- 用户实测卡引擎模式是否写回并刷新状态栏（看控制台 `[柏宝书]` 提示）。
- 是否删除兜底解析器 `mvuCommands.ts`（等用户确认）。
- 第 10 节列的其余遗留（500 字门槛副作用、截断检测、全局设置未按角色迁移等）未变。
- 测试基线：`vitest` 13 文件 249 用例；`vue-tsc` 仅剩预存 `fieldInjection.test.ts` / `vite.config.ts` 报错；构建用 `_repo_st`（含 node_modules）`vite build` 后把 `dist` 复制回真实目录。

---

## 17. 清理兜底解析器 + 修复「重新生成」不重摘

- **删除 `mvuCommands.ts` / `mvuCommands.test.ts`**（用户决定不要自写解析器）：`mvuSync.ts` 去掉 `applyMvuCommands` 分支，`recomputeOnce` 只保留「标准 MVU（window.Mvu.parseMessage）」与「角色卡自带引擎（`__RW_MVU_ENGINE_ACTIVE__` → 写回 `<UpdateVariable>` 块 + emit `message_updated`）」两条路径；删掉 `isMvuCompatAvailable`，`describeMvuBridge().tavernHelper` 改为内联判断；设置页白话说明与变量页预览去掉兼容解析相关提示（没有 `window.Mvu` 也没有卡引擎时提示确认 MVU 或卡脚本已启用）。
- **修复重新生成（regenerate）**：`engine.ts` 的 `CHARACTER_MESSAGE_RENDERED` 处理器原来只对 `type === 'continue'` 重摘，`regenerate` 因旧叶子仍有效被直接跳过（正文已换但沿用旧摘要/旧 MVU 块）。现改为 `type === 'continue' || type === 'regenerate'` 都走 `resummarizeAfterContinue`（已有叶子 → `regenerateFloor` 替换叶子；无叶子 → `summarizeLatestImmediate`）。
- 测试基线更新：12 文件 237 用例通过（删掉了 mvuCommands 10 例与降级写回 1 例），`vue-tsc` 仅既有报错，`vite build` 成功并同步 `dist`。
- 待办（已和用户提出、尚未实现）：① 写回后的「本楼 MVU 已更新」快捷提示（位置待用户选：变量页 MVU 顶部一行 / 摘要页楼层徽标 / toast）；② 标准 MVU 卡新楼在摘要写回前状态栏可能短暂乱码 → 可在新楼渲染时先把上一楼 stat_data 复制到新楼做占位，待摘要写回再覆盖。

---

## 18. 写回状态框、新楼占位防乱码、翻页重放

- **变量页 → MVU 变量顶部「上次写回」卡片**：`mvuSync.ts` 新增 `MvuWriteInfo { at, mode:'mvu'|'card', status:'updated'|'noop', floors, updates:[{floor,text}] }`、`getLastMvuWrite()`、`subscribeMvuWrite(cb)`，`recomputeOnce` / `recomputeCardEngine` 每次跑完调用 `recordWrite`；vars 页用 `onMounted` 订阅、`onUnmounted` 取消，显示状态（已更新/无变化/暂无记录）、楼层、时间、方式（写入 MVU 变量 / 写回正文变量块），以及一个框显示本次写入的命令文本。
- **新楼占位防乱码**：`seedMvuFloorIfMissing(floor)`（mvuSync.ts）：开启接管、非卡引擎模式、有 `window.Mvu.parseMessage`、当前楼没有 `stat_data` 时，把上一楼（或第 0 楼基准）的 MVU 数据深拷贝写入该楼并刷新；`engine.ts` 在 `CHARACTER_MESSAGE_RENDERED` 一开始就调用（与原生 MVU 在收到消息时先初始化新楼变量的行为一致），摘要写回后覆盖为最新值。
- **翻页（swipe）重放**：`MESSAGE_SWIPED` 处理器在 `reactToChatMutation()` 后，若接管开启则 `recomputeMvuFrom(swipedFloor)`，让标准 MVU 当前页变量 / 卡引擎当前页正文 `<UpdateVariable>` 块与当前页叶子对齐（叶子本就按 `leaf.swipe` 归属，`leafMvuUpdate` 也校验 swipe）。
- 测试 12 文件 237 用例通过，`vue-tsc` 仅既有报错，`vite build` 成功并同步 `dist`。
- 关于宏：柏宝书目前只读变量不展开 `{{...}}`；如需可后续用酒馆的 `substituteParams` 展开世界书规则文本中的静态宏（未实现）。

---

## 19. 规则宏展开开关 + 翻页安全重放

- **规则宏展开**：`apiSettings.mvuExpandMacrosByChar`（按角色卡，缺省开启，关掉存 false）+ `isMvuMacroExpandHere()` / `setMvuExpandMacrosHere()`；`mvuSync.expandMvuMacros(text)` 用 `ctx.substituteParams` 展开 `{{user}}/{{char}}/{{getvar::…}}` 等宏（无宏引擎或展开失败原样返回）。`prompts.ts` 对 `manual || auto` 规则正文先展开再 `buildMvuRulesSection`；变量页预览同步展开。变量页「MVU 变量规则」折叠块新增开关「展开规则里的酒馆宏」。注意：`{{roll:1d20}}` 每次构建提示词只掷一次；卡里给主模型的骰池仍由酒馆自己展开，不受影响。
- **翻页安全重放**：`recomputeMvuFrom(startFloor, { skipLeafless: true })` 新增选项（串行队列记录 pendingSkipLeafless，任一次全量请求优先按全量跑）。翻页（`MESSAGE_SWIPED`）时：先 `seedMvuFloorIfMissing(swipedFloor)`（标准 MVU 当前页没变量时补占位），再 `recomputeMvuFrom(id, { skipLeafless: true })`；`skipLeafless` 下，没有当前页叶子的楼层在标准 MVU 路径不覆盖其变量快照、在卡引擎路径不剥离/改写正文块（避免把未摘页上主模型原始 `<UpdateVariable>` 块误删）；有叶子的页照常按叶子重放。删叶/重摘等回退仍走默认全量（无叶子也清理）。
- 复查结论（重 roll / 继续 / 翻页）：regenerate 与 continue 都在 `CHARACTER_MESSAGE_RENDERED` 中走 `resummarizeAfterContinue`（有旧叶子 → `regenerateFloor` 替换；无叶子 → `summarizeLatestImmediate`）；swipe 未摘页走 `summarizeLatestImmediate` 补摘、已摘页由 `leafValid` 判定。以上三条都依赖该角色开启了「立即摘要」（接管 MVU 时自动开启）。未开启立即摘要时沿用原有延后摘要路径。
- 237 测试通过，`vue-tsc` 仅既有报错，`vite build` 成功并同步 `dist`。

---

## 20. 接手复核（只读，2026-12-31 上午）

- 核对：真实目录与 `_repo_st` 的 `src`、`dist` 逐字节一致；`vitest` 12 文件 237 用例全过；`vue-tsc` 仅剩既有 `fieldInjection.test.ts` / `vite.config.ts` 报错；`mvuCommands` 相关引用为零；`dist` 中含新界面文案（上次写回 / 开场白不摘要 / 角色卡自带变量引擎等）。
- 走查未发现阻塞性 bug；下列为确认过的边界/小项（多数已在 §10 登记，新增标注 ※）：
  - ※ `apply.ts` 的 `editLeafAt`（摘要页行内改摘要文字/时间）不重放 MVU；仅 "编辑全文"（`editLeafFull`）和删叶会重放。要改 mvUpdate 命令必须走编辑全文。
  - ※ `mvuSync.recomputeCardEngine` 把 `<UpdateVariable>` 追加到正文末尾（若有 `<bbs_end>` 会在其后）；摘要时间锚点取「最后一个 `<bbs_start>` 到第一个 `</bbs_end>`」，同楼后续重摘/续写时若正文无标签会读到变量块而非正文。常规聊天有标签不受影响，留意即可。
  - ※ 摘要页「白话说明」弹窗底部提示仍写「到设置→基本设置→启用楼层界面→点番外键」（§10 已注明该说明过时），实际顶部已有「开场白不摘要」按钮。
  - ※ `resummarizeAfterContinue` 仅在 `prevAiFloor(chat,false) === floor` 时生效：在较早的 AI 楼点「继续」且已开立即摘要时不会重摘（接管 MVU 时常见场景是最后一条 AI 楼，不受影响）。
  - ※ `PROGRESS.md` §2.1 头注释仍写「自定义变量无开关（空模板零开销）」，已被 §12 的 `customVarsByChar` 开关取代；§2.2 第 1 条所写的 `isBuiltinSummaryPrompt()` 门控仍在（engine.ts:1283、1358），自定义整份模板下不接管 MVU，与 §3.7 一致。
  - 已登记未变：500 字门槛副作用、长回复截断无法检测、`toastr.error` 挂钩时机、模块规则整段替换、全局设置未按角色迁移、世界书条目 15 秒缓存、`mvuSync`/立即摘要部分函数无单测（已有 13 例 mvuSync 测试）。
- 本次未改动源码；如需修上述任一项，等确认后再动。

### 20.1 改动：白话说明弹窗底部提示改指向新入口

- `src/pages/settings/index.vue` 白话说明弹窗底部那句旧提示（「到设置→基本设置→启用楼层界面→点番外键」）改为「在摘要页顶部点『开场白不摘要』按钮即可，标记随聊天记录保存」。
- 已同步 `src` 到 `_repo_st`、`vite build`、`dist` 拷回真实目录并确认新文案在产物中；测试与类型检查不受影响（未跑全量，纯文案改动）。


---

## 21. 手动编辑当前 MVU 值 + 卡引擎适配按角色卡绑定（2026-12-31）

- **卡引擎适配强绑定「某一日」**（`mvuSync.ts`）：新增 `CardEngineAdapter` 登记表 `CARD_ENGINE_ADAPTERS`（目前只有 `{ id:'mouyiri', label:'某一日', match: 角色名或头像含「某一日」 }`）+ `currentCardEngineAdapter()` / `cardEngineLabel()`。`cardEngineActive()` 现在要求「当前角色卡命中登记 + 脚本置位 `__RW_MVU_ENGINE_ACTIVE__`」两者同时成立；没登记的卡即使置位标志也不走卡引擎适配（后续给别的卡适配只需在登记表加一条，互不影响）。`isCardEngineAvailable()` / 预览 / 白话说明同步显示命中的卡名。
- **变量页 MVU 页签新增小铅笔**（`src/pages/vars/index.vue`）：面板顶部右侧一个 26px 图标按钮（title「编辑当前 MVU 变量」），打开弹窗编辑；不新增长标签。卡引擎模式下弹窗改为编辑 `<UpdateVariable>` 里的命令文本。
- **手动改值逻辑**（`mvuSync.ts`）：
  - `readCurrentMvuEditable()`：标准 MVU 取最新一楼 `stat_data` 的 JSON 文本；卡引擎取最新一楼叶子 `mvuUpdate`（没有则正文块内文本），返回 `{ floor, mode:'mvu'|'card', text }`。
  - `writeCurrentMvuEditable(text)`：标准 MVU 校验 JSON → `{...existing, stat_data: new}` → `replaceMvuData` → 给该楼打 `extra.bbs_mvu_manual` 手动标记 → 刷新该楼；卡引擎改写叶子 `delta.mvuUpdate`（无叶子则直接改正文块并 emit `message_updated`）→ `recomputeCardEngine(floor, true)` 写回并让卡脚本重算。
  - `recomputeOnce` 遇到手动标记楼层时以该楼现有 `stat_data` 为基准跳过叶子命令，后续楼层从它继续重放 → 手动改的值不会被下次重算覆盖。
  - `clearMvuManualFlag(floor)` 在叶子变动处调用：`apply.ts` 的 `deleteLeafAt` / `editLeafFull` / `deleteSummarySubtrees`、`engine.ts` 的 `applyLeafForFloor`（新叶/重摘）→ 该楼被重新摘要或删叶后手动值失效，新命令重新生效。
- **测试**：`mvuSync.test.ts` 新增 4 例（非「某一日」卡不走卡引擎、标准 MVU 手动编辑+重算保留+后续楼层续算+清标记回退、JSON 不合法不写、卡引擎改命令写块并 emit）。全量 12 文件 241 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。
- 说明：标准 MVU 下手动改值直接写 `stat_data`（状态栏/变量查看器读同一份）；卡引擎下手动改的是本楼命令文本（正文块是源头，卡脚本重算后状态栏/查看器同步）。「某一日」卡在正文无叶子时也能直接改块。

---

## 22. AI 对话页（三模式 + 流式 + 编辑/删除/重生成 + 确认写回）（2026-12-31）

### 入口与布局
- 导航栏新增「对话」页（`src/pages/chat/index.vue`，`registry.ts` 排在摘要之后；`Icon.vue` 新增 `chat` 气泡图标）。`App.vue` 给 `<main>` 加 `:class="{ 'is-chat': current.id === 'chat' }"`，`base.css` 里 `.bbs-body.is-chat` 去掉内边距、改为 flex 容器，对话页撑满内容区自己滚动；消息区左右气泡贴边（用户右、助手左）。
- 导航栏：`NavBar.vue` 收紧间距（图标 21px、上下 padding 9px、item `flex:1 1 0; min-width:0`、顶部非窄屏 `flex:0 0 auto` + `overflow-x:auto`），7 项在手机端不分行。

### 数据与存储
- `src/st/tauritavern.ts`：TauriTavern 聊天存储封装（`__TAURITAVERN__.api.chat.current.handle().store.getJson/setJson/deleteJson`，等 `ready`），拿不到接口时返回 null/失败，由调用方降级。
- `src/chat/store.ts`：模块级 reactive 状态（`chatState`），对话记录存 TauriTavern 命名空间 `baibai-book-chat` 键 `threads`（每聊天独立，不膨胀聊天文件），失败降级 localStorage（`bbs.chat.threads.<chatId>`）。每个模式一条独立线程；`CHAT_CHANGED` 时停止生成并重载；生成期间切聊天不把旧线程写进新聊天。
- 类型见 `src/chat/types.ts`（`ChatItem`、`CorrectionProposal`、`InitResult` 等）。

### 三种模式
- **自由对话**：`buildFreeChatSystem()` 拼角色卡、主角设定、当前激活世界书（`fetchWorldInfo`，从 engine 导出）、当前状态、历史摘要、最近 6 条剧情；提示词默认很短，可在对话设置里覆盖。
- **纠正变量**：默认针对最新 AI 楼（`prevAiFloor(chat,false)`）。`buildCorrectionSystem()` 拼本楼正文、本轮之前 stat_data、本楼现有命令、MVU 规则（手动优先/自动读 `[mvu_update]` 条目，展宏）。模型只输出新命令，`parseCorrectionOutput` 去代码块/标签；显示为待确认卡片，点「点一下覆盖原来」才调 `applyMvuUpdateForFloor`（`mvuSync.ts`：标准 MVU 改叶子命令→清手动标记→从该楼重放；卡引擎改叶子命令→重写正文块→触发重算；无叶子时卡引擎直接改正文块）。最新楼没有摘要时直接提示先摘要。
- **初始化**：`src/chat/worldbook.ts` 读当前角色/聊天启用的**完整世界书**（含禁用条目；`readFullWorldbooks`），`buildInitSystem()` 拼完整世界书 + 柏宝书已有配置（摘要模块/自定义变量开关与三层模板/当前 MVU 规则）+ 世界书里出现过的宏。输出 JSON（中文键）：`变量规则`、`自定义变量{结构,含义,规则}`、`字段[{路径,含义,剧情相关,备注}]`、`重复内容`、`说明`；`parseInitOutput` 兼容中英文键。卡片分块展示，点「点一下覆盖 MVU 变量规则」写 `setCurrentCharMvuRule`；点「点一下覆盖自定义变量模板」写 `replaceVarsTemplate`（有角色写角色层，否则聊天层）。

### 流式与交互
- `src/api/client.ts`：`RequestOptions.onDelta(delta, full)`；SSE 增量回调、非流式整段回调一次。
- 对话请求：`getChannelForTask('chat')`（设置页副 API 新增「对话使用」渠道；`TaskType` 加 `'chat'`，`assignments`/`chatPrompts` normalize 兜底）；默认强制 `stream:true`，未收到任何增量就报错时回退非流式重试一次；未指派渠道则走主 API（非流式）。
- 交互：流式输出 + 停止按钮；用户/AI 消息可编辑、删除；AI 消息可重新生成（删掉该条及之后重发）；用户消息可「保存并重新生成」；纠正/初始化的待确认卡片可丢弃或重新生成。
- 对话设置弹窗（页头齿轮）：对话渠道选择 + 三个模式的系统提示词覆盖（`apiSettings.chatPrompts`，全局保存，留空用内置）。

### 测试与构建
- 新增 `src/chat/prompts.test.ts`（命令/初始化 JSON 解析）、`src/st/tauritavern.test.ts`（TT 存储封装）；`mvuSync.test.ts` 新增 `applyMvuUpdateForFloor` 标准/卡引擎两例。全量 14 文件 251 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。
- 未做（待与用户确认）：初始化结果「改写并填回原世界书条目」——涉及写世界书，需先定 TavernHelper 写入接口、备份与确认方式，目前只做到读完整世界书 + 拆分 + 填入柏宝书设置。

---

## 23. AI 对话打磨:去时间、编辑/按钮样式、思维链、基础知识、提示词扩写（2026-12-31）

- **去掉消息时间**：对话气泡不再显示时间（`at` 字段保留在数据里，不展示）。
- **编辑界面重做**：编辑中的气泡改为中性卡片（不再沿用用户气泡的强调色）；「取消 / 保存并重新生成 / 保存」改用全局 `.bbs-btn`，并在对话页补 `.bbs-btn-sm` 尺寸；修正 `.bbs-mini-btn` 在对话页未定义导致原生按钮丑的问题。
- **纠正卡片样式**：说明文字 + 命令块 + 主按钮「点一下覆盖原来」+ 次按钮「丢弃」（`.bbs-chat-discard`，hover 变危险色）；命令为空（模型判断无需修改）时主按钮禁用。
- **原生思维链**：`api/client.ts` 的 `RequestOptions` 新增 `onReasoning`，SSE 与整段响应都会取 `reasoning_content / reasoning / thinking`；`chat/store.ts` 写入 `ChatItem.reasoning`，并把正文里 `<think>/<thinking>/<reasoning>/<reflection>/<analysis>` 标签块拆出来（结束后拆）；对话页用可折叠的「思考过程」块展示（生成中默认展开）。
- **记忆系统基础知识**：新增 `src/chat/knowledge.ts`（`MEMORY_KNOWLEDGE`），解释叶子/历史摘要/当前状态/场景树/在场/随行/物品可达/好感/番外/时间标签/四个摘要模块/自定义变量与 MVU 变量/主模型看到什么；`systemPromptFor` 统一拼在三种模式提示词后面，不提「你在某插件里」。
- **提示词扩写**：`src/chat/prompts.ts` 三个内置提示词全部重写（自由对话：回答依据、缺信息怎么说、只读不改数据；纠正变量：读正文→对照变量→按规则改→说明原因、冲突处理、JSON 输出；初始化：通读含禁用条目的完整世界书、拆变量规则/自定义变量、字段表、重复内容、宏、不编造）。全文见根目录 `CHAT_PROMPTS.md`。
- **纠正模式输出改为「说明 + 变量命令」**：默认要求输出 JSON `{ "说明": "...", "变量命令": "..." }`；新增 `parseCorrectionResponse`（兼容纯命令文本回退）；`CorrectionProposal` 增加 `explanation`，界面同时显示说明与命令。
- **文档**：新增 `CHAT_TODO.md`（未完成/待讨论清单）与 `CHAT_PROMPTS.md`（三模式提示词 + 基础知识全文）。
- 测试：`prompts.test.ts` 增加 `parseCorrectionResponse` 与基础知识注入用例；新增 `chat/store.test.ts`（保存后重新加载能读回历史、换聊天不串）。全量 15 文件 257 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 24. 基础知识全面补齐 + 提示词定位修正（2026-12-31）

- **重写 `src/chat/knowledge.ts`（`MEMORY_KNOWLEDGE`，约 4.2k 字）**：对照代码逐项补齐柏宝书基础知识——
  - 楼层/叶子/翻页/重摘/删叶/压缩总结（一级、二级等）/历史摘要/导入历史/带数据建新对话/番外/保留窗口（keepRecent 数 AI 楼）/补摘与积压拦截；
  - 当前状态全部字段：时间地点与地点路径/时间标签/相对时间、场景树（路径、描述、父级、reparent、当前链详细+其他仅名称）、主角档案（性别年龄身份外貌着装状态、年龄锚点、伤势局部补丁）、角色名册（档案层与即时层、位置与随行、在场/附近/离场、主要角色、好感五档 -2~2 内外独立与说明）、物品（随身/寄存/可达/变动日志/服装不算物品）、互动局势（局面/参与者/张力/即将发生、整卡覆盖与清空）、计划与悬念（plan/suspense、未了结/已了结、完成/取消/失败+原因、改期/了结、近期已了结）、生活小档案（归属、主题、关键词、时效、置顶/活跃/沉降、置顶≤5 总≤6）、自定义变量（三层模板、含义给主/副 API、规则只给副 API、值每聊天独立、set/assign/remove/add 路径命令、旁注、按角色开关）、MVU 变量（标准 MVU 与卡引擎、mvu_update、UpdateVariable、重放回退、手动改值标记、同源查看器、主模型规则条目需自关）；
  - 摘要模块与字段约定（四模块开关、三态、事实来源、仅好感可估算、长期档案与当前快照、详细/精简档位）；
  - 主模型看到什么（历史摘要块、当前状态块、时间标签提示、保留窗口全文、向量召回、仅摘要模式、简报标题）；
  - 常见界面与操作（摘要页/变量页/角色页/物品页/场景页/设置页/白话说明）。
- **提示词定位**：三个模式开头改为「你是柏宝书的对话助手，当前在自由对话/纠正变量/初始化模式」，知识块开头说明柏宝书是什么、对话页三种模式各做什么；自由对话最后一条改为「如果用户要求你修改数据，说明你只负责回答问题，建议用户到『纠正变量』模式处理」。不再出现「记忆系统」这种模糊称呼。
- `CHAT_PROMPTS.md` 已按源码重新生成（三模式提示词 + 完整基础知识全文）。
- 测试：`prompts.test.ts` 基础知识用例更新为检查柏宝书基础知识关键项；全量 15 文件 257 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。
- 备注：对话页「正文里的 `<think>` 标签块」指**对话页 AI 回复的正文**，不是酒馆剧情正文；酒馆剧情正文在摘要链路里由 `clampToTimeTags` 等清洗。改写并填回世界书暂不做，按用户要求先打磨整体。

---

## 25. 基础知识复核 + 初始化写回世界书（2026-12-31）

- **基础知识再复核**：逐项对照 `types.ts`、`apply.ts`、`inject.ts`、`engine.ts`、`promptModules.ts`、`mvuSync.ts`、`lifeDetails.ts`、`select.ts`、`carryover.ts`、`vector/recall.ts`，确认 `MEMORY_KNOWLEDGE`（约 4.7k 字）覆盖叶子/翻页/重摘/删叶/压缩层级/导入历史/带数据建新对话/番外/保留窗口/补摘拦截、全部状态字段（含好感五档、在场三档、物品随身与寄存、计划三种结局、生活小档案三层与上限、自定义变量三层与四种命令、MVU 两种模式与手动改值）、摘要模块/三态/详细与精简档位、主模型注入与向量召回、常见界面操作；补充「六、初始化与写回」。
- **初始化提示词重写**：除写给柏宝书的「变量规则 / 自定义变量 / 字段 / 重复内容」外，新增「世界书改写」清单（改写或禁用条目，不删除）；明确先判断条目类型（纯规则/混合/纯剧情/无关），把规则搬到柏宝书后必须从世界书删掉或禁用，与已有配置重复的条目/宏展开内容也要清理，无关剧情不动，不翻译字段名，不确定写进说明。纠正提示词补了「数值与对象必须来自正文或用户要求、不要重复应用已生效改动」。
- **初始化写回世界书**：
  - `chat/types.ts`：新增 `WorldbookEdit`，`InitResult.worldbookEdits`，`initApplied.worldbook`。
  - `chat/prompts.ts`：`parseInitOutput` 解析「世界书改写」数组（改写/禁用，兼容英文键）。
  - `chat/worldbook.ts`：`applyWorldbookEdits` 按世界书分组，匹配条目名（name/comment），用酒馆助手 `updateWorldbookWith`（没有则退回 `replaceWorldbook`）改写内容或设 `enabled:false`；写前把原条目备份到 TauriTavern 存储键 `worldbook-backup`（失败退 localStorage）；不删除条目；找不到条目会报错且不写。
  - `chat/store.ts`：`applyInitWorldbook` 执行写回并标记已应用。
  - `chat/index.vue`：初始化卡片新增「世界书改写」块，逐条显示 世界书 › 条目、操作、说明、新内容；按钮「点一下写回世界书」→ 再点一次「再点一次确认写回」才执行。
- 文档：`CHAT_PROMPTS.md` 按源码重生成；`CHAT_TODO.md` 把世界书写回移入已做，补充未做项（世界书备份恢复界面等）。
- 测试：新增 `chat/worldbook.test.ts`（改写/禁用保留其它字段、找不到条目不写），`prompts.test.ts` 增加世界书改写解析用例。全量 16 文件 260 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 26. 多会话 + 对话与聊天绑定（2026-12-31）

- **对话与聊天绑定**:对话记录仍按聊天存 TauriTavern 存储（键 `threads`），不可用时降级 localStorage（键带 chatId）；新建/切换聊天后旧对话自然消失，不串。初始化结果写入角色级 MVU 规则、角色/聊天级自定义变量模板、世界书条目，跟随角色/世界书保存，换聊天仍有效；对话设置弹窗里加了说明。
- **多会话**（`src/chat/store.ts` 重构）：
  - 数据结构升级为 `sessions: ChatSession[]`（id/mode/title/items/createdAt/updatedAt）+ `active: { free, correct, init }`；持久化 `version: 2`。`normalizeStore` 兼容第一版 `{ free, correct, init }`，自动迁移成会话。
  - 每个模式可有多条会话：`newSession`（当前为空会话时不重复新建）、`switchSession`、`deleteSession`（删除当前则切到同模式最后一条或空）；会话标题自动取第一条用户消息前 20 字（默认「新对话」）。
  - 发送/编辑/删除/重新生成/确认写回都改为按当前会话操作；`findItem` 跨会话查找确认项；生成中切会话被阻止，切聊天仍有 chatId 守卫。
- **界面**（`src/pages/chat/index.vue`）：顶部模式页签下新增会话栏——`BbsSelect` 会话下拉 + 新建（+） + 删除（垃圾桶，带 `ConfirmDialog` 确认）；移除原来的「清空当前对话」按钮（由删除会话替代）；空状态/会话栏随模式切换刷新。
- 测试：`chat/store.test.ts` 重写为会话模型，新增「旧版线程迁移」「新建/切换/删除会话」用例。全量 16 文件 262 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。
- 文档：`CHAT_TODO.md` 已把多会话/聊天绑定移入已做，剩余待办更新；`CHAT_PROMPTS.md` 同步了基础知识里的多会话说明。

---

## 27. 对话页打磨：顶栏合并、Markdown、回顶回底、当前设置、初始化空白修复、确认小弹窗（2026-12-31）

- **顶栏合并**：对话页原来的「模式页签行 + 会话栏」两行合并为一行——模式页签 + 会话下拉 + 新建/删除/设置按钮；移动端收紧按钮尺寸，避免挤压。
- **Markdown 渲染**（`src/chat/markdown.ts`）：轻量自实现（无第三方库），先转义 HTML 再做块级/行内替换；支持标题、段落与换行、粗体/斜体/删除线、行内代码、代码块、引用、无序/有序列表、分隔线、链接、简单表格。对话正文、纠正说明、初始化说明都走 Markdown；气泡内补了 `.bbs-chat-md` 样式。
- **回顶/回底**：消息区右下角新增悬浮按钮，滚动离开顶部/底部超过 240px 时出现；`scrollToTop` / `scrollToBottom` 平滑滚动。
- **当前设置快照**（`chat/prompts.ts` 的 `currentSettingsText`）：自由对话、纠正变量、初始化三种模式的上下文都附上当前柏宝书设置——插件总开关、当前角色/是否排除、自动摘要、正文时间标签、仅摘要模式、摘要档位、四个摘要模块、自定义变量开关与三层模板是否配置、MVU 接管/立即摘要/引擎类型/规则来源/宏展开、注入设置与主角/NPC 字段开关、保留窗口、向量召回、世界书模板渲染、排除世界书数、对话渠道。初始化模式同时附完整三层变量模板与当前 MVU 规则。
- **思维链换行修复**：`normalizeReasoningText` 把中转/模型返回的字面量 `\n`、`\r\n`、`\t` 还原成真实换行；流式接收、内联 `<think>` 拆分、读取旧记录时都会过一遍。
- **初始化空白 bug 修复**：旧版初始化消息缺少后来新增的 `worldbookEdits` 字段，模板里 `.length` 取到 undefined 导致渲染报错整页空白。现在 `normalizeItem` 读取时补齐 `worldbookEdits/fields/overlaps/rule/note/vars`，模板里也全部改成可选链与默认空数组。
- **覆盖变量确认弹窗**：纠正卡片的「覆盖变量」按钮不再直接写回，改为打开简约小弹窗（`ModalMask` 自绘，非原生弹窗），显示楼层与命令，点「确认覆盖」才执行；卡片说明改用 Markdown 渲染。
- **确认读正文清洗**：自由对话的「最近剧情」与纠正变量的「本楼正文」都走 `cleanBody`（与摘要同一套：去思维链标签、注释、旧 horae、图片标签、自定义剔除标签、托管旁注，并裁剪到时间标签区间）。
- **提示词预览说明**：对话设置弹窗补了一句「输入框里显示的是内置提示词的预览（较长，可滚动）；实际发送还会自动附上柏宝书基础知识与当前上下文」。
- 测试：新增 `chat/markdown.test.ts`（5 例）与旧初始化结果补齐字段用例；全量 17 文件 268 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 28. 基础知识补插件自身 + 初始化提示词强化（2026-12-31）

- **基础知识补全「零、柏宝书是什么」**（`chat/knowledge.ts`）：说明柏宝书是酒馆长期记忆扩展、提供的能力、七个页面、三种对话模式、数据存放位置（叶子在消息扩展数据、总结在聊天元数据、设置跨设备同步、对话记录按聊天存 TauriTavern）、每次对话附带【当前设置】且以它为准、对话助手只回答不直接改数据。`MEMORY_KNOWLEDGE` 现约 5.0k 字。
- **当前设置更全**（`chat/prompts.ts` 的 `currentSettingsText`）：在原有开关/模块/注入/引擎/渠道基础上，补主角注入字段、NPC 注入字段、提示词覆盖数量、排除角色数、自定义剔除标签数；初始化模式继续附完整三层变量模板与当前 MVU 规则。
- **初始化提示词重写强化**（约 1.6k 字）：
  - 明确目标：写给柏宝书的变量体系 + 写给世界书的清理清单，两边不重复、不遗漏、不冲突；
  - 四步流程：通读分类（纯规则/混合/纯剧情/无关）→ 写给柏宝书（变量规则、自定义变量、字段、重复内容）→ 写给世界书（纯规则禁用、混合改写只留剧情、重复片段删掉/整条禁用、无关不动、宏处理、不删除只改写或禁用）→ 自检（两边不留同一段、只列真改的且每条一次、字段名不翻译、不编造）；
  - 输出约束补 JSON 转义提醒（`\n` 与 `\"`）与空值规则。
- `mvuSync.ts` 的 `getMvu` / `getTavernHelper` / `cardEngineFlagActive` / `describeMvuBridge` 补 `typeof window === 'undefined'` 守卫（测试环境与无 window 场景不报错）。
- 测试：`prompts.test.ts` 增加 `currentSettingsText` 覆盖用例。全量 17 文件 269 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已按源码重生成。

---

## 29. 初始化读取范围、选择性写回与撤回、token 显示、流式思维链、复制与新旧对比（2026-12-31）

- **初始化只读当前角色绑定的世界书**：`chat/worldbook.ts` 的 `characterWorldbookNames` 只取 `getCharWorldbookNames('current')` 的主世界书 + 附加世界书，不再读全局/聊天世界书；提示词/知识/空状态文案同步改成「当前角色绑定的完整世界书」。
- **世界书选择性写回 + 新旧对比**：
  - 初始化卡片每条世界书改写前加勾选框，默认全选；`applyInitWorldbook(mode, id, selected?)` 只写选中项；按钮「点一下写回所选世界书」。
  - 通过 `readFullWorldbooks()` 读取当前角色世界书原文，卡片里用 `<details>原内容</details>` 展示旧内容，新内容仍用代码块展示。
  - 写回前备份改为带 id 的备份（TauriTavern 键 `worldbook-backup-<id>`，失败退 localStorage），`applyWorldbookEdits` 返回 `backupId`；新增 `restoreWorldbookBackup(backupId, entries)` 按条目恢复原文。
- **撤回/恢复（覆盖类操作都支持）**：
  - 纠正变量：`CorrectionProposal` 记录 `oldCommand`；新增 `restoreMvuCommandForFloor`（标准 MVU 恢复旧命令并重放；卡引擎恢复正文块；允许恢复为空命令），`undoCorrection` 撤回。
  - 初始化 MVU 规则：应用前记录旧规则到 `initUndo.rule`，`undoInitRule` 恢复。
  - 初始化自定义变量：应用前深拷贝旧模板（含层级）到 `initUndo.vars`，`undoInitVars` 恢复并刷新注入。
  - 初始化世界书：记录 `backupId` 与已写条目到 `initUndo.worldbook`，`undoInitWorldbook` 恢复；卡片已应用状态旁都加了「撤回」按钮。
- **顶部 token 显示**：模式切换栏旁显示当前会话估算 token（`TextEncoder` 字节 / 3.35，1k 以上显示 k），悬停提示说明完整请求还会加上系统提示词、当前设置、世界书、当前状态与历史摘要。
- **内联 `<think>` 流式拆分**：新增 `splitStreamingThinking`，流式过程中遇到未闭合的思考标签就把后面内容归入 reasoning，不再把标签原文显示到正文；结束后的拆分复用同一函数。
- **小功能**：消息操作新增「复制」（proposal 复制命令，其他复制正文；剪贴板失败退回 execCommand）；纠正覆盖确认弹窗同时显示「原命令」和「新命令」。
- 测试：`worldbook.test.ts` 增加「只读角色绑定世界书」「按备份撤回」用例，`mvuSync.test.ts` 增加「撤回纠正（标准/卡引擎/恢复为空）」用例。全量 17 文件 273 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已重生成，`CHAT_TODO.md` 已更新。
- 说明：初始化「逐块编辑」暂未做（用户暂不需要）；自定义变量合并不做自动合并（用户在对话里要求模型按当前角色模板合并后再覆盖即可）；会话改名/搜索/导出跳过。

---

## 30. 初始化逐块编辑、编辑体验、变量提示、柔和对比、防剧透（2026-12-31）

- **初始化结果逐块编辑**：`chat/store.ts` 新增 `editInitRule` / `editInitVars` / `editWorldbookEdit`；初始化卡片里「生成格式与规则」「自定义变量（结构/含义/规则）」「世界书改写每条（操作/新标题/新内容/说明）」都加了编辑按钮，改完保存即写回会话；已应用后不可编辑（可先撤回）。
- **编辑消息不再缩水**：编辑框加 `ref` 与 `autosizeEdit`（按 scrollHeight 撑开，最高 420px），编辑气泡 `width:100%; max-width:84%`，`resize:none`；修正 v-for 内 template ref 为数组的问题。
- **初始化提示词：变量归属说清**：当前使用 MVU 消息变量 `stat_data` 时，不要把 stat_data 结构/字段含义填进柏宝书「自定义变量」；只有存在另一套独立自定义变量结构且开启/用户要求时才填写，否则结构留空对象、含义与规则留空。
- **世界书改写规则更新**：纯变量规则条目优先「禁用」（不往内容里写「已转移」等说明，可用「新标题」标记如「已由柏宝书接管:原条目名」）；必要时才「改写」；必须删除才「删除」。`WorldbookEdit` 增加 `delete` 动作与 `newTitle`；`applyWorldbookEdits` 支持删除/改标题（同时改 `comment`/`name`），`restoreWorldbookBackup` 按 uid 匹配恢复并补回被删条目。
- **可视化对比**（`chat/diff.ts`）：行级 LCS 对比，红色为删掉的原内容、绿色为新增/改写内容，用柔和 OKLCH 低饱和色；世界书改写每条与纠正确认弹窗都显示 diff（禁用条目显示原内容不变，删除条目显示整条移除）。
- **防剧透**：
  - 提示词：初始化新增「四、防剧透」——字段含义/备注/说明只写中性结构与规则，不复述隐藏身份/真相/结局/反转/秘密；世界书改写不改写剧情秘密；不确定的保留原文。知识库也补了防剧透说明（三种模式共用）。
  - 界面：对话设置新增「初始化防剧透」开关（默认开，localStorage 持久化）；开启后初始化结果的「字段与剧情」与每条世界书改写内容默认折叠，点击才展开。
- 测试：新增 `chat/diff.test.ts`，`worldbook.test.ts` 增加删除/改标题/撤回补回用例。全量 18 文件 277 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已重生成。

---

## 31. 全量请求 token 显示 + 初始化自定义变量规则精简（2026-12-31）

- **顶栏 token 改为整个请求估算**：`chat/store.ts` 新增 `estimateRequestTokens(mode)`——构建当前模式的完整 system（系统提示词 + 基础知识 + 当前设置 + 角色卡/世界书/当前状态/历史摘要/纠正上下文/初始化完整世界书等）加上当前会话对话历史，按字节 / 3.35 估算，返回 `{ total, system, history }`。对话页去抖 500ms 计算（模式、会话、消息变化时刷新），显示「总 N tokens」，悬停显示系统上下文与对话历史的拆分说明。
- **初始化自定义变量规则精简**：按用户反馈，把 step 2 从一大段解释压缩为一句——只有世界书另有独立柏宝书自定义变量体系且开启/用户要求时才填写；使用 MVU 的 `stat_data` 时留空结构/含义/规则，也不要在说明里解释原因。避免模型在 `说明` 里再写一段「不把 stat_data 当自定义变量」的废话。
- `CHAT_PROMPTS.md` 已重生成；`CHAT_TODO.md` 已更新 token 说明。全量 18 文件 277 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 32. 对话设置权限开关 + 助手修改设置 + 自绘开关（2026-12-31）

- **新增权限开关（`apiSettings`）**：`chatSpoilerGuard`（默认开）、`chatAllowSettingsEdit`（默认关）；放在对话设置弹窗「权限」分组，两个开关并排，用自绘 `BbsSwitch` 组件。
  - 防剧透：开启时 `systemPromptFor` 追加 `SPOILER_GUARD_PROMPT`（从 init 提示词与知识库里抽出来，改为开关控制）；同时控制初始化结果字段/改写内容的默认折叠。
  - 允许助手修改设置：开启时 `systemPromptFor` 追加可修改设置清单（含当前值）与 `<SettingsPatch>` 输出格式说明。
- **助手修改设置**（`src/chat/settingsPatch.ts`）：
  - 白名单键：四个摘要模块、自定义变量开关、注入设置 8 项、主角字段 6 项、NPC 字段 9 项、自动摘要、时间标签、仅摘要模式、摘要档位、MVU 接管、立即摘要、宏展开、保留窗口、向量召回。
  - 模型在回复末尾输出 `<SettingsPatch>{"changes":[{"key","value","reason"}]}</SettingsPatch>`；`extractSettingsPatch` 解析并校验键与类型，流式时 `stripSettingsPatchForStreaming` 隐藏该块；正文仍正常显示。
  - `applySettingsProposal` 应用改动并记录旧值/实际改动；`undoSettingsProposal` 恢复旧值；卡片显示「旧 → 新」与原因，按钮「应用这些设置」→「再点一次确认应用」，应用后显示「撤回」。
- **对话设置界面精简**：去掉大段文字说明，改为短提示；渠道、权限、提示词三段式；开关改用 `BbsSwitch`（自绘滑块）；全局 `base.css` 给 `.bbs-root input[type=checkbox]` 加自绘复选框样式（插件内所有原生 checkbox 一起换掉）。
- **token 计算**：此前已改为整个请求估算（系统提示词+基础知识+当前设置+上下文+对话历史），权限开关变化也会触发重新估算。
- 测试：新增 `chat/settingsPatch.test.ts`（解析/校验/应用），`prompts.test.ts` 增加权限开关控制提示词用例。全量 19 文件 282 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已重生成。

---

## 33. MVU 副 API 输出通道说明 + 宏展开预览 + 对比颜色修复（2026-12-31）

- **MVU 副 API 提示词与卡规则对齐**：`promptModules.ts` 的 `buildMvuRulesSection` 增加「输出通道说明」——卡的 MVU 规则原本写给主模型正文（末尾另起一行输出 `<UpdateVariable>...</UpdateVariable>`、禁围栏、禁 `<status>`、只写本轮变动项），副 API 只把规则要求的命令本体写进 JSON 字段 `mvu_update`，不输出标签/围栏/`<status>`/正文；命令语法、字段路径、增量、时机与限制仍然全部沿用卡规则。
- **初始化宏展开预览**：`chat/worldbook.ts` 新增 `expandMacrosForPrompt`（用 `substituteParams` 展开每个宏并截断），`buildInitSystem` 的「世界书里出现的宏」改为「宏 + 展开预览（或无法展开）」。解决模型之前写「状态快照原为宏，宏的具体写法不确定」——原因是此前只给了宏名列表，没有给展开内容。
- **对比红绿不显示修复**：`v-html` 生成的 diff 行拿不到 scoped 样式，之前只有外层容器样式生效导致全是灰色。对话页 CSS 改成 `.bbs-chat-diff :deep(.bbs-diff-line/.bbs-diff-del/.bbs-diff-add)`，并略微增强柔和红绿（红底 `oklch(0.7 0.15 25 / .18)`、绿底 `oklch(0.7 0.13 150 / .18)`，左侧色条）。
- 测试：全量 19 文件 282 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已重生成。

---

## 34. 初始化去重优先级修正（2026-12-31）

- 按用户确认的优先级调整初始化提示词与知识库:
  - 世界书里「剧情部分」与「MVU 更新部分」重复时,世界书保留剧情,更新部分删除/禁用/改写;更新内容照常放进柏宝书「变量规则」。
  - 柏宝书变量规则即使与世界书剧情重叠也**不删**——可能是作者特意强调,副 API 任务不大,多一句无妨。
  - 自检从「两边不能留下同一段规则」改为「世界书不能保留已搬到柏宝书的更新规则;柏宝书变量规则允许与剧情重叠」。
- `CHAT_PROMPTS.md` 已重生成;全量 19 文件 282 用例通过;`vite build` 成功并同步 `dist`。

---

## 35. 收尾复查（2026-12-31）

- 修正「允许助手修改设置」与纠正/初始化「只输出 JSON」的提示词冲突:设置修改块放在本次 JSON 之后,不破坏原 JSON;解析端先剥离 `<SettingsPatch>` 再解析。
- 【当前设置】补「对话权限: 防剧透 / 允许助手修改设置」。
- 初始化「重复内容」明确:世界书剧情与变量规则之间的重叠不算重复内容,不列进去。
- `CHAT_PROMPTS.md` 重生成;全量 19 文件 282 用例通过;`vite build` 成功并同步 `dist`。

---

## 36. 宏保留、程序标记、分批写回、原生弹窗清理（2026-12-31）

- **随机宏被展开写回问题**：`chat/worldbook.ts` 新增 `isDynamicMacro`（roll/random/骰子/改变量宏），`expandMacrosForPrompt` 跳过动态宏；初始化上下文对动态宏标注「展开值每次不同,写回时必须原样保留」。初始化提示词要求所有宏原样保留在新内容里（含 `{{roll:...}}`、`{{user}}` 等），自检也加了这一条。排查确认其他链路只把宏展开用于提示词（摘要渲染/MVU 规则展宏），不会写回世界书。
- **程序自动加【柏宝书】标记**：`applyWorldbookEdits` 对所有被改写/禁用的条目自动把标题改成 `【柏宝书】原条目名`（已有「柏宝书」字样的不重复加）；不再依赖提示词里的「新标题」指令，初始化提示词与 schema 里的 `新标题` 已移除（解析/UI 仍兼容旧数据）。撤回按 uid 恢复原标题。
- **分批写回世界书**：`ChatItem.worldbookApplied` 逐条记录已写回状态；`applyInitWorldbook` 只写未写回的选中条目，可先写一条、之后再选其他条继续写；`initUndo.worldbookBatches` 记录多次备份，撤回可恢复全部已写回条目。
- **世界书启用状态展示**：`wbOriginals` 同时保存启用状态，初始化卡片每条显示「当前启用/当前禁用」标签；禁用条目不显示可展开 diff，只显示「整条禁用,内容保留 · 原因」。
- **处理说明标签**：初始化卡片给 `说明` 加上「处理说明」标题，提示词要求说明不复述「重复内容」里的点，避免两块看起来重复。
- **原生弹窗清理**：摘要页删除摘要/总结/导入历史的 3 处 `confirm()` 全部换成插件 `ConfirmDialog`；纠正覆盖确认弹窗此前已是自绘简约弹窗。
- 测试：更新世界书测试期望（标题自动加前缀）。全量 19 文件 282 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；`CHAT_PROMPTS.md` 已重生成。

---

## 37. 动态宏识别补全 + 世界书写回确认弹窗（2026-12-31）

- **动态宏识别补全**（`chat/worldbook.ts` 的 `isDynamicMacro`）：在 roll/random/rand/dN/setvar 家族基础上补上 `pick`、`dice`、`time/date/weekday/isotime/isodate/datetime/idle_duration`，以及 `set/add/inc/dec/delete/push/pop/shift/unshift` + `global/chat/local/message` var 的宏；只读宏（user/char/persona/description/getvar/getglobalvar）仍可展开预览（仅参考，写回必须保留原宏）。新增单测覆盖 15 个动态宏与 6 个只读宏。
- **世界书写回确认弹窗**：点击「点一下写回所选世界书」不再两段式按钮，改为打开插件自绘 `ModalMask` 小弹窗，列出将要写回的世界书 › 条目与操作（改写/禁用/删除），点「确认写回」才执行；原条目备份与撤回逻辑不变。
- 测试：全量 19 文件 284 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 38. 自绘 toast 替换酒馆 toastr（2026-12-31）

- 用户澄清之前说的「原生弹窗」是 TOAST（提示气泡），不是确认弹窗。
- `src/st/toast.ts` 重写：不再调用 `window.toastr`，改为在 `#bbs-app-host` 的 shadow root 里 `.bbs-root` 内创建 `.bbs-toast-host`，自绘 toast（info/success/warning/error 四色圆点 + 文字，最多 3 条，自动消失，错误停留 3.6s 其他 2.6s）；找不到 UI 宿主时退回 console.log。
- `src/styles/base.css` 新增 `.bbs-toast-*` 样式（底部居中、胶囊形、沿用 `--bbs-*` 主题变量、入场淡入上移）。
- 世界书写回的自绘确认弹窗保留（那是确认对话框，不是 toast）。
- 全量 19 文件 284 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 39. 提示词通读打磨（2026-12-31）

- 自由对话:上下文清单补「当前设置」;末条改为「不要修改剧情、摘要或记忆数据,建议到对应页面或模式处理」,不再一律指向纠正变量模式(设置修改由权限开关单独说明)。
- 纠正变量:补「卡的变量规则里关于正文末尾 `<UpdateVariable>`、禁围栏、禁 `<status>` 的要求约束命令内容本身,这里只把命令本体写进 JSON 的变量命令字段」;JSON-only 例外允许权限说明里的设置修改块。
- 初始化:
  - 变量规则保留原规则文本,不改写成柏宝书格式(输出通道由柏宝书另加说明);
  - 明确「新内容必须是改写后的完整条目正文,不是片段」;尽量保留原文措辞,只删要删的部分,不润色/扩写/改写剧情;
  - 世界书名称与条目名必须与输入完全一致;
  - 「说明」保持简短,只写整体处理结果与不确定项,不复述重复内容;
  - 自检补「新内容是完整正文、原文措辞与宏保留」。
- 防剧透提示词去掉「改标题」字样(标题前缀已由程序处理)。
- 基础知识同步:允许助手修改设置的权限说明、【柏宝书】前缀由程序自动加、副 API 只生成命令本体不输出标签/围栏/status。
- `CHAT_PROMPTS.md` 重生成;全量 19 文件 284 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`。

---

## 40. 初始化 MVU 变量规则与副 API 提示词对齐（2026-12-31）

- 初始化提示词 step 2.1 重写为「给副 API 用的 MVU 变量规则」整理规范:
  - 保留命令语法、字段路径、更新时机、增量规则、限制与必要示例(即使与剧情重叠也保留);
  - 改写/去掉写给主模型正文的输出格式要求(末尾另起一行输出 `<UpdateVariable>`、禁围栏、禁 `<status>`、只写本轮变动项);
  - 删除与副 API JSON 输出冲突的要求(只输出变量块、不要输出其它内容、必须输出 JSON)以及让主模型在正文复述/表演变量的要求;
  - 建议按「命令语法 / 字段与路径 / 更新时机与增量 / 限制」四段整理,不写元话语。
- `promptModules.ts` 的 `buildMvuRulesSection` 输出通道说明升级为三条,并加优先级声明:若规则正文仍出现与输出通道冲突的旧说法(要求输出标签、只输出变量块、不要输出 JSON),以输出通道说明为准;命令语法/字段/增量/时机/限制仍然有效。
- 纠正模式提示词同步加同样的优先级声明。
- `CHAT_PROMPTS.md` 重生成;全量 19 文件 284 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`。

---

## 41. 修复 TauriTavern 首次读取报 not found（2026-12-31）

- 现象：手机端 TT 酒馆刚进入时提示「failed to get chat store Json」「not found」。
- 原因：TauriTavern 的 `store.getJson` 在键不存在时会报错而不是返回 null；新聊天还没有对话记录时，`loadChatState` 一进对话页就调用 `getJson('baibai-book-chat','threads')`，触发宿主报错提示（插件侧虽然 catch 了，但宿主已经把错误提示弹出来）。
- 修复：`st/tauritavern.ts` 的 `ttStoreGet` 先 `listKeys` 检查键是否存在，不存在直接返回 null，不再调用 `getJson`；`listKeys` 失败或命名空间不存在也当作无数据。`setJson`/`deleteJson` 不受影响。
- 测试：新增「键不存在时不调用 getJson」用例；全量 19 文件 286 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。未 commit/push。

---

## 42. 修复手机端注入提示词条目标题被挤成竖排（2026-12-31）

- 问题：设置 → 自定义提示词 → 主对话注入提示词，条目行里「注入后置说明」等标题在手机端被后面的灰色预览文本挤压，变成一字一行的竖排。
- 修复（`src/pages/settings/index.vue` 样式）：`.bbs-inject-block .bbs-prompt-name` 设为 `flex:0 0 auto; white-space:nowrap`，标题不参与收缩；`.bbs-inject-sample` 改为 `flex:1 1 0; min-width:0`，由预览文本让位并省略；注入行间距收紧为 8px；状态药丸加 `white-space:nowrap`。
- 已构建并同步 `dist`；未 commit/push。

---

## 43. 手机端对话顶栏:会话下拉加宽（2026-12-31）

- 问题:对话页顶栏一行塞了模式页签、token、会话下拉、三个工具按钮,手机端会话下拉被压到最小宽度。
- 修复(`src/pages/chat/index.vue`):
  - 窄屏(≤640px)把 token 从顶栏移到输入框上方的小字(新 `.bbs-chat-foot-meta/.bbs-chat-foot-tokens`),顶栏宽度留给会话下拉;桌面端仍在顶栏显示。
  - 模式页签窄屏收紧(padding 3px 6px、字号 11.5px、间距 2px),工具按钮 24px。
  - 会话下拉改为 `flex:1 1 0; min-width:72px; max-width:none`,吃掉剩余宽度,不再被压窄。
  - 输入区包一层 `.bbs-chat-foot-row`,保持输入框+发送按钮一行;顶栏仍是一行不换行。
- 全量 19 文件 286 用例通过;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 44. 纠正变量 token 显示 0 的原因与修复（2026-12-31）

- 原因:不是设计值。`estimateRequestTokens` 构建上下文失败时静默返回 `{system:0, history:0}`,界面显示「总 0 tokens」。纠正变量模式下最新 AI 楼还没有摘要(或当前聊天没有 AI 回复)、初始化模式没有绑定世界书时,`buildSystemFor` 会抛错,就会得到 0。
- 修复:`estimateRequestTokens` 返回 `error?`;估算失败时界面显示 `— tokens`,悬停提示「暂时无法估算:<原因>」(如「最新楼还没有摘要,请先摘要后再纠正变量」),不再显示误导性的 0。
- 全量 19 文件 286 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 45. 页面切换布局抖动 + 对话消息全宽文档式（2026-12-31）

- **切 tab 时聊天页被拽窄**:`App.vue` 的 `<main :class="{ 'is-chat': current.id === 'chat' }">` 在切走瞬间就按新页改了布局类,但页面过渡是 out-in,旧聊天页还在离场,期间丢失 `.is-chat`(padding/overflow/flex)被重新排版。改为 `bodyIsChat` 跟随「正在显示的页」:切换时先保持旧布局,`Transition @after-leave` 后再切到新布局;两个方向(聊天→设置、设置→聊天)都不再闪动。
- **对话气泡全宽(文档式)**:`.bbs-chat-list` 去掉左右内边距;`.bbs-chat-bubble` 改为 `width:100%; max-width:none; border-radius:0; border-left/right:0`,左右撑满;仍保留用户/助手底色区分;编辑态同步全宽;移动端去掉 88% 限制、左右 padding 归零。
- 全量 19 文件 286 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 46. ST-API 接管百宝书 API 设置（2026-12-31）

- **ST-API 桥接**（新增 `src/api/stApi.ts`）：只读读取 `extensionSettings.apiVault.profiles`；读写 `apiVault.extensionRoutes`；向 `window.__STAPI_CONSUMERS__` 注册三个消费方：`baibai-book-summary`（柏宝书 · 摘要）、`baibai-book-resummary`（柏宝书 · 总结）、`baibai-book-chat`（柏宝书 · 对话），并派发 `stapi:consumers-changed` / `stapi:route-updated-from-ext`。
- **设置接管**（`src/api/settings.ts`）：
  - 新增 `taskModels`（各任务在 ST-API 路由覆盖的模型）、`stApiChannelParams`（ST-API 渠道在百宝书侧的调用参数:温度/最大 token/超时/流式/排除参数/思考强度）。
  - `stApiState` 响应式状态；`refreshStApiState` 读取 ST-API 渠道并映射成 `ApiChannel`（合并参数覆盖）；`getEffectiveChannels()` / `getChannelForTask()`：ST-API 可用时渠道来自 ST-API（指派为空=自动首条，`__main__`=跟随主 API），不可用时退回本地渠道（含共享 `baibai_api_channels` 兜底）。
  - 启动时读 ST-API 路由写入指派与模型，并清理失效指派；监听 `stapi:*` 事件 + focus/visibility + 2.5s 轮询同步；指派/参数变化时写回 ST-API 路由并广播。ST-API 接管时不再写入共享本地渠道存储，也不按本地渠道清理指派。
- **界面**：
  - 设置 → 副 API：渠道列表只读来自 ST-API，隐藏「添加渠道」并提示到 ST-API 管理；点条目打开「ST-API 渠道参数」弹窗（只读显示渠道信息，可改百宝书调用参数）；指派下拉在接管时为「自动（ST-API 首条）/ 跟随主 API / 各 ST-API 渠道」。
  - 对话页设置弹窗：渠道下拉同样适配 ST-API，提示文案随接管状态变化。
- 测试：新增 `src/api/stApi.test.ts`（渠道读取过滤、路由读写广播、接管映射/参数与模型覆盖/自动首条/跟随主 API、不可用回退本地）；全量 20 文件 291 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.0。

---

## 47. 修复初始化/纠正多轮对话丢失上一轮结构化结果（2026-12-31）

- 现象:初始化模式多轮追问时,模型说「看不到完整 JSON,只处理了状态栏规范条目」。
- 原因:初始化/纠正的完整结果只存在 `ChatItem.init` / `ChatItem.proposal` 里,气泡 `content` 只显示 `init.note`(简短说明)或命令本身;组装对话历史时直接用了 `content`,所以后续轮次模型看不到上一轮输出的完整 JSON。
- 修复:`chat/store.ts` 新增 `historyContentFor(item)`:初始化消息还原成中文键 JSON(变量规则 / 自定义变量{结构,含义,规则} / 字段[{路径,含义,剧情相关,备注}] / 重复内容 / 世界书改写[{世界书,条目,操作,新内容,说明}] / 说明);纠正消息还原成 {说明, 变量命令};普通消息用 content。组装请求历史与估算 token 历史都用它。
- 测试:`store.test.ts` 增加 2 例(初始化完整 JSON 进历史、纠正说明+命令与普通消息);全量 20 文件 293 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 48. 修复世界书撤回只还原内容、标题不回退（2026-12-31）

- 原因:写回时条目名被加上 `【柏宝书】` 前缀;撤回时按条目匹配,没有 uid 的条目只能按标题匹配,`【柏宝书】原名` 与备份里的 `原名` 对不上 → 匹配失败,标题(以及整条)回不到原值。另外条目格式有 `name`(TavernHelper)与 `comment`(ST 原始)两种,需要都还原。
- 修复(`chat/worldbook.ts`):
  - 匹配逻辑:优先 uid;没有 uid 时标题比较先剥掉 `【柏宝书】` 前缀再比,兼容带前缀/不带前缀;
  - 新增 `restoreEntryFromBackup`:整条用备份还原,并显式把 `name` / `comment` 标题字段还原成原值(备份无标题时至少去掉前缀);兼容两种字段格式。
- 测试:`worldbook.test.ts` 增加 2 例(无 uid 条目撤回还原标题与内容、ST 原始 comment 标题格式撤回);全量 20 文件 295 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 49. 对话会话级世界书条目勾选 + token 估算（2026-12-31）

- **会话级勾选**：`ChatSession.worldbookFilter?: string[]`(键 `世界书::条目名`;`undefined` = 全部),随对话记录按聊天存 TauriTavern;三种模式(自由/纠正/初始化)共用同一套机制,每条会话各自独立。新增 `setSessionWorldbookFilter(mode, keys|null)`(无会话时自动建会话)。
- **各模式生效方式**:
  - 初始化:`buildInitSystem(filter)` 只把勾选条目交给 AI(未勾选任何条目时报错提示);
  - 自由对话:`buildFreeChatSystem(filter)` 只带勾选条目中已激活的世界书内容(降级路径拿不到条目对象时宁可空,不漏未勾选条目);
  - 纠正变量:`buildCorrectionSystem(filter)` 自动读取的 `[mvu_update]` 规则按勾选条目过滤(手动填写的规则不受影响)。
- **界面(`src/pages/chat/index.vue`)**:
  - 输入框上方新增「世界书:全部 / 已选 N 条」按钮(桌面/手机都显示),点击打开「世界书条目」弹窗:按世界书分组、搜索、全选/清空、每条勾选(显示禁用标签与估算 token),顶部实时显示「已选 X / Y 条 · 约 A tokens(全部约 B tokens)」;保存写回当前会话。
  - 初始化卡片「世界书改写」块新增一行「世界书生效占用:约 A tokens → 约 B tokens」(按当前角色世界书原文与改写/禁用/删除计算,禁用/删除算 0,改写按新内容)。
  - 顶栏/底栏总 token 随勾选变化重新估算(估算与发送均使用会话过滤)。
- 测试:`store.test.ts` 新增会话勾选持久化/新会话独立/恢复全部用例;全量 20 文件 296 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 50. 对话气泡恢复左右对齐 + 标签不竖排（2026-12-31）

- 气泡:用户消息靠右、AI 靠左,恢复 `width:auto; max-width:84%`(移动端 88%),保留圆角与用户/助手双色;编辑态仍全宽无限制。
- 标签:`.bbs-chat-tag` 改为 `flex:0 0 auto; white-space:nowrap; font-size:10.5px; padding:0 5px`,世界书条目选择弹窗与初始化结果卡片里的「禁用/改写/删除/剧情相关」等不再被长条目名挤成竖条。
- 已构建并同步 `dist`;未 commit/push。热更新/ AI 选条目 / JSON 历史三条待与用户确认后再做。

---

## 51. AI 自动调整世界书范围 + 初始化历史摘要/按块带入下一轮（2026-12-31）

- **AI 自动调整世界书范围(零额外请求)**:
  - 新设置 `chatAutoPickWorldbook`(默认开,对话设置 → 权限 → 「允许助手调整世界书范围」);开启时三种模式系统提示词追加说明,允许 AI 在回复末尾输出 `<WorldbookPick>{"keep":["世界书::条目名"],"reason":"…"}</WorldbookPick>`(或 `"keep":"all"` 恢复全部)。
  - 新增 `src/chat/worldbookPick.ts`:`extractWorldbookPick` 解析并从正文剥离;`stripWorldbookPickForStreaming` 流式隐藏未闭合块。
  - `chat/store.ts` 生成结束后解析并校验条目键(必须在当前角色绑定世界书中),自动写入当前会话 `worldbookFilter`,toast 提示条数;世界书选择弹窗/标签同步反映。
- **初始化历史改为默认摘要 + 按块带入**:
  - `historyContentFor` 对初始化消息默认只发「上一轮初始化结果摘要」(变量规则/自定义变量/字段路径/重复内容/世界书改写已写回与未写回清单/说明),不再每轮重发整份 JSON;纠正消息仍发说明+命令(很小)。
  - 初始化卡片各块新增「带入下一轮 / 已带入」小按钮:生成格式与规则、自定义变量、每条字段(`field:i`)、每条世界书改写(`wb:i`);选择存 `ChatItem.carryKeys`(随对话保存),被选中的块以完整内容附在摘要后的「用户选择带入下一轮的内容」里;输入框上方显示「已带入 N 项」。
  - 新增 `setItemCarry(mode,id,keys)`;token 估算随带入项变化。
- 测试:新增 `worldbookPick.test.ts`(4 例),更新 `store.test.ts` 历史用例(默认摘要、已写回标注、只带入选中块);全量 21 文件 301 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 52. 去掉对话消息区左右空白（2026-12-31）

- `.bbs-chat-list` 左右 padding 归零（桌面 `14px 0 10px`、移动端 `10px 0 8px`），用户/AI 气泡贴着左右边缘，不再有两侧空白；保留左右对齐、圆角与双色。
- 版本 1.5.3；全量 21 文件 301 用例通过；`vite build` 成功并同步 `dist`。

---

## 53. 删除会话时可撤回本对话全部修改 + 删除条目防误删（2026-12-31）

- **删除会话弹窗**(`chat/index.vue` 自绘弹窗替代原 ConfirmDialog):新增勾选项「同时撤回本对话中的所有修改」(默认不勾),说明列出范围:世界书写回、MVU 规则、自定义变量、纠正的变量命令、已应用的设置修改;确认后先执行撤回再删除会话。
- **`chat/store.ts` 新增 `undoSessionChanges(mode, sessionId)`**:遍历会话内消息,依次撤回 initUndo.rule / initUndo.vars / initUndo.worldbook(batches) / proposal.applied / settingsProposal.applied,汇总 toast(已撤回 N 处修改 / 失败原因)。
- **世界书「删除」防误删**:初始化结果里 action=delete 的条目默认不勾选,必须用户手动勾选才会真的删除;写回确认弹窗新增红色警告「其中 N 条是删除:会从世界书移除整条(不是禁用),撤回时才会补回」。
- 全量 21 文件 301 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;未 commit/push。

---

## 54. 对话补充提示词槽位（2026-12-31）

- `apiSettings.chatExtraPrompt`(默认空串):三种模式共用的固定补充提示词,留空不生效。
- `systemPromptFor` 在基础提示词/知识库/权限附加块之后追加「【用户补充要求】\n<内容>」,三种模式都生效。
- 对话设置 → 新增「补充提示词（三种模式共用，留空不生效）」文本框,放在模式提示词上方。
- 测试:prompts.test.ts 新增补充提示词用例;全量 21 文件 302 用例通过;版本 1.5.5。

---

## 55. AI 调整世界书范围改为弹窗勾选确认（2026-12-31）

- `WorldbookPick` 不再自动应用:生成结束后若 AI 给出 `<WorldbookPick>`,存成 `ChatItem.worldbookPick` 待确认项(校验条目存在,不存在忽略)。
- 对话页:生成结束自动弹出「AI 建议调整世界书范围」弹窗,列出建议保留的条目(可逐条勾选,默认全选),点「应用勾选」才写入当前会话;取消则标记已忽略;若 AI 建议 `all`,弹窗提示恢复全部并确认。
- 消息气泡内新增卡片「AI 建议调整世界书范围」:显示理由、建议条数/前几条名称,未处理时点「勾选并应用」可重新打开弹窗;已应用/已忽略有状态显示。
- store 新增 `applyWorldbookPick` / `dismissWorldbookPick`;设置开关仍为「允许助手调整世界书范围」。
- 全量 21 文件 302 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.6。

---

## 56. 单条消息跳转本条顶部/底部（2026-12-31）

- 每条消息操作栏新增两个小按钮:上箭头「回到本条顶部」、下箭头「回到本条底部」;`scrollToMessage(itemId, edge)` 按消息相对消息列表的位置平滑滚动,顶部留 6px、底部对齐到容器底;消息行加 `data-msg-id` 定位。
- 全局悬浮的「回顶/回底」保持不变。
- 版本 1.5.7;全量 21 文件 302 用例通过;`vite build` 成功并同步 `dist`。

---

## 57. 修复世界书写回改标题导致会话勾选丢条目（2026-12-31）

- 原因:会话世界书勾选(`session.worldbookFilter`)用 `世界书::条目名` 做键;写回时条目被改名成 `【柏宝书】原名`,勾选键对不上,条目就被过滤掉(表现为 7 条变 4 条)。
- 修复:
  - `worldbookEntryKey(world, name, uid)` 改为优先用稳定键 `世界书::#uid`(标题改了不变),无 uid 才退回名字;`readFullWorldbooks` 读取并带上 uid。
  - 新增 `worldbookEntryAllowed(filter, world, name, uid)`:兼容旧数据按名字存的键,并同时匹配带/不带 `【柏宝书】` 前缀的名字;初始化/自由/纠正规则过滤与勾选弹窗全部改用它。
  - AI 的 `<WorldbookPick>` 建议在转成会话勾选时把 `世界书::条目名` 解析成稳定 uid 键并记录展示名(labels);弹窗与卡片显示正常名称。
  - MVU 规则读取 `collectMvuUpdateEntries`/`collectMvuRulesText` 也带 uid 并支持过滤回调传 uid。
- 测试:worldbook.test.ts 新增 3 例(uid 键改名稳定、旧键兼容带前缀、去前缀);全量 21 文件 305 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.8。

---

## 58. 初始化历史摘要升级:内容级 + 轮次标记（2026-12-31）

- 轮次标记:`historyContentFor(item, { round, totalRounds })`;generate 组装历史时按用户消息计数得到总轮次,每条初始化摘要头部标「第 N 轮初始化结果摘要 · 上一轮/上上轮/更早(第N轮)」,并注明「这是你最近一次初始化输出」或「这是更早一轮…不是上一轮」;token 估算同步按轮次。
- 内容级摘要(默认,不再只有计数):
  - 上一轮:变量规则全文(最多 3000 字,标注是否已写入 MVU 规则)、自定义变量结构/含义/规则、字段表逐条(路径/含义/剧情相关/备注)、世界书改写逐条(动作、已写回/未写回;未写回附新内容最多 500 字)、重复内容、说明;
  - 更早轮次:精简版(规则 400 字、字段路径、世界书改写只列条目与状态);
  - 已写回条目提示「当前世界书里已是最新内容」,不重复贴新内容;
  - 用户点「带入下一轮」的块仍附完整内容(摘要里对应块不再重复展开)。
- 知识库补充说明:历史里的初始化结果带轮次标记,默认是摘要,带入块附完整内容,已写回以世界书当前内容为准。
- 测试:更新 store.test.ts 历史用例(内容级摘要/轮次标记/更早轮次精简/已写回不重复);全量 21 文件 307 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.9。

---

## 59. 初始化历史摘要去重:已写入设置的不再重复贴内容（2026-12-31）

- 规则:只有「AI 从别处读不到」的内容才写进历史摘要。
  - 已写回世界书:摘要只列 世界书 › 条目(动作, 已写回),提示当前世界书已是最新内容;
  - 已写入设置(initApplied.rule / initApplied.vars):摘要只写「已写入 MVU 变量规则 / 已覆盖当前变量模板,内容见【当前设置】」,不再贴全文;
  - 未写回世界书改写、字段表、重复内容、说明:照旧给内容(上一轮完整,更早轮精简);
  - 用户点「带入下一轮」的块附完整内容。
- 初始化模式的【当前设置】里「当前 MVU 变量规则」放宽到 4000 字、变量模板含义/规则放宽到 3000 字,保证写进设置后模型在系统提示里读得到全文。
- 测试:store.test.ts 新增「已写入设置不重复贴内容」用例;全量 21 文件 308 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.10。

---

## 60. 初始化提示词:明确内容该放柏宝书还是留世界书（2026-12-31）

- 新增判断标准一节:
  - 放柏宝书(变量更新):变量本身怎么变(更新、修改、删除、增加、赋值、数值变化、字段路径、命令语法、输出格式、更新时机与限制、示例);
  - 留世界书(剧情应用):字段解释与定义、处于某字段/数值时剧情如何表现、字段含义及后果/影响/触发事件、人物地点势力世界观等;
  - 口诀「怎么改变量,放柏宝书;变量变了之后剧情怎么演,留世界书」;混合条目拆分原则;强调字段解释与剧情应用即使提到字段名也必须留在世界书,不因柏宝书「字段」表列了它就删。
- 二、写给柏宝书:变量规则只收「变量本身怎么变」,不要把剧情应用搬进变量规则;字段表注明只是参考、不代表从世界书删除。
- 三、写给世界书:混合条目改写保留剧情设定与剧情应用;字段解释/剧情表现/后果不要删改;其余去重规则不变。
- 四、自检:新增「字段解释与剧情表现未被误删」「变量规则没混入剧情应用描述」两条。
- 测试:prompts.test.ts 新增初始化归属用例;全量 21 文件 309 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;CHAT_PROMPTS.md 重生成;版本 1.5.11。

---

## 61. 初始化提示词修正:取值范围/初始值/默认值归柏宝书 + MVU 命令常识（2026-12-31）

- 初始化提示词:把「取值范围、初始值或默认值、约束条件、字段类型」从「留世界书(剧情应用)」移到「放柏宝书(变量更新)」;世界书只保留字段在剧情中的解释与定义、剧情表现与后果;补充口诀「变量本身怎么设、怎么变,放柏宝书;变量变了之后剧情怎么演,留世界书」;自检新增「取值范围/初始值/默认值已整理进柏宝书」。
- 基础知识(MVU 变量):补充常见命令形态(lodash 风格 `_.set` / `_.add` / `_.assign` / `_.remove`,路径相对 stat_data 根,实际以世界书规则与 MVU 版本为准)以及取值范围/初始值/默认值归柏宝书、字段剧情含义归世界书。
- 测试:prompts.test.ts 更新初始化归属断言并新增 MVU 基础知识用例;全量 21 文件 310 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;CHAT_PROMPTS.md 重生成;版本 1.5.12。

---

## 62. 基础知识澄清:卡引擎仅对已适配角色卡（2026-12-31）

- 代码本就强绑定:`cardEngineActive() = currentCardEngineAdapter() && cardEngineFlagActive()`,登记表目前只有「某一日」(角色名或头像含「某一日」),其他卡即使置位 `__RW_MVU_ENGINE_ACTIVE__` 也走标准 MVU。
- 基础知识(MVU 变量)措辞改为:角色卡自带引擎仅对已适配的特定角色卡启用(目前只有「某一日」且检测到卡脚本标志),不是通用模式;其他卡一律走标准 MVU。
- 版本 1.5.13;全量 21 文件 310 用例通过;`vite build` 成功并同步 `dist`。

---

## 63. MVU 基础知识按引擎二选一注入（2026-12-31）

- `chat/knowledge.ts` 拆成 `KNOWLEDGE_HEAD + MVU_KNOWLEDGE_STANDARD/CARD + KNOWLEDGE_TAIL`,新增 `buildMemoryKnowledge(engine)`:标准 MVU 与角色卡自带引擎只注入各自第 10 节,互不混入;`MEMORY_KNOWLEDGE` 保留为标准版。
- `systemPromptFor` 按 `isCardEngineAvailable()`(已适配角色卡 + 引擎标志)选择注入 `card` 或 `standard` 版。
- 卡引擎版只讲正文 `<UpdateVariable>` 块由卡脚本结算、命令本体进 mvu_update 等;不含标准 MVU 的 stat_data 写入/不改正文说明。标准版不含卡引擎内容。
- 测试:prompts.test.ts 新增两版互不混入用例;全量 21 文件 311 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;CHAT_PROMPTS.md 重生成;版本 1.5.14。

---

## 64. 写回不再改世界书标题 + 删除/重roll消息自动撤回该消息修改（2026-12-31）

- **不再自动加【柏宝书】标题前缀**:`applyWorldbookEdits` 改写/禁用条目时保持原标题不变(只有历史数据显式带 newTitle 时才按它改名);撤回/匹配逻辑仍保留对旧前缀的兼容(按 uid 优先,其次剥前缀按名字匹配)。UI 文案与基础知识同步去掉「自动加前缀」说明。
- **单条消息删除/重roll自动撤回**:
  - 抽出 `undoItemChanges(item)`(MVU 规则 / 自定义变量模板 / 世界书分批写回 / 纠正命令 / 设置修改);
  - `deleteMessage` 删除消息前自动撤回该消息已应用的修改并提示;
  - `regenerate` 重新生成前自动撤回被删掉的回复里已应用的修改;
  - `editAndRegenerate` 丢弃后续回复时同样自动撤回;`undoSessionChanges` 改为复用 `undoItemChanges`。
- 测试:worldbook.test.ts 更新标题断言(写回不改名);全量 21 文件 311 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.15。

---

## 65. 世界书修改记录（可单条撤回）（2026-12-31）

- `ApiSettings.worldbookLog: WorldbookLogEntry[]`(id/at/world/entry/action/backupId/undone/undoneAt;最多 200 条,最新在前);新增 `addWorldbookLog` / `markWorldbookLogUndoneByBackup` / `clearWorldbookLog`。
- 写回世界书成功时(`applyInitWorldbook`)自动按条目记录:世界书、原始条目名、操作(改写/禁用/删除)、时间、备份 id;撤回(单条卡片/会话/消息自动撤回)时对应记录标为「已撤回」。
- `worldbook.ts` 新增 `undoWorldbookLogEntry(id)`:按记录的 backupId + 世界书/条目恢复并标记已撤回。
- 设置页新增折叠区「世界书修改记录」:列出时间、世界书 › 条目、操作、可撤回/已撤回;每条未撤回的有「撤回」按钮;可清空记录(不撤回世界书)。不加额外小标签,避免界面冗杂。
- 测试:worldbook.test.ts 新增单条撤回记录用例;全量 21 文件 312 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.16。

---

## 66. 彻底清理标题前缀逻辑 + 一键还原旧标题前缀（2026-12-31）

- 删除残留的 newTitle/新标题 逻辑:WorldbookEdit 去掉 newTitle 字段;parseInitOutput 不再解析「新标题」;applyWorldbookEdits 不再做任何标题改名;对话页编辑世界书改写去掉 newTitle 草稿。写回只改正文/禁用/删除,标题永远保持原样。
- 新增 `stripLegacyWorldbookTitlePrefixes()`(chat/worldbook.ts):扫描当前角色绑定世界书,把以【柏宝书】开头的条目标题还原成原名(只改标题,不改正文与启用状态),兼容 comment/name 两种字段。
- 设置页「世界书修改记录」区新增按钮「还原旧标题前缀」(带确认弹窗),用于清理旧版本写回留下的前缀。
- 撤回/过滤仍保留对旧前缀的兼容匹配(按 uid 优先、无 uid 剥前缀),方便旧数据撤回。
- 测试:worldbook.test.ts 更新断言并新增还原旧前缀用例;全量 21 文件 313 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.17。

---

## 67. 排查删除/重导入世界书后仍回到改过内容 + 写回后强制立即落盘（2026-12-31）

- 排查:
  - 检查了 lorebook 插件(cone97218-alt/lorebook):它只把世界书快照存为「条目启用状态」(uid->disable),不存正文;正文读写走 ST 后端 /api/worldinfo/get|edit,读优先命中 ST 的 worldInfoCache;它监听 WORLDINFO_UPDATED 重新拉取,但面板处于编辑页/有未保存修改时会忽略外部更新。
  - 检查 ST 源码 world-info.js:saveWorldInfo(name,data,immediately=false) 先更新 worldInfoCache 再走防抖 _save;酒馆助手 updateWorldbookWith/replaceWorldbook 调用时没传 immediately=true,所以我们写回返回时磁盘其实还没保存,存在防抖窗口。
  - 结论:若写回后很快删除世界书/重新导入卡,挂起的防抖保存会把改过的世界书又写回磁盘(看起来像删除/重导入失败、内容仍是改过的)。
- 修复(chat/worldbook.ts):writeWorldbook 在 TavernHelper 写完后调用 flushWorldbookSave(world):动态 import ST 的 /scripts/world-info.js,取 worldInfoCache.get(world),调用 saveWorldInfo(world, data, true) 立即保存并取消挂起防抖(同时发出 WORLDINFO_UPDATED,让 lorebook 插件刷新)。apply/restore/清理前缀所有写入路径都走这里。
- 另:若角色卡本身内嵌世界书(character_book),重新导入卡会把卡里内嵌的那份世界书恢复出来;若该卡是在写回之后导出/保存的,就会看到改过的内容——这不是柏宝书写入,需用原始卡文件验证。
- 全量 21 文件 313 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.18。

---

## 68. 历史轮次改为绝对编号 + 执行反馈（2026-12-31）

- 轮次表述:初始化摘要头改为「【第 N 轮初始化结果摘要】」,去掉「上一轮/上上轮/更早」;用户消息在历史里加「【第 N 轮用户】」前缀,便于模型直接按第几轮对应;知识库同步说明。内容详略仍按是否最新一轮区分(最新轮完整、更早轮精简)。
- 执行反馈:新增 `executionFeedbackOf(item)`,用户执行过 AI 的建议/输出时在历史里明确写出「【用户已执行：…】」:
  - 变量规则写入 MVU 规则、自定义变量模板覆盖、世界书改写写回 N 条;
  - 应用 AI 建议的本会话世界书范围(保留 N 条 / 恢复全部);
  - 应用设置修改(列出 设置: 旧→新);
  - 纠正命令确认覆盖并写回。
  初始化摘要内联显示;普通回复/纠正结果后以「（用户已执行：…）」附在末尾。
- 测试:store.test.ts 更新轮次断言并新增执行反馈 2 例;全量 21 文件 315 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.19。

---

## 69. 对话模式持久化 + 模型消息轮次标记 + 删除会话默认撤回修改（2026-12-31）

- **模式持久化**:`chatState.mode` 改为从 localStorage(`bbs.chat.mode`)恢复;切换模式用 `setChatMode` 写入;解决刷新/重载后回到默认「自由对话」导致在初始化会话里发出自由对话请求的问题。
- **模型消息轮次标记**:历史里用户消息「【第 N 轮用户】」、普通模型回复「【第 N 轮模型】」、初始化摘要「【第 N 轮模型 · 初始化结果摘要】」;知识库与 CHAT_PROMPTS.md 同步。
- **删除会话默认勾选「同时撤回本对话中的所有修改」**:`undoOnDelete` 默认 true(打开弹窗与删除后都复位为 true);MVU 变量规则撤回走 `undoItemChanges` 的 `initUndo.rule` → `setCurrentCharMvuRule(prev)`。
- 测试:更新摘要轮次断言;全量 21 文件 315 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.20。

---

## 70. 删除消息级联截断 + 附加完整内容 + 最新轮世界书改动全文/diff（2026-12-31）

- **删除消息级联**:`deleteMessage` 删除某条消息时连同它后面的全部消息一起截断,并自动撤回这些消息里已应用的修改(汇总提示)。
- **附加完整内容(输入框上方)**:
  - 新增按钮「附加」（已选时显示「附加：N 项」),弹窗可勾选「MVU 变量规则（完整）」「自定义变量模板（完整）」(三层结构/含义/规则),带完整内容预览(可滚动);
  - 选择存 `ChatSession.attachments`(随会话保存,可随时取消);`buildAttachmentText` 在生成时把完整全文附在**最新一条用户消息**后面(历史/发送/token 估算一致),不再受提示词截断影响。
- **去掉提示词里的预览截断**:`currentSettingsText(true)` 中「当前 MVU 变量规则」与自定义变量模板含义/规则不再 `clip` 截断,给全文。
- **最新一轮世界书改写全文 + diff**:
  - `applyWorldbookEdits` 写回前对每条改写/删除计算并保存 `diffRemoved`/`diffAdded`(行级,每条最多 80 行、单行 300 字);
  - 历史摘要里**最新一轮**世界书改写不再只写「已写回」或截 500 字:逐条给出 删除/被替换掉的内容、新增/改写后的行、改写后的新内容全文、动作与说明;更早轮次仍保持精简。
- 测试:store.test.ts 新增删除级联截断用例并更新摘要断言;全量 21 文件 316 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.21。

---

## 71. 上下文架构定稿（单轮请求版）+ 统一上下文附件面板（2026-12-31）

> 这一节是给后续接手 AI 看的「上下文怎么设计」总说明；之前的零散改动以本节为准。

### 前提
- 本对话页是**单轮请求**：每条用户消息只发一次 chat completion，没有工具调用/Agent 循环，模型不能中途去取资料。
- 因此「按需加载」只能发生在**发送前**：用户勾选，或按模式默认带上。

### 三层结构（一份内容只出现一次）
1. **常驻上下文（每次请求）**：模式提示词 + 基础知识 + 用户补充提示词；【当前设置】**只给开关和索引**（规则/模板只写是否配置、字数，不塞全文）；当前任务必需内容（初始化=勾选世界书全文；自由=角色卡/激活世界书/当前状态/历史摘要/最近剧情；纠正=本楼正文/变量/命令/变量更新规则）。
2. **上下文附件（发送前勾选，独立块）**：会话级 `ChatSession.attachments`（`mvuRule` / `varTemplates`）+ 历史轮次块 `ChatItem.carryKeys`（`rule`/`vars`/`field:i`/`wb:i`），由 `buildSessionAttachmentText(session)` 拼成系统提示末尾的 `【用户附加的完整资料】` 块，不再混进用户消息正文。**初始化模式默认附加 `mvuRule`+`varTemplates`**（`sessionAttachmentsOf` 在 `attachments` 未设置时按模式给默认；用户显式清空则存 `[]` 生效）。
3. **历史（压缩记录）**：最新一轮给内容级摘要 + 执行反馈；已写回世界书的改写**只给 diff（删/加的行）+ 指向世界书**，不重复贴新内容全文；未写回的改写给 diff + 新内容全文；删除给被删内容；已写入设置的规则/模板只给指针（完整内容靠附加）；更早轮次只给精简摘要，细节由用户在「上下文」里勾选对应轮次块（`buildSessionAttachmentText` 会带上 `【第 N 轮模型 · 块名】`）。

### 界面
- 输入框上方按钮：「世界书：全部/已选 N 条」+「上下文：N 项」。
- 「上下文」弹窗统一管理：当前资料（MVU 变量规则完整 / 自定义变量模板完整）+ 历史轮次完整结果（按轮次列出 变量规则 / 自定义变量 / 每个字段 / 每条世界书改写），勾选即生效（存会话），底部有完整内容预览（`buildSessionAttachmentText`）。
- 初始化卡片上原来的「带入下一轮」按钮已移除，统一走「上下文」面板。
- token 估算把 `【用户附加的完整资料】` 算进 system 部分。

### 提示词要点
- 基础知识明确：单轮请求无工具调用；【当前设置】只有索引；完整资料看【用户附加的完整资料】；旧轮次只有摘要，缺细节请用户到「上下文」勾选；看不到就说看不到，不要编造。
- 历史轮次：用户消息「第 N 轮用户」、普通回复「第 N 轮模型」、初始化摘要「第 N 轮模型 · 初始化结果摘要」；用户执行过的操作以【用户已执行：…】明确反馈。
- 相关代码：`src/chat/store.ts`（sessionAttachmentsOf/buildSessionAttachmentText/historyContentFor/initHistorySummary/executionFeedbackOf）、`src/chat/prompts.ts`（currentSettingsText 索引化）、`src/chat/knowledge.ts`、`src/pages/chat/index.vue`（上下文面板）。

### 参考（已核对官方资料）
- Anthropic《Effective context engineering for AI agents》：最小高信号 token、context rot/注意力预算、just-in-time retrieval、compaction、结构化笔记。
- Claude Code 官方文档《How Claude remembers your project》：CLAUDE.md 每轮加载但要求简短、@import 不省上下文、路径规则/技能按需加载、/compact 与 /clear。
- OpenAI 帮助中心《Projects in ChatGPT》《Memory in ChatGPT》：项目=指令+文件+聊天的稳定容器；记忆由模型判断相关性，提供记忆摘要与来源供核对。

### 本轮验证
- 测试：更新/新增摘要与附件块用例；全量 21 文件 317 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.22。

---

## 72. 世界书条目勾选仅保留初始化模式 + 气泡 100% 宽度（2026-12-31）

- **世界书条目勾选只在初始化模式生效**:自由对话只读当前激活条目、纠正变量不读世界书,两者不再做会话级条目过滤。具体:
  - `buildFreeChatSystem()`/`buildCorrectionSystem()` 不再接收 worldbookFilter;`fetchWorldInfo` 不传过滤;`currentMvuRulesText()` 不按勾选过滤;
  - `systemPromptFor` 里 `<WorldbookPick>` 提示只在 init 模式注入;`store` 里 AI 范围建议也只在 init 模式接收;
  - 对话页输入框上方「世界书」按钮只在初始化模式显示;知识库同步说明。
- **气泡占满 100% 宽度**:`.bbs-chat-bubble` 改回 `width:100%; max-width:none`(移动端同样无 88% 限制),保留 14px 圆角、用户强调色/助手底色;用户消息内容 `text-align:right` 右对齐,编辑时输入框仍左对齐。列表左右 padding 保持 0。
- 测试:prompts.test.ts 新增 WorldbookPick 仅初始化模式用例;全量 21 文件 318 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.23。

---

## 73. 上下文附件面板勾选粒度优化（2026-12-31）

- 历史轮次不再把每个字段单独铺开:字段表合并为「字段表(N 项,整表)」一行,需要时点「展开单字段勾选」再逐条勾;世界书改写保留逐条(方便只带其中一两条),并加「整组」勾选;每轮右上角加「整轮」全选/取消。
- 新增 `ctxAllKeysOf/ctxFieldKeysOf/ctxWbKeysOf/ctxRoundAllOn/ctxGroupAllOn/setCtxCarry/toggleCtxRoundAll/toggleCtxGroup`;勾选后仍即时存会话、刷新预览与 token 估算。
- 全量 21 文件 318 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.24。

---

## 74. 气泡排版改回经典聊天样式 + 上下文预览折叠（2026-12-31）

- 气泡:之前做成「全宽 100% + 用户文字右对齐」像一条色块,不合理;改回经典聊天气泡:
  - 用户消息靠右、AI 靠左(行 `justify-content: flex-end/flex-start`);
  - 气泡按内容收缩:`width: fit-content; max-width: 82%`(移动端 86%),编辑时仍全宽;
  - 圆角 16px,用户右下角 5px、AI 左下角 5px 做出气泡尾角;用户强调色 / 助手普通底色;
  - 气泡内文字恢复左对齐;消息列表左右留 8px 边距。
- 上下文面板的「已附加内容预览（完整）」改成 `<details>` 折叠条,默认收起,展开才显示预览。
- 全量 21 文件 318 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.25。

---

## 75. 气泡改回占满 100% 宽度的整条色块（2026-12-31）

- 按用户要求只保留「气泡内文字左对齐」,其余恢复为占满 100% 宽度的整条色块:`.bbs-chat-bubble { width:100%; max-width:none; border-radius:14px; }`,去掉内容收缩与尾角;消息列表左右 padding 归零;移动端同样 100%;用户强调色/助手底色不变。上下文预览折叠条保持不变。
- 版本 1.5.26;全量 21 文件 318 用例通过;`vite build` 成功并同步 `dist`。

---

## 76. 初始化模式允许自然聊天,不再误称自由对话模式（2026-12-31）

- 初始化提示词开头补充:当前模式是初始化模式,直到用户自己切换页签;用户闲聊/提问/边聊边改时正常自然语言回答,不需要输出 JSON,不要声称处于自由对话模式,也不要要求用户切换模式;只有用户要求分析世界书/生成或修改初始化结果时才按约定输出完整 JSON。
- 输出要求改为「仅在需要产出/修改初始化结果时」,并单列一条:日常聊天、回答问题、讨论方案时用自然语言回答,不要输出 JSON。
- 基础知识补充:模式由用户页签决定,不会因为聊天改变;当前模式里只是提问/讨论时仍处于当前模式,不要自称别的模式或让用户切换。
- 测试:prompts.test.ts 新增初始化自然聊天用例;全量 21 文件 319 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.27。

---

## 77. 修复输入框回车无法换行（2026-12-31）

- 原因:输入框绑定了 `@keydown.enter.exact.prevent="onSend"`,手机软键盘回车也被当成发送键。
- 修复:`onInputKeydown` 统一处理 Enter:触屏/窄屏(pointer:coarse 或宽度≤640)回车走默认插入换行,用「发送」按钮发送;桌面回车发送、Shift+Enter 换行;输入法组合态(isComposing/keyCode 229)不触发发送。
- 版本 1.5.28;全量 21 文件 319 用例通过;`vite build` 成功并同步 `dist`。

---

## 78. 输出完成后自动滚到该条消息顶部（2026-12-31）

- 监听 `chatState.streamingId` 从有到无(生成结束/停止/报错),`nextTick` + `requestAnimationFrame` 后调用 `scrollToMessage(lastAssistant.id,'top')`,把刚完成的消息顶部滚到列表顶部,方便从头阅读;流式过程中仍跟随到底部。
- 版本 1.5.29;全量 21 文件 319 用例通过;`vite build` 成功并同步 `dist`。

---

## 79. 初始化提示词改为分批小步输出（2026-12-31）

- **工作节奏**:新增【工作节奏:小步慢走,默认分批】:第一次整理先只做盘点(≤15 行自然语言,不输出 JSON、不给规则/改写内容),列出四类条目统计、建议批次顺序(变量规则→字段表→世界书改写)并让用户回复「继续」或指定批次;之后每轮只输出一批:变量规则批(规则必须完整+重复内容,必要时含自定义变量)、字段表批(≤10 项)、世界书改写批(2~4 条,最多 5 条);每轮 JSON 只填本轮键、其余整项省略;必须写「进度」「下一步」;修改已有结果只重发被改项;未写回先提醒;已写回/已列过不重复;变量规则必须先于世界书改写;用户明确要求「一次性全部输出」才一次给全。
- **解析与展示**:`InitResult` 新增 `progress`/`next`;`parseInitOutput` 解析「进度/下一步」(兼容英文键),只有进度/下一步的 JSON 也能解析;`normalizeItem` 保存这两个字段;初始化结果卡片顶部新增进度条(显示进度与下一步)。
- **历史摘要**:分批结果里没做的项不再输出「变量规则: 未生成」「字段表: 0 项」等,只展示本轮实际产出的块,并在摘要顶部带「进度」「下一步」,避免模型误以为漏生成而重复输出。
- **知识库**:初始化章节补充默认分步、每批上限、每轮独立写回与进度/下一步说明;`CHAT_PROMPTS.md` 同步重新生成。
- 测试:prompts.test.ts 新增分批解析、空批次解析、初始化分批提示词用例;store.test.ts 新增分批摘要用例;全量 21 文件 323 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.30。

---

## 80. 世界书范围说明:写清「共多少条、本次提供多少条」（2026-12-31）

- **问题**:会话里用世界书范围只保留 7 条后,上下文仍把这份子集叫「完整世界书」,模型会在「总共有 50 条」和「这就是全部」之间冲突。
- **范围说明**:`formatWorldbooksForPrompt` 新增 `WorldbookScopeInfo`,在【世界书】块开头固定输出范围说明:
  - 筛选后:`角色绑定的世界书共 50 条(条目自身启用 30 条、禁用 20 条);本会话的世界书范围只勾选了其中 7 条,所以下面只列出这 7 条(启用 5 条、禁用 2 条)。另外 43 条本次没有发给你,但它们仍然存在,不是被删了,不要当成不存在,也不要编造没看到的条目内容。`
  - 未筛选:`角色绑定的世界书共 N 条(...);本会话没有限制范围,下面列出全部 N 条。`
- **上下文块与提示词**:初始化上下文块标题由【完整世界书】改为【世界书】;初始化提示词、世界书范围提示(WorldbookPick)与知识库同步改为「只处理本次提供的条目、不要声称看到了全部、需要时让用户在『世界书』里恢复范围」,盘点时注明总数与本次提供数;去掉「完整世界书」这类会和子集冲突的措辞。
- 测试:worldbook.test.ts 新增范围说明两例;prompts.test.ts 新增初始化范围说明一例;全量 21 文件 326 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;`CHAT_PROMPTS.md` 重新生成;版本 1.5.31。

---

## 81. 模式提示词一键复制（2026-12-31）

- 对话设置里的「模式提示词」三个输入框（自由对话 / 纠正变量 / 初始化）标签旁各加一个复制小图标按钮：有自定义内容复制当前内容，留空则复制内置默认提示词；复用现有复制逻辑（`copyText`），不新增弹窗或复杂交互。
- 版本 1.5.32；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`。

---

## 82. 卡引擎模式（某一日等）写回正文失败排查与加固（2027-01-01）

- **现象**（用户反馈，卡引擎模式＝把 `<UpdateVariable>` 块写回正文）：副 API 摘要输出了 `mvu_update`，但变量页「上次写回」看不到；小铅笔编辑又能看到叶子里的命令；正文没有写回 `<UpdateVariable>` 块，卡脚本没结算，状态栏读不到新变量。
- **排查**：单测覆盖下 `recomputeCardEngine` 逻辑本身没问题；真实环境里该函数有多处「静默早退」会让整段跳过写回：
  1. `cardEngineActive()` 要求「卡脚本把 `__RW_MVU_ENGINE_ACTIVE__` 置到主窗口」——卡脚本跑在自己的 iframe 里，标志冒不到主窗口（或脚本晚于首次摘要运行）时会退到标准 MVU 分支，而「某一日」没有 `window.Mvu`，直接 `warnNoMvuOnce` 返回，正文不写、`lastWrite` 不记录；
  2. `recomputeCardEngine` 强依赖 `window.TavernHelper.setChatMessages`，缺失时同样只弹一次 toast 就返回；
  3. `currentCharacterInfo()` 只按 `characters[Number(characterId)]` 取当前角色，取不到就判非卡引擎。
- **修复（`src/memory/mvuSync.ts`）**：
  - `cardEngineActive()`：登记表（目前仅「某一日」）本身就是白名单——命中适配器后，只要「脚本标志置位 **或** 本环境没有 `window.Mvu`」就按卡引擎处理；不再把「标志能否从主窗口看到」当硬门槛。
  - `currentCharacterInfo()`：按索引取不到时，依次按 `characterId` 值、`ctx.name2` 在 `characters` 里兜底匹配（仍匹配不到就返回 `{ name: name2 }` 供适配器按名字识别）。
  - 新增 `writeMessageBody(floor, text)`：优先 `TavernHelper.setChatMessages({refresh:'none'})`；酒馆助手缺失或写失败时改为直接 `setMessageText`（同步 `mes` 与 `swipes[swipe_id]`）+ `ctx.saveChat()` 兜底，不再因缺接口整段跳过。`recomputeCardEngine` / `writeCardEditable` / `applyMvuUpdateForFloor` / `restoreMvuCommandForFloor` 全部改走它。
  - `refreshMessages` 在酒馆助手不可用时退回 `ctx.updateMessageBlock` 逐楼刷新。
  - `MvuWriteInfo` 新增 `reason?`：标准 MVU 缺失 / `parseMessage` 缺失等跳过原因会记进「上次写回」，变量页显示「未写回原因:…」；无记录时显示当前检测到的引擎（标准 MVU / 角色卡自带变量引擎（某一日）/ 未检测到）。
- **测试**：`mvuSync.test.ts` 新增 2 例（某一日无标志但无 `window.Mvu` 仍走卡引擎写回；无酒馆助手时直接改聊天并保存、同步 swipe、仍 emit `message_updated`）。全量 21 文件 328 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.33；已 commit 并 push 到 `main`（0f718f8）。
- **待用户实测**：在「某一日」卡复测立即摘要后正文是否出现 `<UpdateVariable>` 块、状态栏是否更新；若变量页「上次写回」出现「未写回原因」，把该提示与控制台 `[柏宝书]` 日志发回继续定位。

---

## 83. 诊断日志（2027-01-01）

- 背景：卡引擎写回正文问题是概率性的（重录几次复现不了），需要能留下现场、方便用户直接复制给 AI 或作者定位是模型没输出、写回没生效、还是接口缺失。
- **新增 `src/core/diag.ts`**：内存环形缓冲（最多 300 条）+ `localStorage` 持久化（key `bbs.diag.log.v1`，刷新/重开后仍在）；每条 `{ at, level: info|warn|error, scope, msg, detail? }`（detail 截断到 2000 字）；同步镜像到控制台 `[柏宝书][scope]`。导出 `diagInfo/diagWarn/diagError`、`getDiagEntries/clearDiagLog`、`recentDiagText(n, minLevel)`、`formatDiagLog()`、`registerDiagEnvProvider(fn)`。
- **埋点**：
  - `mvuSync.ts`：标准 MVU / 卡引擎写回结果（写了几楼、命令文本）；所有跳过原因（未接管、引擎未生效、未检测到 `window.Mvu`、`parseMessage` 缺失、读不到基准变量、卡引擎无改动）；酒馆助手不可用/写失败改直接写入、写正文失败、触发 `message_updated` 失败；`warnNoMvuOnce` 同步记一条 warn。
  - `engine.ts`：单楼摘要完成（带「接管开关 / 内置提示词 / mvu_update 有或无及字数」）与摘要失败原因。
  - `mvuSync.ts` 末尾注册环境提供者：版本、角色/聊天/楼层数、标准 MVU 检测明细、卡引擎适配命中、卡脚本标志、酒馆助手变量/消息接口有无、当前判定引擎、接管与引擎生效状态、上次写回摘要。
- **界面**：
  - 设置页新增折叠区「诊断日志」（世界书修改记录下方）：最近日志倒序列表（warn/error 着色）、刷新 / 复制诊断日志（`formatDiagLog()` 含环境头）/ 清空。
  - 变量页 MVU 页签顶部新增「复制诊断」小按钮（一键复制同一份报告）。
  - 内置对话 AI：`chat/prompts.ts` 的 `currentSettingsText()` 末尾附「最近诊断日志（最近 10 条）」，问内置 AI 时它能直接看到最近摘要/MVU 写回/跳过原因。
- **测试**：新增 `src/core/diag.test.ts`（3 例：分级与最近文本、报告含环境头与截断、清空）；全量 22 文件 331 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.34；已 commit 并 push 到 `main`。

---

## 84. 提示词模板（ST-Prompt-Template）条件世界书兼容修正（2027-01-01）

- 背景：MVU 卡常与「提示词模板」（ST-Prompt-Template，EJS `<% %>`，`getvar('stat_data.…')` / `getwi()` 等）搭配，用函数按 MVU 当前数值条件性输出世界书条目（如徼界互娱世界书 22 条 EJS 条件条目）。柏宝书摘要/自由对话读世界书走 `engine.ts fetchWorldInfo → renderWorldInfoContent`，本就调用 `EjsTemplate.prepareContext / evalTemplate`，但有三处不兼容：
  1. **floor 参数实际失效**：`prepareContext` 的 env 里没带 `message_id` / `runID`；ST-Prompt-Template 的 `getvar` 见 `this.runID === undefined` 会再次 `precacheVariables(this.message_id=undefined)`，把变量快照重置回「最新楼」。→ `renderWorldInfoContent` 的 env 补 `message_id: floor`、`runID`（自增）、`runType: 'bbs'`、`isDryRun: true`、`world_info: entry`。
  2. **摘要取错时点**：原来 `refFloor` 取最后一个 target 楼（= AI 楼 N，MVU 变量是 N 楼更新**之后**的状态）；条件世界书应反映本楼事件**发生前**的状态。`fetchWorldInfo` 新增 `opts.stateFloor?: number | 'latest'`：摘要/批量补摘传 `max(0, 本段首楼 - 1)`，对话页自由对话传 `'latest'`；省略时仍取最后 target 楼。
  3. **并发竞争**：ST-Prompt-Template 的 `STATE.cacheVars` 是模块级全局，多条世界书 `Promise.all` 或摘要与对话页同时求值会互相覆盖变量快照。→ 新增 `withEjsLock` 把「prepareContext + evalTemplate」串行化。
- EJS 渲染失败会记一条 `worldbook` 级诊断日志（含条目名）。`renderWorldInfoTemplates` 开关（注入设置）仍可整体关闭 EJS/宏渲染；初始化模式继续读世界书原文（供 AI 改写，不渲染 EJS）。
- 已知限制：全局 `EjsTemplate.evalTemplate` 固定 `STATE.isDryRun=false`，含 `setvar` 的条目每次摘要渲染仍可能写入变量（无法从外部改 dryRun）；`precacheVariables` 会顺带给未初始化变量的楼克隆上一楼变量（该插件自身行为，不保存聊天）。
- 测试：新增 `src/memory/worldbookEjs.test.ts`（4 例：stateFloor 透传 message_id/runID + 空输出条目被丢弃、`'latest'` 不带 message_id、缺省取最后 target 楼、开关关闭保留原文）。全量 23 文件 335 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.35；已 commit 并 push 到 `main`。

---

## 85. 变量更新弹窗提示开关 + MVU 页「复制诊断」改图标（2027-01-01）

- 新增全局设置 `apiSettings.mvuUpdateNotify`（默认关；接口/默认值/合并/导入导出同步补齐）。
- 变量页 → MVU 变量 → 「接管设置」新增开关「每次变量更新弹窗提示」；开启后每次变量写回（成功 / 无变化 / 未写回失败）都会弹左上角小提示，由 `mvuSync.recordWrite` 统一触发：
  - `updated` → 成功：`MVU 变量已更新 · 第 N 楼`（卡引擎带「（写回正文）」）；
  - 有 `reason` → 失败：`MVU 未写回 · <原因>`；无 `reason` 但有命令 → `MVU 变量无变化 · 第 N 楼`；否则 `MVU 本次没有变量更新`。
  - 补充失败原因：卡引擎 `writeMessageBody` 失败、标准 MVU `writeMvuData` 失败时记 `第 N 楼…失败` 进 `reason`。
- 新增 `st/toast.ts toastUpdate()`：独立 `.bbs-upd-toast-host` 固定在页面左上角（`left:12px; top:12px`），小巧圆角 + 类型色点 + `×` 关闭按钮，`white-space: nowrap` 单行不换行（超长省略号，悬停看全文），最多同时 4 条，按类型 3.2~5.2 秒自动消失。
- 变量页 MVU 页签顶部「复制诊断」文字按钮改为小图标按钮（`Icon name="copy"`，title「复制诊断日志」）。
- 测试：`mvuSync.test.ts` 新增 1 例（开关关闭不弹；开启后成功 success、失败 error 带原因）。全量 23 文件 336 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.36；已 commit 并 push 到 `main`。

---

## 86. 对话页提示词补充轮次标记说明 + 最近剧情跟随柏宝书设置（2027-01-01）

- **轮次标记说明**：`knowledge.ts` 对话历史那条补充「这些轮次标记由程序自动加在历史消息上，你回复时不要自己输出『第 N 轮模型』『第 N 轮用户』之类标记，也不要自己估算第几轮，直接输出正文或 JSON 即可」；自由对话默认提示词「回答要求」也加了同款一条（三条模式共用基础知识，自定义模式提示词时仍生效）。
- **最近剧情跟随设置、不截断**：`chat/prompts.ts recentStoryText()` 去掉写死的「最近 6 条、每条最多 1500 字」，改为调用 `engine.resolveKeepStart(chat)` 按 `apiSettings.keepRecent`（柏宝书设置「保留最近 N 条 AI 回复全文」）取窗口，与主模型看到的保留窗口一致；窗口内楼层正文用 `cleanBody` 完整给出、不做字数截断（跳过 `bbs_omit` 番外与隐藏/系统楼）。`keepRecent=0` 时窗口为空，不再给最近剧情。
- 自由对话默认提示词「最近剧情」条目同步注明「保留窗口内完整正文，不截断」。
- 说明：对话页里非 JSON 的普通助手回复，历史中按 `historyContentFor()` 原样发完整正文（`item.content.trim()`，不截断、不摘要）；只有初始化结果走摘要、纠正结果走 `{说明, 变量命令}` JSON。
- 测试：`chat/prompts.test.ts` 新增 1 例（keepRecent=2 时窗口内 4800 字正文完整保留、窗口外不出现、提示词含轮次标记说明；keepRecent=1 只剩最后一条）。全量 23 文件 337 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.37；已 commit 并 push 到 `main`。

---

## 87. 对话页「查看上一轮发送给 AI 的全文」（2027-01-01）

- **结构化系统提示词**：`chat/prompts.ts` 新增 `SystemBlock { title, content }`；`buildFreeChatSystem` / `buildCorrectionSystem` / `buildInitSystem` 返回 `{ system, blocks }`（`system` 仍由各块 `join('\n\n')` 拼成，内容与原来完全一致）。模块：系统提示词、当前设置、角色卡、主角设定、世界书、当前状态、历史摘要、最近剧情、说明；纠正模式：系统提示词、当前设置、本楼正文、本轮之前的变量、本楼现有命令、变量更新规则；初始化模式：系统提示词、世界书、当前设置、世界书里出现的宏。
- **记录每轮实际发送**（`chat/store.ts`）：新增 `LastSentRequest { at, mode, blocks, history }`、`getLastSentRequest(sessionId?)`、`lastSentState.rev` 变更信号；`generate()` 在调模型前把「系统提示词各模块原文（含附加的【用户附加的完整资料】块）+ 对话历史（每条实际 content，含【第 N 轮…】前缀与 label）」存进内存 `lastSentBySession`（不落盘）；`deleteSession` 同步清理。即使模型报错也能看到发了什么。
- **界面**（`pages/chat/index.vue`）：输入区上方工具行右侧新增眼睛小图标按钮「查看上一轮发送给 AI 的全文」；弹窗按模块列出所有段落——**模块标题始终可见**（名称 + 字数 + 展开/收起按钮，点标题栏也可切换），只折叠模块**内容**（默认展开）；顶部显示时间/模式/模块数/历史条数，并提供「全部展开内容 / 全部收起内容」。当前会话没发过请求时给空态提示。
- 测试：`chat/store.test.ts` 新增 1 例（发送后记录系统模块与第 1 轮用户消息原文、删除会话清理）；修正 `prompts.test.ts` 取 `.system`。全量 23 文件 338 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.38；已 commit 并 push 到 `main`。

---

## 88. 纠正变量命令包装兜底 + 段号统一为界面楼层号（2027-01-01）

- **背景**：MVU 的解析器（MagVarUpdate `update_variables.ts` / `structured_update.ts`）只认 `<JSONPatch>…</JSONPatch>` 里的补丁块或 `_.set(...);`（必须带分号）；裸 JSON 数组会被静默忽略。纠正模式提示词旧文案「不要输出标签」容易被模型理解成连 `<JSONPatch>` 也省掉 → 变量没写回。
- **提示词澄清**（`chat/prompts.ts` 纠正模式）：明确不要输出的是 `<UpdateVariable>` 外层、代码围栏、`<status>`、`<StatusPlaceHolderImpl/>`（外层由代码自动包）；命令本体里的 `<JSONPatch>…</JSONPatch>`、`<Analysis>…</Analysis>`、`_.set(...);`（含分号）必须按规则原样保留。
- **新增 `src/memory/mvuCommand.ts`**（纯函数）：`normalizeMvuCommand(raw)` / `wrapUpdateBlock(raw)` / `ensureLodashSemicolons(text)`。只修包装层：剥外层 `<UpdateVariable>` 与代码围栏；裸 JSON 补丁（数组 / 单个 op 对象 / ```json 围栏 / 前带 `<Analysis>`）→ 包 `<JSONPatch>…</JSONPatch>`；`<JSONPatch>` 只开没闭且可解析 → 补闭合；lodash 命令缺 `;` → 补分号；已有合法结构不动；认不出原样返回。
- **接入**（`mvuSync.ts`）：`normalizeUpdateBlock = wrapUpdateBlock`（卡引擎写回正文）；标准 MVU 路径 `parseMessage` 前先 `normalizeMvuCommand` 并在自动改写时记一条诊断日志；`applyMvuUpdateForFloor` / `writeCardEditable` / `restoreMvuCommandForFloor` 入口统一规范化。摘要（副 API）输出的 `mvu_update` 走同一套兜底。
- **段号与楼号统一**：摘要材料 `[M{i}-P{p+1}]` 改为楼层下标（与界面 `#n` 一致，0 楼是开场白，不再 +1）；纠正模式系统提示新增【目标楼层】块，写明「第 N 楼（界面 #N），不要自己估算楼号」；`knowledge.ts` 补充 `[Mn-Pm]` 含义（n=楼层号、m=楼内第 m 个非空行，只用于核查记录，不写进最终 JSON，不当成楼层号）。
- **测试**：新增 `mvuCommand.test.ts`（9 例）；`mvuSync.test.ts` 新增 1 例（裸 JSON 补丁经纠正入口自动补 `<JSONPatch>`）；`engine.test.ts` 段号期望改为 0 起。全量 24 文件 348 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.39；已 commit 并 push 到 `main`。

---

## 89. 变量命令逐条生效核对（诊断）+ MVU 接口盘点（2027-01-01）

- **背景**：用户反馈同一轮里 `replace`（时间）生效、`delta`（金币 +6）没生效。MVU 的 `delta` 映射为 `add` 命令，要求路径在本轮之前已存在且当前值为数字（或 `[数值, 描述]`、日期字符串），否则逐条静默跳过；`replace`/`insert` 不要求旧值。
- **新增诊断**（`mvuCommand.ts` → `mvuSync.ts`）：`extractPatchOps(cmd)` 解析 `<JSONPatch>` 操作列表；`checkPatchOpsApplied(beforeStat, afterStat, ops)` 在 `mvu.parseMessage` 之后逐条核对是否真的落到 stat_data 上（replace 值一致、delta 数值按期望变化、insert 后存在、remove 后不存在），没生效的记一条 `mvu` 级 warn 诊断日志并 `console.warn`，写明 op / path / 原因（路径不存在、当前值不是数字、数值没有按 delta 变化、替换值不一致等）。
- **MVU 接口盘点**：接管只用到 `Mvu.getMvuData` / `replaceMvuData` / `parseMessage` 三个公开接口，已覆盖「按楼取数据 → 解析命令 → 写回」全链路，不需要也不应引入 MVU 的额外模型解析（`invokeExtraModelWithStrategy` 等）；命令本身的支持范围由 MVU 版本决定。
- 测试：`mvuCommand.test.ts` 新增 3 例（replace/delta 生效不报、delta 未变化/路径不存在/replace 不一致能报、extractPatchOps 解析）。全量 24 文件 351 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.40；已 commit 并 push 到 `main`。

---

## 90. 变量变化明细（旧值 → 新值）三处入口（2027-01-01）

- **新增 `src/memory/varDiff.ts`**：`diffStatData(before, after)` 递归对比两份 stat_data，输出叶子级变化 `{ path, group, kind: set|add|remove, before, after, delta?, note? }` + 汇总（total/added/removed/modified）与截断标记（最多 400 条）。
  - 兼容：数字/字符串/布尔/null；MVU 的 `[值, 描述]` 只比第一项（描述变化不刷屏）；对象递归；对象数组优先按稳定关键字段（姓名/名称/人物/项目/标题/分类/name/id/title/key）匹配，没有关键字段按索引；原始值数组整组替换一条；类型互变按 set；数值变化给 `delta`。
- **按楼取变化**（`mvuSync.ts`）：`readStatDataAtFloor(floor)`（标准 MVU 走 window.Mvu，卡引擎走酒馆助手消息变量）、`getFloorVarChanges(floor)` = diff(该楼之前最近一份有变量的楼, 本楼)，不落盘、按需实时计算。
- **界面**（`components/VarDiffList.vue` + `components/VarDiffModal.vue` + `state/ui.ts` 的 `openVarDiff/closeVarDiff`，`App.vue` 全局挂载）：
  - VarDiffList：顶部汇总芯片（修改/新增/删除/截断），按顶层分组（标题常驻、只折叠组内行），每行「路径 + 旧值 → 新值 + 徽标（+6 / 新增 / 删除）」；长文本/对象单行省略，点行展开完整旧值/新值（等宽 pre，可滚动、自动换行），窄屏两列改单列。
  - **入口一**：变量页 → MVU 变量 →「上次写回」新增「查看变化」按钮（打开该次写回楼层的弹窗）。
  - **入口二**：摘要页每楼叶子卡片新增「变量变化（N 处）」折叠区（点击才计算该楼 diff，不拖慢列表）；搜索平铺列表的叶子行也加了一个变量图标按钮打开弹窗。
  - **入口三**：开启「每次变量更新弹窗提示」时，成功提示带「（N 处变化）」且可点击 → 直接打开变量变化弹窗（`toastUpdate` 新增可选 `onClick`，可点击样式）。
- 测试：新增 `varDiff.test.ts`（6 例：数值/字符串、增删字段与原始数组、`[值,描述]`、关键字段数组匹配、索引数组删除、类型变化与空 diff）；`mvuSync.test.ts` 更新 toast 断言。全量 25 文件 357 用例通过；`vue-tsc` 仅既有报错；`vite build` 成功并同步 `dist`；版本 1.5.41；已 commit 并 push 到 `main`。

---

## 91. 「重新处理」:变量失败楼层的事后补救入口（2027-01-01）

- **背景**:有的楼变量没更新成功、事后才发现,想在后续几轮补回来。按失败原因分三类,分别给不同补救方式:
  1. **当时写回被整体跳过**(没检测到 `window.Mvu`、酒馆助手接口缺失、引擎判定错)→ 本地重放可救;
  2. **命令包装不规范**(裸 JSON 补丁、缺分号)→ 重放时兜底再跑一遍,可救;
  3. **单条操作被 MVU 静默拒绝**(如 `delta` 时路径不存在)→ 重放救不了(重放按原顺序执行原命令),看诊断日志定位后小铅笔手改或重摘。
- **扫描**(新增 `engine.ts scanVarProcessing()` + `VarReprocessScan`,依赖 `mvuSync.ts` 新导出的 `mvuLeafCommandAt(floor)`):遍历 AI 楼(不含番外,分组口径与生成拦截一致 `pendingAiFloors`),分成「有变量命令 / 缺变量命令 / 未摘要」三组。
- **重新写回(不耗额度)**:变量页 → MVU 变量 → 新折叠区「重新处理」,对「有变量命令」的楼层一键 `recomputeMvuFrom(最早命令楼)` 整体重放;幂等,只写有差异的楼层。「上次写回」失败(有 `reason`)时也直接给「重新处理」按钮。
- **单楼重摘(耗额度,明确标注)**:对「缺变量命令」的楼给楼层小圆片按钮(最多 10 个,其余提示去摘要页),`regenerateFloor` 重新生成摘要与变量命令,失败保留旧摘要;完成/失败 toast,完成后自动重扫。
- **未摘要楼层**:只提示去摘要页批量补摘(不在变量页直接触发,避免误耗额度)。
- **UI**:重新处理区每类一张圆角卡片(标题 + 计数徽标,有命令=主题色、异常=警示色),命令楼层列表超 12 个折叠显示;楼层小圆片悬停描边点亮。
- 测试:`engine.test.ts` 新增 2 例(三组拆分含番外/用户楼排除、空聊天)。全量 25 文件 359 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.42;已 commit 并 push 到 `main`。

---

## 92. 提示词模板全量渲染 + 对话页截断清零 + 纠正模式带世界书（2027-01-01）

- **MVU 变量更新规则渲染(摘要 + 纠正两条路都修)**:之前规则文本(手动规则或 [mvu_update] 条目)只展 {{宏}},`<% %>` 模板代码原样发给副 API。现在统一走新导出的 `engine.renderWorldInfoText(content, floor)`(与条目同款:展宏 → EJS,失败退回原文并记诊断日志):
  - **摘要**(engine.ts runSummary):手动规则优先于自动读取的合并提前到 engine 完成,渲染基准 = 「本段剧情开始前」的变量快照(`max(0, beforeIndex-1)`,与世界书条目、MVU 当前变量同基准);`buildSummaryPrompt` 改为直接使用预渲染结果(无传参时回落手动规则,兼容旧调用方)。
  - **纠正变量**(chat/prompts.ts currentMvuRulesText):渲染基准 = `max(0, floor-1)`,与【本轮之前的变量】同基准。
- **激活扫描窗口跟随柏宝书设置**:自由对话的世界书激活扫描从写死「最近 8 楼」改为 `resolveKeepStart`(keepRecent 保留窗口)内全部楼层全文,与主模型看到的最近剧情完全一致。
- **纠正模式带上激活条目**:新增【世界书】块(渲染后的成品条目;激活扫描窗口同自由对话,条目变量按「本楼之前」求值),插在目标楼层之后、本楼正文之前;方便模型对齐字段语义与状态格式。本楼正文(=最新楼层)与前一楼的变量内容原本就有,保持不变。
- **截断清零**:对话页 4 处字数上限全部删除——【世界书】12000、【当前状态】8000、【历史摘要】8000、【本楼正文】12000,发多少就是多少,量由激活筛选天然控制;初始化模式本就无截断,保持不变;初始化的会话条目范围勾选不变。
- 测试:`worldbookEjs.test.ts` 新增 renderWorldInfoText 2 例;`chat/prompts.test.ts` 新增 1 例(keepRecent 窗口扫描 + 14000 字条目全文不截断);`promptModules.test.ts` 优先级用例更新为新契约(engine 先合并再渲染)并补 1 例回落路径。全量 25 文件 363 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.43;已 commit 并 push 到 `main`。

---

## 93. 提示词模板解析审计 + 对话/变量页 UI 细节打磨（2027-01-01）

- **审计:所有发给 AI 的提示词中模板代码的解析状态**
  - ✅ 已渲染:摘要/自由对话/纠正模式的世界书条目;摘要与纠正的 MVU 变量更新规则;摘要世界书降级路径(getWorldInfoPrompt 输出也过一遍渲染)。
  - 🔧 本次补上最后一处:对话页「上下文附件」勾选「MVU 变量规则完整」时,原来发原文,现在也走 `renderWorldInfoText`(展宏 + EJS,最新楼变量),与全局「不发模板代码」口径一致。自定义变量三层模板为纯定义文本,不含 EJS,不渲染(设计如此)。
  - ✅ 特意保留原文(设计如此):初始化模式的世界书全文(要让 AI 分析并改写条目源码,渲染后反而看不到);纠正模式的【本楼现有命令】(命令必须逐字保留,渲染会破坏语义);用户手动勾选附加的其它完整资料。
- **UI 打磨**:
  - 对话页眼睛查看器:关闭按钮改为独立圆形描边按钮(悬停点亮主题色);「全部展开内容/全部收起内容」改为「展开/收起」+ chevron 小箭头;每个模块标题行的「展开/收起」文字改为旋转 chevron 箭头。
  - 变量页「重新处理」区文案全部精简:去掉长解释与括号注解,每类只留一行说明(详细说明移到按钮悬停提示);按钮「重新写回变量（不耗额度）」→「重新写回变量」,「扫描各楼状态」→「扫描」。
  - 全局去括号:toast「MVU 变量已更新 · 第 N 楼（7 处变化）（写回正文）」→「 · 7 处变化 · 写回正文」;摘要页「变量变化（N 处）」→「 · N 处」;变量变化弹窗标题「变量变化（第 N 楼）」→「第 N 楼变量变化」;「（无）」→「无」;引擎检测提示与空态提示的括号注解全部改写。
- 测试:全量 25 文件 363 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.44;已 commit 并 push 到 `main`。

---

## 94. 模板渲染原则定稿:附件保留原文（2027-01-01）

- **原则**:模板渲染(EJS/宏)只用于「说明书」场景——AI 拿到成品直接照着理解或执行;文本本身是讨论对象或必须逐字时保留原文。全部发送路径归入两类:
  - 渲染:摘要/自由对话/纠正模式的世界书条目、摘要与纠正的 MVU 变量更新规则、摘要世界书降级路径。
  - 原文:初始化世界书全文(要 AI 改写条目源码)、纠正模式【本楼现有命令】(逐字参考)、上下文附件(用户主动带入的完整资料)、自定义变量三层模板(纯定义,无 EJS)。
- **上下文附件回调 v1.5.44 的渲染改动**:「MVU 变量规则完整」恢复发原文。理由:渲染版规则已经随激活条目出现在自由对话的【世界书】里,附件的独特价值就是带条件逻辑的源码,方便 AI 审阅或改写规则;且附件面板里其它内容(初始化产出、变量模板)本来就是原文,口径统一。
- **标注更清晰**:附件勾选项改名「MVU 变量规则原文」并更新说明;发送文本头「【附加内容:MVU 变量规则(完整)】」→「【附加内容 · MVU 变量规则原文】」,「自定义变量模板(完整)」→「自定义变量模板」。
- 测试:全量 25 文件 363 用例通过;`vue-tsc` 仅既有报错;`vite build` 成功并同步 `dist`;版本 1.5.45;已 commit 并 push 到 `main`。
