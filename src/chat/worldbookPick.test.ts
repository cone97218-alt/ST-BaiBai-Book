import { describe, expect, it } from 'vitest';
import { extractWorldbookPick, stripWorldbookPickForStreaming } from './worldbookPick';

describe('extractWorldbookPick', () => {
  it('解析选择块并从正文移除', () => {
    const raw = '好的,已看完。\n<WorldbookPick>\n{"keep":["书A::条目1","书B::条目2"],"reason":"只用到这两条"}\n</WorldbookPick>';
    const r = extractWorldbookPick(raw);
    expect(r.clean).toBe('好的,已看完。');
    expect(r.keep).toEqual(['书A::条目1', '书B::条目2']);
    expect(r.reason).toBe('只用到这两条');
  });

  it('支持恢复全部与中文键', () => {
    expect(extractWorldbookPick('<WorldbookPick>{"保留":"all","理由":"恢复全部"}</WorldbookPick>')).toMatchObject({
      keep: 'all',
      reason: '恢复全部',
    });
  });

  it('没有块或 JSON 非法时忽略', () => {
    expect(extractWorldbookPick('普通回复').keep).toBeNull();
    expect(extractWorldbookPick('<WorldbookPick>{bad}</WorldbookPick>').keep).toBeNull();
  });

  it('流式时隐藏未闭合的选择块', () => {
    expect(stripWorldbookPickForStreaming('正文<WorldbookPick>{"keep":')).toBe('正文');
    expect(stripWorldbookPickForStreaming('正文<WorldbookPick>{"keep":["a"]}</WorldbookPick>后')).toBe('正文后');
  });
});
