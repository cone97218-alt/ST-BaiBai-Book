import { describe, expect, it } from 'vitest';
import { diffLines, renderDiffHtml } from './diff';

describe('diffLines', () => {
  it('标出删掉与新增的行,保留未变行', () => {
    const d = diffLines('第一行\n旧内容\n第三行', '第一行\n新内容\n第三行');
    expect(d).toEqual([
      { type: 'same', text: '第一行' },
      { type: 'del', text: '旧内容' },
      { type: 'add', text: '新内容' },
      { type: 'same', text: '第三行' },
    ]);
  });

  it('空旧内容时全部为新增', () => {
    const d = diffLines('', '第一行\n第二行');
    expect(d.every(x => x.type === 'add')).toBe(true);
  });

  it('渲染 HTML 会转义标签', () => {
    const html = renderDiffHtml('旧<b>', '新<i>');
    expect(html).toContain('bbs-diff-del');
    expect(html).toContain('bbs-diff-add');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });
});
