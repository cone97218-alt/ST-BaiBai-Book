/**
 * 世界书改写/命令覆盖用的行级对比。
 * 输出可安全放进 v-html 的 HTML;红色为删掉的原内容,绿色为新增/改写后的内容。
 */

export interface DiffLine {
  type: 'same' | 'add' | 'del';
  text: string;
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const norm = (v: string) => (v === '' ? [] : v.replace(/\r\n?/g, '\n').split('\n'));
  const a = norm(String(oldText ?? ''));
  const b = norm(String(newText ?? ''));
  if (!a.length && !b.length) return [];
  // 行数过大时退化为整段替换,避免矩阵过大
  if (a.length > 400 || b.length > 400) {
    return [...a.map(text => ({ type: 'del' as const, text })), ...b.map(text => ({ type: 'add' as const, text }))];
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i++;
    } else {
      out.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}

export function renderDiffHtml(oldText: string, newText: string): string {
  const lines = diffLines(oldText, newText);
  if (!lines.length) return '<div class="bbs-diff-line bbs-diff-same">(空)</div>';
  return lines
    .map(l => {
      const prefix = l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  ';
      return `<div class="bbs-diff-line bbs-diff-${l.type}">${escapeHtml(prefix + l.text)}</div>`;
    })
    .join('');
}
