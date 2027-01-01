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

/* ============ 命令应用结果核对(诊断用) ============ */

export interface PatchOpCheck {
  op: string;
  path: string;
  reason: string;
}

function decodePointer(path: string): string[] {
  if (!path) return [];
  return path
    .replace(/^\//, '')
    .split('/')
    .map(s => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function getAtPointer(root: unknown, path: string): { exists: boolean; value: unknown } {
  const segs = decodePointer(path);
  let cur: unknown = root;
  for (const seg of segs) {
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return { exists: false, value: undefined };
      cur = cur[idx];
    } else if (cur && typeof cur === 'object') {
      const obj = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(obj, seg)) return { exists: false, value: undefined };
      cur = obj[seg];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: true, value: cur };
}

function unwrapNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (Array.isArray(v) && typeof v[0] === 'number' && Number.isFinite(v[0])) return v[0];
  return null;
}

function jsonEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => jsonEq(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    return ak.length === bk.length && ak.every(k => Object.prototype.hasOwnProperty.call(bo, k) && jsonEq(ao[k], bo[k]));
  }
  return false;
}

/** 从命令文本里取出所有 <JSONPatch> 块的操作列表;没有返回 null */
export function extractPatchOps(cmd: string): Record<string, unknown>[] | null {
  const blocks = [...String(cmd ?? '').matchAll(/<json_?patch\b[^>]*>([\s\S]*?)<\/json_?patch\s*>/gi)];
  if (!blocks.length) return null;
  const out: Record<string, unknown>[] = [];
  for (const b of blocks) {
    const ops = parsePatchJson(b[1]);
    if (ops) out.push(...(ops as Record<string, unknown>[]));
  }
  return out.length ? out : null;
}

/**
 * 逐条核对 JSONPatch 操作是否真的反映到 stat_data 上。
 * MVU 对无效操作(路径不存在、delta 作用在非数字上等)是逐条静默跳过的,返回没生效的项供诊断日志记录。
 */
export function checkPatchOpsApplied(
  beforeStat: Record<string, unknown>,
  afterStat: Record<string, unknown>,
  ops: unknown[],
): PatchOpCheck[] {
  const bad: PatchOpCheck[] = [];
  for (const raw of ops) {
    if (!isPatchOp(raw)) continue;
    const o = raw as Record<string, unknown>;
    const op = String(o.op).toLowerCase();
    const path = typeof o.path === 'string' ? o.path : typeof o.to === 'string' ? o.to : '';
    const before = getAtPointer(beforeStat, path);
    const after = getAtPointer(afterStat, path);
    if (op === 'replace') {
      if (!after.exists) bad.push({ op, path, reason: '替换后路径仍不存在' });
      else if (!jsonEq(after.value, o.value)) bad.push({ op, path, reason: '替换后的值与命令不一致' });
    } else if (op === 'delta') {
      if (!before.exists) {
        bad.push({ op, path, reason: '路径在本轮之前不存在(MVU 的 delta 要求路径已存在)' });
      } else {
        const b = unwrapNum(before.value);
        const a = unwrapNum(after.value);
        const d = Number(o.value);
        if (b === null) {
          // 日期字符串 delta:前后都是字符串且已变化,视为生效
          const dateChanged = typeof before.value === 'string' && typeof after.value === 'string' && before.value !== after.value;
          if (!dateChanged) bad.push({ op, path, reason: '当前值不是数字(MVU 的 delta 无法作用)' });
        } else if (a === null || Math.abs(a - b - d) > 1e-6) {
          bad.push({ op, path, reason: `数值没有按 delta 变化(前 ${b}，后 ${a}，期望 +${d})` });
        }
      }
    } else if (op === 'insert' || op === 'add') {
      if (!after.exists) bad.push({ op, path, reason: '插入后路径仍不存在' });
    } else if (op === 'remove') {
      if (after.exists) bad.push({ op, path, reason: '删除后路径仍存在' });
    }
  }
  return bad;
}
