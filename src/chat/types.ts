/** AI 对话:三种模式共用的数据类型 */

export type ChatMode = 'free' | 'correct' | 'init';

export interface CorrectionProposal {
  /** 新生成的变量更新命令 */
  command: string;
  /** 模型对这次修改的说明 */
  explanation: string;
  /** 针对的楼层(最新 AI 楼) */
  floor: number;
  /** 覆盖前的旧命令(撤回用) */
  oldCommand?: string;
  /** 是否已确认覆盖 */
  applied?: boolean;
}

export interface InitField {
  path: string;
  meaning: string;
  storyRelated: boolean;
  note: string;
}

export interface InitVars {
  json: Record<string, unknown>;
  meaning: string;
  rule: string;
}

export interface WorldbookEdit {
  /** 世界书名称 */
  world: string;
  /** 条目名称(世界书里的 name 或 comment) */
  entry: string;
  /** 改写内容、禁用整条或删除整条 */
  action: 'rewrite' | 'disable' | 'delete';
  /** 改写后的新内容;禁用/删除时可为空 */
  content: string;
  /** 为什么改/禁用/删除 */
  reason: string;
  /** 写回时记录的变化摘要(删除/新增的行,供后续历史告诉模型改了什么) */
  diffRemoved?: string[];
  diffAdded?: string[];
}

export interface InitResult {
  /** 生成格式与规则(可填进「MVU 变量规则」) */
  rule: string;
  /** 自定义变量模板(结构 + 含义 + 变化规则) */
  vars: InitVars | null;
  /** 字段与剧情 */
  fields: InitField[];
  /** 与柏宝书已有配置重复的内容 */
  overlaps: string[];
  /** 世界书改写清单:把规则和重复内容从世界书里搬走/删掉 */
  worldbookEdits: WorldbookEdit[];
  /** 本批进度(分批输出时模型给出,例如「第 2 批 · 世界书改写 1/4」) */
  progress?: string;
  /** 下一步要做什么(分批输出时模型给出;全部完成时为「已全部完成」) */
  next?: string;
  /** 说明 */
  note: string;
}

export interface SettingsChangeItem {
  key: string;
  value: unknown;
  reason?: string;
}

export interface WorldbookPickProposal {
  /** 建议保留的条目键(有 uid 用稳定键);'all' 表示恢复全部 */
  keep: string[] | 'all';
  /** 键 → 展示名(世界书 › 条目) */
  labels?: Record<string, string>;
  /** 模型给的理由 */
  reason: string;
  /** 用户已确认应用 */
  applied?: boolean;
  /** 用户已忽略 */
  dismissed?: boolean;
}

export interface SettingsProposal {
  changes: SettingsChangeItem[];
  applied?: boolean;
  /** 撤回用的旧值 */
  undo?: { key: string; value: unknown }[];
  /** 应用后记录实际改动(展示用) */
  appliedChanges?: { key: string; label: string; oldValue: unknown; newValue: unknown; reason?: string }[];
}

export interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  at: number;
  error?: boolean;
  stopped?: boolean;
  /** 模型原生思维链(有就显示,可折叠) */
  reasoning?: string;
  proposal?: CorrectionProposal;
  settingsProposal?: SettingsProposal;
  /** AI 建议的本会话世界书范围(需用户弹窗勾选确认,不自动应用) */
  worldbookPick?: WorldbookPickProposal;
  init?: InitResult;
  initApplied?: { rule?: boolean; vars?: boolean; worldbook?: boolean };
  /** 世界书逐条写回状态:键为 世界书::条目 */
  worldbookApplied?: Record<string, boolean>;
  /** 初始化结果里用户选择「带入下一轮」的块:rule / vars / field:i / wb:i */
  carryKeys?: string[];
  /** 初始化覆盖前的旧值,用于撤回 */
  initUndo?: {
    rule?: string;
    vars?: { tier: 'char' | 'chat'; template: { json: Record<string, unknown>; meaning: string; rule: string } };
    worldbook?: { backupId: string; entries: { world: string; entry: string }[] };
    worldbookBatches?: { backupId: string; entries: { world: string; entry: string }[] }[];
  };
}

export interface ChatThreads {
  free: ChatItem[];
  correct: ChatItem[];
  init: ChatItem[];
}
