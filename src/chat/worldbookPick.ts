/**
 * AI 建议本会话世界书范围:模型在回复末尾附加 <WorldbookPick>{...}</WorldbookPick> 块,
 * 程序解析后应用到当前会话(不额外发请求);流式显示时把块隐藏。
 */

export interface WorldbookPickResult {
  /** 去掉选择块后的正文 */
  clean: string;
  /** 保留的条目键(世界书::条目名);'all' 表示恢复全部;null 表示没有建议 */
  keep: string[] | 'all' | null;
  reason: string;
}

const BLOCK_RE = /<WorldbookPick>([\s\S]*?)<\/WorldbookPick>/i;

export function extractWorldbookPick(text: string): WorldbookPickResult {
  const raw = String(text ?? '');
  const m = BLOCK_RE.exec(raw);
  if (!m) return { clean: raw.trim(), keep: null, reason: '' };
  const clean = raw.replace(BLOCK_RE, '').trim();
  let obj: unknown = null;
  try {
    obj = JSON.parse(m[1].trim());
  } catch {
    obj = null;
  }
  if (!obj || typeof obj !== 'object') return { clean, keep: null, reason: '' };
  const r = obj as Record<string, unknown>;
  const reason = typeof r['理由'] === 'string' ? r['理由'].trim() : typeof r.reason === 'string' ? r.reason.trim() : '';
  const rawKeep = r['保留'] ?? r['keep'] ?? r['条目'] ?? r['entries'];
  if (rawKeep === 'all' || rawKeep === '全部' || rawKeep === '*') return { clean, keep: 'all', reason };
  if (!Array.isArray(rawKeep)) return { clean, keep: null, reason };
  const keys = [...new Set(rawKeep.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()))];
  return { clean, keep: keys.length ? keys : null, reason };
}

/** 流式显示时隐藏尚未闭合或已闭合的 <WorldbookPick> 块 */
export function stripWorldbookPickForStreaming(text: string): string {
  return String(text ?? '')
    .replace(/<WorldbookPick>[\s\S]*?<\/WorldbookPick>/gi, '')
    .replace(/<WorldbookPick>[\s\S]*$/i, '')
    .replace(/<WorldbookPick$/i, '')
    .trim();
}
