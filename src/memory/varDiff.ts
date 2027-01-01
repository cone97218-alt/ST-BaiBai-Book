/**
 * 变量变化对比(纯函数):对比相邻两楼的 MVU stat_data,输出叶子级「旧值 → 新值」列表。
 * 兼容:
 *  - 数字 / 字符串 / 布尔 / null;
 *  - MVU 的 [值, 描述] 形式(ValueWithDescription):只比第一项,描述变化不刷屏;
 *  - 对象递归下钻;数组按「关键字段匹配(姓名/名称/人物/…),没有关键字段再按索引」比较;
 *  - 长文本/大对象只保留原值,由界面负责截断与展开;
 *  - 变化过多时截断(默认最多 400 条),并标记 truncated。
 */

export type VarChangeKind = 'set' | 'add' | 'remove';

export interface VarChange {
  /** 可读路径:资产.金币 / 在职员工[0].当前楼层 / 世界.交集[人物=萝拉].互动 */
  path: string;
  /** 顶层分组(路径第一段) */
  group: string;
  kind: VarChangeKind;
  before?: unknown;
  after?: unknown;
  /** 数值变化量(新旧都是数字时) */
  delta?: number;
  /** 附加说明(如数组增删) */
  note?: string;
}

export interface VarDiffResult {
  changes: VarChange[];
  truncated: boolean;
  summary: { total: number; added: number; removed: number; modified: number };
}

const MAX_CHANGES = 400;

/** 数组元素优先尝试的「稳定关键字段」 */
const KEY_CANDIDATES = ['姓名', '名称', '人物', '名字', '项目', '标题', '标题名', '分类', 'name', 'id', 'title', 'key'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** MVU 的 [值, 描述] 形式 */
export function isValueWithDesc(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[1] === 'string' &&
    v[0] !== null &&
    typeof v[0] !== 'object'
  );
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    return ak.length === bk.length && ak.every(k => Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]));
  }
  return false;
}

function joinPath(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

function topGroup(path: string): string {
  const m = /^[^.[]+/.exec(path);
  return m ? m[0] : path;
}

/** 为一对对象数组找稳定匹配键:双方每个元素都有该键、各自数组内唯一、且是原始值 */
function findArrayKey(a: unknown[], b: unknown[]): string | null {
  if (!a.every(isPlainObject) || !b.every(isPlainObject)) return null;
  const tryKey = (k: string): boolean => {
    const check = (arr: unknown[]): boolean => {
      const seen = new Set<string>();
      for (const item of arr) {
        const obj = item as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
        const v = obj[k];
        if (v === null || typeof v === 'object') return false;
        const s = `${typeof v}:${String(v)}`;
        if (seen.has(s)) return false;
        seen.add(s);
      }
      return seen.size > 0;
    };
    return check(a) && check(b);
  };
  for (const k of KEY_CANDIDATES) {
    if (tryKey(k)) return k;
  }
  return null;
}

class DiffCollector {
  changes: VarChange[] = [];
  truncated = false;

  push(c: VarChange): void {
    if (this.changes.length >= MAX_CHANGES) {
      this.truncated = true;
      return;
    }
    this.changes.push(c);
  }
}

function walk(before: unknown, after: unknown, path: string, col: DiffCollector): void {
  if (col.truncated) return;
  // [值, 描述] 形式:只比第一项(描述字段变了不算数值变化,避免刷屏)
  if (isValueWithDesc(before) && isValueWithDesc(after)) {
    const b0 = (before as unknown[])[0];
    const a0 = (after as unknown[])[0];
    if (!same(b0, a0)) {
      const numB = typeof b0 === 'number' ? b0 : null;
      const numA = typeof a0 === 'number' ? a0 : null;
      col.push({
        path,
        group: topGroup(path),
        kind: 'set',
        before: b0,
        after: a0,
        ...(numB !== null && numA !== null ? { delta: numA - numB } : {}),
      });
    }
    return;
  }
  if (same(before, after)) return;

  if (Array.isArray(before) && Array.isArray(after)) {
    walkArray(before, after, path, col);
    return;
  }
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of keys) {
      if (col.truncated) return;
      const hasB = Object.prototype.hasOwnProperty.call(before, k);
      const hasA = Object.prototype.hasOwnProperty.call(after, k);
      const p = joinPath(path, k);
      if (hasB && !hasA) {
        col.push({ path: p, group: topGroup(p), kind: 'remove', before: before[k] });
      } else if (!hasB && hasA) {
        col.push({ path: p, group: topGroup(p), kind: 'add', after: after[k] });
      } else {
        walk(before[k], after[k], p, col);
      }
    }
    return;
  }

  // 原始值 / 类型变化 / 对象与数组互变
  const numB = typeof before === 'number' ? before : null;
  const numA = typeof after === 'number' ? after : null;
  col.push({
    path: path || '(根)',
    group: topGroup(path || '(根)'),
    kind: 'set',
    before,
    after,
    ...(numB !== null && numA !== null ? { delta: numA - numB } : {}),
  });
}

function walkArray(before: unknown[], after: unknown[], path: string, col: DiffCollector): void {
  // 原始值数组(字符串/数字等):整组替换,一条记录更清爽
  const allPrimitive = [...before, ...after].every(v => v === null || typeof v !== 'object');
  if (allPrimitive) {
    col.push({ path, group: topGroup(path), kind: 'set', before, after });
    return;
  }
  const key = findArrayKey(before, after);
  if (key) {
    const mapB = new Map<string, unknown>();
    const mapA = new Map<string, unknown>();
    for (const item of before) mapB.set(String((item as Record<string, unknown>)[key]), item);
    for (const item of after) mapA.set(String((item as Record<string, unknown>)[key]), item);
    for (const [k, item] of mapB) {
      const p = `${path}[${key}=${k}]`;
      if (!mapA.has(k)) col.push({ path: p, group: topGroup(path), kind: 'remove', before: item, note: '数组项删除' });
      else walk(item, mapA.get(k), p, col);
    }
    for (const [k, item] of mapA) {
      if (!mapB.has(k)) col.push({ path: `${path}[${key}=${k}]`, group: topGroup(path), kind: 'add', after: item, note: '数组项新增' });
    }
    return;
  }
  // 无稳定关键字段:按索引比较
  const n = Math.max(before.length, after.length);
  for (let i = 0; i < n; i++) {
    if (col.truncated) return;
    const p = `${path}[${i}]`;
    if (i >= after.length) col.push({ path: p, group: topGroup(path), kind: 'remove', before: before[i], note: '数组项删除' });
    else if (i >= before.length) col.push({ path: p, group: topGroup(path), kind: 'add', after: after[i], note: '数组项新增' });
    else walk(before[i], after[i], p, col);
  }
}

/** 对比两份 stat_data;任一不是对象时返回空结果 */
export function diffStatData(before: unknown, after: unknown): VarDiffResult {
  const col = new DiffCollector();
  const b = isPlainObject(before) ? before : {};
  const a = isPlainObject(after) ? after : {};
  walk(b, a, '', col);
  const summary = { total: col.changes.length, added: 0, removed: 0, modified: 0 };
  for (const c of col.changes) {
    if (c.kind === 'add') summary.added += 1;
    else if (c.kind === 'remove') summary.removed += 1;
    else summary.modified += 1;
  }
  return { changes: col.changes, truncated: col.truncated, summary };
}
