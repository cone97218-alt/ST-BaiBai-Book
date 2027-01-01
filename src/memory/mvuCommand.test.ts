import { describe, expect, it } from 'vitest';
import { ensureLodashSemicolons, normalizeMvuCommand, wrapUpdateBlock } from './mvuCommand';

const OPS = [
  { op: 'replace', path: '/位置_时间/当前地点', value: '滨海市外景' },
  { op: 'delta', path: '/全局状态/公司凝聚度', value: 1 },
];

describe('normalizeMvuCommand: 包装层兜底', () => {
  it('裸 JSON 补丁数组自动包 <JSONPatch>', () => {
    const out = normalizeMvuCommand(JSON.stringify(OPS));
    expect(out).toContain('<JSONPatch>');
    expect(out).toContain('</JSONPatch>');
    expect(JSON.parse(out.replace(/<\/?JSONPatch>/g, '').trim())).toEqual(OPS);
  });

  it('代码围栏包着的 JSON 补丁也能识别', () => {
    const out = normalizeMvuCommand('```json\n' + JSON.stringify(OPS, null, 2) + '\n```');
    expect(out.startsWith('<JSONPatch>')).toBe(true);
    expect(out).toContain('/位置_时间/当前地点');
  });

  it('前面带 <Analysis> 时只给补丁部分补标签,保留 Analysis', () => {
    const raw = `<Analysis>\n- 时间推进 5 分钟\n</Analysis>\n${JSON.stringify(OPS)}`;
    const out = normalizeMvuCommand(raw);
    expect(out).toContain('<Analysis>\n- 时间推进 5 分钟\n</Analysis>');
    expect(out).toContain('<JSONPatch>');
    expect(out).toContain('</JSONPatch>');
  });

  it('单个 op 对象也包成数组形式', () => {
    const out = normalizeMvuCommand(JSON.stringify({ op: 'replace', path: '/a/b', value: 1 }));
    expect(out).toContain('<JSONPatch>');
    expect(out).toContain('"op": "replace"');
  });

  it('已有 <JSONPatch> 标签时原样保留', () => {
    const raw = `<JSONPatch>\n${JSON.stringify(OPS)}\n</JSONPatch>`;
    expect(normalizeMvuCommand(raw)).toBe(raw);
  });

  it('<JSONPatch> 只开没闭时补闭合标签', () => {
    const raw = `<JSONPatch>\n${JSON.stringify(OPS)}`;
    const out = normalizeMvuCommand(raw);
    expect(out).toContain('</JSONPatch>');
    expect(out).toContain('/位置_时间/当前地点');
  });

  it('lodash 命令缺分号时补 ;,已有分号不动', () => {
    expect(ensureLodashSemicolons("_.set('a', 1)")).toBe("_.set('a', 1);");
    expect(ensureLodashSemicolons("_.set('a', 1);")).toBe("_.set('a', 1);");
    expect(ensureLodashSemicolons("_.set('a', 1)\n_.add('b', 2)")).toBe("_.set('a', 1);\n_.add('b', 2);");
    expect(ensureLodashSemicolons("_.set('a', 'x;y')")).toBe("_.set('a', 'x;y');");
  });

  it('剥掉外层 <UpdateVariable>;wrapUpdateBlock 再统一包回去', () => {
    const wrapped = `<UpdateVariable>\n<JSONPatch>\n${JSON.stringify(OPS)}\n</JSONPatch>\n</UpdateVariable>`;
    expect(normalizeMvuCommand(wrapped).startsWith('<JSONPatch>')).toBe(true);
    expect(wrapUpdateBlock(JSON.stringify(OPS))).toMatch(/^<UpdateVariable>\n<JSONPatch>/);
    expect(wrapUpdateBlock(JSON.stringify(OPS))).toMatch(/<\/JSONPatch>\n<\/UpdateVariable>$/);
    expect(wrapUpdateBlock('')).toBe('');
  });

  it('不是补丁的 JSON 或普通文字不强行包装', () => {
    expect(normalizeMvuCommand('{"a":1}')).toBe('{"a":1}');
    expect(normalizeMvuCommand('自然语言说明')).toBe('自然语言说明');
    expect(normalizeMvuCommand('')).toBe('');
  });
});
