import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('渲染标题、粗体、行内代码与列表', () => {
    const html = renderMarkdown('## 标题\n\n这是 **粗体** 和 `code`\n\n- 一\n- 二');
    expect(html).toContain('<h2>标题</h2>');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<ul><li>一</li><li>二</li></ul>');
  });

  it('渲染代码块并转义 HTML', () => {
    const html = renderMarkdown('```js\nconst a = "<b>";\n```');
    expect(html).toContain('<pre><code>const a = &quot;&lt;b&gt;&quot;;</code></pre>');
  });

  it('转义普通文本里的 HTML,不执行', () => {
    const html = renderMarkdown('<script>alert(1)</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('渲染链接与表格', () => {
    const html = renderMarkdown('[官网](https://example.com)\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |');
    expect(html).toContain('<a href="https://example.com"');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>列</th>');
    expect(html).toContain('<td>a</td>');
  });

  it('单换行变 br', () => {
    expect(renderMarkdown('第一行\n第二行')).toContain('第一行<br>第二行');
  });
});
