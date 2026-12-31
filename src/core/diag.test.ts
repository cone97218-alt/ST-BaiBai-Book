import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearDiagLog, diagError, diagInfo, diagWarn, formatDiagLog, getDiagEntries, recentDiagText, registerDiagEnvProvider } from './diag';

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

beforeEach(() => {
  (globalThis as unknown as { localStorage?: unknown }).localStorage = makeStorage();
  clearDiagLog();
});

afterEach(() => {
  clearDiagLog();
  delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
});

describe('诊断日志', () => {
  it('记录 info/warn/error,并可按级别取最近文本', () => {
    diagInfo('mvu', '卡引擎写回正文:第 3 楼');
    diagWarn('mvu', '重放跳过: 未检测到标准 MVU');
    diagError('summary', '第 3 楼摘要失败: AI空回');

    const all = getDiagEntries();
    expect(all).toHaveLength(3);
    expect(all.map(e => e.level)).toEqual(['info', 'warn', 'error']);
    expect(all[2].detail).toBeUndefined();

    const warnOnly = recentDiagText(10, 'warn');
    expect(warnOnly).toContain('[WRN]');
    expect(warnOnly).toContain('[ERR]');
    expect(warnOnly).not.toContain('卡引擎写回正文');
  });

  it('报告包含环境提供者信息、条数与明细;detail 过长会截断', () => {
    registerDiagEnvProvider(() => ['版本: 9.9.9', '引擎检测: 卡引擎']);
    diagInfo('mvu', '写回', 'x'.repeat(2500));
    const report = formatDiagLog();
    expect(report).toContain('柏宝书诊断日志');
    expect(report).toContain('版本: 9.9.9');
    expect(report).toContain('引擎检测: 卡引擎');
    expect(report).toContain('日志条数: 1');
    expect(report).toContain('已截断');
  });

  it('清空后为空,并移除持久化内容', () => {
    diagInfo('a', '1');
    clearDiagLog();
    expect(getDiagEntries()).toHaveLength(0);
    expect(formatDiagLog()).toContain('(暂无日志)');
    expect(localStorage.getItem('bbs.diag.log.v1')).toBeNull();
  });
});
