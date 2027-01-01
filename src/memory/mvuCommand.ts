/**
 * MVU 变量命令规范化(纯函数,无宿主依赖)。
 *
 * 只修「包装层」,不改语义:
 *  - 外层 `<UpdateVariable>...</UpdateVariable>` 可缺可多,统一由 wrapUpdateBlock 补/换;
 *  - 裸 JSON 补丁(数组 / 单个 op 对象 / ```json 围栏 / 前面带 <Analysis>)→ 自动包成 `<JSONPatch>...</JSONPatch>`;
 *  - `<JSONPatch>` 只开没闭且内容可解析 → 补闭合标签;
 *  - lodash 命令 `_.set(...)` 缺末尾 `;` → 自动补(标准 MVU 要求 `_.xxx(...);` 才生效);
 *  - 已有合法结构(`<JSONPatch>` 标签或 `_.xxx(...)` 命令)时不做改写;
 *  - 认不出来(语法坏掉、自然语言、语义错误)就原样返回,不猜。
 */

const UPDATE_WRAP_RE = /^\s*<(UpdateVariable|VariableUpdate|update)\b[^>]*>([\s\S]*?)<\/\1\s*>\s*$/i;
const ANALYSIS_RE = /<Analysis\b[^>]*>[\s\S]*?<\/Analysis\s*>/i;
const JSON_PATCH_OPEN_RE = /<json_?patch\b[^>]*>/i;
const JSON_PATCH_CLOSE_RE = /<\/json_?patch\s*>/i;
const LODASH_CALL_RE = /_\.(?:set|insert|assign|remove|unset|delete|add|move)\s*\(/;
const PATCH_OPS = new Set(['replace', 'delta', 'insert', 'add', 'remove', 'move']);

function stripFences(s: string): string {
  return s
    .replace(/^\s*```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, '')
    .replace(/\r?\n?\s*```\s*$/, '')
    .trim();
}

function isPatchOp(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.op === 'string' &&
    PATCH_OPS.has(o.op.toLowerCase()) &&
    (typeof o.path === 'string' || typeof o.to === 'string')
  );
}

/** 把一段文本解析成 JSON Patch 操作数组;不是补丁返回 null */
function parsePatchJson(text: string): unknown[] | null {
  const t = stripFences(text);
  if (!t) return null;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  let val = tryParse(t);
  if (val === undefined) {
    // 容忍前后夹了说明文字:取第一个 [ / { 到最后一个 ] / }
    const start = t.search(/[[{]/);
    const end = Math.max(t.lastIndexOf(']'), t.lastIndexOf('}'));
    if (start >= 0 && end > start) val = tryParse(t.slice(start, end + 1));
  }
  if (val === undefined || val === null) return null;
  const arr = Array.isArray(val) ? val : [val];
  if (!arr.length || !arr.every(isPatchOp)) return null;
  return arr;
}

function formatPatchBlock(ops: unknown[]): string {
  return `<JSONPatch>\n${JSON.stringify(ops, null, 2)}\n</JSONPatch>`;
}

/** 从 openIdx 处的 '(' 开始找配对 ')' (跳过字符串与注释) */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 1;
  for (let i = openIdx + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === q) break;
        i++;
      }
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 给缺少末尾分号的 lodash 命令补上 `;`(MVU 要求 `_.set(...);` 才生效) */
export function ensureLodashSemicolons(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close < 0 ? n : close + 2;
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === q) {
          j++;
          break;
        }
        j++;
      }
      out += text.slice(i, j);
      i = j;
      continue;
    }
    if (c === '_' && text[i + 1] === '.') {
      const m = /^_\.(?:set|insert|assign|remove|unset|delete|add|move)\s*\(/.exec(text.slice(i, i + 40));
      if (m) {
        const openIdx = i + m[0].length - 1;
        const closeIdx = findMatchingParen(text, openIdx);
        if (closeIdx > 0) {
          out += text.slice(i, closeIdx + 1);
          // 看右括号后(允许行内空白)是否已有分号
          let k = closeIdx + 1;
          while (k < n && (text[k] === ' ' || text[k] === '\t')) k++;
          const next = text[k];
          const needSemi = next === undefined || next === '\n' || next === '\r' || text.startsWith('//', k) || next === '<';
          if (needSemi) out += ';';
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * 规范化 MVU 变量命令(不含外层 `<UpdateVariable>` 包裹,返回命令本体)。
 * 认不出结构时原样返回(已剥掉外层包裹与代码围栏)。
 */
export function normalizeMvuCommand(raw: string): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let inner = text;
  const wrap = text.match(UPDATE_WRAP_RE);
  if (wrap) inner = wrap[2].trim();
  inner = stripFences(inner);
  if (!inner) return '';

  // 1) 已有 JSONPatch 标签:只修「只开没闭」与缺分号的 lodash 命令
  const open = JSON_PATCH_OPEN_RE.exec(inner);
  if (open) {
    if (!JSON_PATCH_CLOSE_RE.test(inner)) {
      const after = inner.slice((open.index ?? 0) + open[0].length);
      const ops = parsePatchJson(after);
      if (ops) {
        const prefix = inner.slice(0, open.index ?? 0).trim();
        const fixed = formatPatchBlock(ops);
        inner = prefix ? `${prefix}\n${fixed}` : fixed;
      }
    }
    return LODASH_CALL_RE.test(inner) ? ensureLodashSemicolons(inner) : inner;
  }

  // 2) 已有 lodash 命令:只补分号
  if (LODASH_CALL_RE.test(inner)) return ensureLodashSemicolons(inner);

  // 3) 裸 JSON 补丁(可能前面带 <Analysis>):补 <JSONPatch> 标签
  const analysisMatch = inner.match(ANALYSIS_RE);
  const analysis = analysisMatch ? analysisMatch[0].trim() : '';
  const rest = (analysisMatch ? inner.replace(analysisMatch[0], '') : inner).trim();
  const ops = parsePatchJson(rest);
  if (!ops) return inner;
  const patch = formatPatchBlock(ops);
  return analysis ? `${analysis}\n${patch}` : patch;
}

/** 规范成卡引擎写回正文用的 `<UpdateVariable>...</UpdateVariable>` 块;空命令返回空串 */
export function wrapUpdateBlock(raw: string): string {
  const inner = normalizeMvuCommand(raw);
  return inner ? `<UpdateVariable>\n${inner}\n</UpdateVariable>` : '';
}
