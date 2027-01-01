import { describe, expect, it } from 'vitest';
import { diffStatData, isValueWithDesc } from './varDiff';

describe('diffStatData: 变量前后对比', () => {
  it('数字/字符串变化带 delta 与可读路径', () => {
    const before = { 资产: { 金币: 10 }, 世界: { 时间: '16:35', 位置: '路上' } };
    const after = { 资产: { 金币: 16 }, 世界: { 时间: '16:50', 位置: '路上' } };
    const r = diffStatData(before, after);
    expect(r.summary).toMatchObject({ total: 2, modified: 2, added: 0, removed: 0 });
    const coin = r.changes.find(c => c.path === '资产.金币')!;
    expect(coin).toMatchObject({ kind: 'set', before: 10, after: 16, delta: 6, group: '资产' });
    expect(r.changes.find(c => c.path === '世界.时间')).toMatchObject({ before: '16:35', after: '16:50' });
    expect(r.changes.some(c => c.path.includes('位置'))).toBe(false);
  });

  it('对象新增/删除字段、数组下标路径', () => {
    const before = { 世界: { a: 1 }, 孩子: { 心情: '低落' }, 列表: [1, 2] };
    const after = { 世界: { a: 1, b: 2 }, 孩子: { 心情: '高兴' }, 列表: [1, 3, 4] };
    const r = diffStatData(before, after);
    expect(r.changes.find(c => c.path === '世界.b')).toMatchObject({ kind: 'add', after: 2 });
    expect(r.changes.find(c => c.path === '孩子.心情')).toMatchObject({ kind: 'set', before: '低落', after: '高兴' });
    // 原始值数组整组替换成一条
    expect(r.changes.find(c => c.path === '列表')).toMatchObject({ kind: 'set', before: [1, 2], after: [1, 3, 4] });
  });

  it('MVU 的 [值, 描述] 只比第一项,描述变化不刷屏', () => {
    expect(isValueWithDesc([53, '公司凝聚度'])).toBe(true);
    const before = { 全局: { 凝聚度: [52, '描述'], 称号: ['甲', '旧说明'] } };
    const after = { 全局: { 凝聚度: [53, '描述'], 称号: ['甲', '新说明'] } };
    const r = diffStatData(before, after);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ path: '全局.凝聚度', before: 52, after: 53, delta: 1 });
  });

  it('对象数组按关键字段匹配:新增项、字段变化都不受下标位移影响', () => {
    const before = { 世界: { 交集: [{ 人物: '玛尔塔', 互动: '交谈' }, { 人物: '西奥多', 互动: '结识' }] } };
    const after = {
      世界: {
        交集: [
          { 人物: '萝拉', 互动: '交谈' },
          { 人物: '玛尔塔', 互动: '深谈' },
          { 人物: '西奥多', 互动: '结识' },
        ],
      },
    };
    const r = diffStatData(before, after);
    const paths = r.changes.map(c => c.path).sort();
    expect(paths).toEqual(['世界.交集[人物=玛尔塔].互动', '世界.交集[人物=萝拉]'].sort());
    expect(r.changes.find(c => c.path.includes('萝拉'))).toMatchObject({ kind: 'add', note: '数组项新增' });
    expect(r.changes.find(c => c.path.includes('玛尔塔'))).toMatchObject({ before: '交谈', after: '深谈' });
  });

  it('对象数组没有关键字段时按索引比较;删除项标 remove', () => {
    const before = { 背包: [{ x: 1 }, { x: 2 }] };
    const after = { 背包: [{ x: 1 }] };
    const r = diffStatData(before, after);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ path: '背包[1]', kind: 'remove', before: { x: 2 } });
  });

  it('类型变化(数字变对象)按 set 处理;无变化返回空', () => {
    const r = diffStatData({ a: 1 }, { a: { v: 2 } });
    expect(r.changes).toEqual([{ path: 'a', group: 'a', kind: 'set', before: 1, after: { v: 2 } }]);
    expect(diffStatData({ a: 1 }, { a: 1 }).changes).toEqual([]);
    expect(diffStatData(null, undefined).changes).toEqual([]);
  });
});
