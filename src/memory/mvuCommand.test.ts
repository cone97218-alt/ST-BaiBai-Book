import { describe, expect, it } from 'vitest';
import { checkPatchOpsApplied, ensureLodashSemicolons, extractPatchOps, normalizeMvuCommand, wrapUpdateBlock } from './mvuCommand';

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

describe('checkPatchOpsApplied: 逐条核对操作是否生效', () => {
  const before = { 资产: { 金币: 10 }, 世界: { 时间: '16:35' }, 孩子: { 好感: [5, '描述'] } };

  it('replace 与 delta(含 [数值, 描述] 形式)都生效时不报问题', () => {
    const after = { 资产: { 金币: 16 }, 世界: { 时间: '16:50' }, 孩子: { 好感: [6, '描述'] } };
    const ops = [
      { op: 'replace', path: '/世界/时间', value: '16:50' },
      { op: 'delta', path: '/资产/金币', value: 6 },
      { op: 'delta', path: '/孩子/好感', value: 1 },
    ];
    expect(checkPatchOpsApplied(before, after, ops)).toEqual([]);
  });

  it('delta 未变化 / 路径不存在 / replace 不一致 都能报出来', () => {
    const after = { 资产: { 金币: 10 }, 世界: { 时间: '16:50' } };
    const ops = [
      { op: 'delta', path: '/资产/金币', value: 6 },
      { op: 'delta', path: '/资产/银币', value: 2 },
      { op: 'replace', path: '/世界/时间', value: '17:00' },
    ];
    const bad = checkPatchOpsApplied(before, after, ops);
    expect(bad.map(b => b.path)).toEqual(['/资产/金币', '/资产/银币', '/世界/时间']);
    expect(bad[1].reason).toContain('不存在');
    expect(bad[2].reason).toContain('不一致');
  });

  it('extractPatchOps 只解析 <JSONPatch> 块,lodash 命令返回 null', () => {
    const ops = extractPatchOps(`<JSONPatch>${JSON.stringify([{ op: 'delta', path: '/a', value: 1 }])}</JSONPatch>`);
    expect(ops).toEqual([{ op: 'delta', path: '/a', value: 1 }]);
    expect(extractPatchOps("_.set('a', 1);")).toBeNull();
  });
});
