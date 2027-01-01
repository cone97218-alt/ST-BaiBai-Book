<script setup lang="ts">
/**
 * 变量变化列表(纯展示):按顶层分组展示「路径 旧值 → 新值」,点行展开完整旧/新值。
 * 长文本/大对象单行省略,点击看全文;分组标题常驻,只折叠组内行。
 */
import { computed, ref } from 'vue';
import { isValueWithDesc, type VarChange, type VarDiffResult } from '@/memory/varDiff';

const props = defineProps<{
  result: VarDiffResult;
  /** 无变化时的提示文案 */
  emptyText?: string;
}>();

const expanded = ref<Record<number, boolean>>({});
const folded = ref<Record<string, boolean>>({});

const groups = computed(() => {
  const map = new Map<string, { idx: number; change: VarChange }[]>();
  props.result.changes.forEach((change, idx) => {
    const g = change.group || '其他';
    if (!map.has(g)) map.set(g, []);
    map.get(g)!.push({ idx, change });
  });
  return [...map.entries()].map(([name, items]) => ({ name, items }));
});

function toggleRow(idx: number): void {
  expanded.value = { ...expanded.value, [idx]: !expanded.value[idx] };
}
function toggleGroup(name: string): void {
  folded.value = { ...folded.value, [name]: !folded.value[name] };
}

/** 单行短展示:长文本/对象折叠成摘要,完整内容点行展开 */
function fmtShort(v: unknown): string {
  if (v === undefined) return '（无）';
  if (v === null) return 'null';
  if (typeof v === 'string') {
    const t = v.replace(/\s+/g, ' ').trim();
    return t.length > 80 ? `${t.slice(0, 80)}…` : t;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (isValueWithDesc(v)) return fmtShort((v as unknown[])[0]);
  if (Array.isArray(v)) return `[ ${v.length} 项 ]`;
  if (typeof v === 'object') return `{ ${Object.keys(v as object).length} 个字段 }`;
  return String(v);
}

/** 展开后的完整展示 */
function fmtFull(v: unknown): string {
  if (v === undefined) return '（无）';
  if (v === null) return 'null';
  if (typeof v === 'string') return v;
  if (isValueWithDesc(v)) return `${JSON.stringify((v as unknown[])[0])}\n描述: ${(v as unknown[])[1]}`;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function deltaText(c: VarChange): string {
  if (c.kind === 'add') return '新增';
  if (c.kind === 'remove') return '删除';
  if (typeof c.delta === 'number' && c.delta !== 0) return `${c.delta > 0 ? '+' : ''}${c.delta}`;
  return '';
}
function deltaClass(c: VarChange): string {
  if (c.kind === 'add') return 'is-add';
  if (c.kind === 'remove') return 'is-remove';
  if (typeof c.delta === 'number' && c.delta !== 0) return c.delta > 0 ? 'is-up' : 'is-down';
  return '';
}
</script>

<template>
  <div class="bbs-vd">
    <div v-if="!result.changes.length" class="bbs-vd-empty">{{ emptyText || '与上一楼相比没有变量变化' }}</div>
    <template v-else>
      <div class="bbs-vd-summary">
        <span class="bbs-vd-total">共 {{ result.summary.total }} 处变化</span>
        <span v-if="result.summary.modified" class="bbs-vd-chip is-set">修改 {{ result.summary.modified }}</span>
        <span v-if="result.summary.added" class="bbs-vd-chip is-add">新增 {{ result.summary.added }}</span>
        <span v-if="result.summary.removed" class="bbs-vd-chip is-remove">删除 {{ result.summary.removed }}</span>
        <span v-if="result.truncated" class="bbs-vd-chip is-warn">仅显示前 {{ result.changes.length }} 处</span>
      </div>

      <section v-for="g in groups" :key="g.name" class="bbs-vd-group">
        <button class="bbs-vd-group-head" type="button" :aria-expanded="!folded[g.name]" @click="toggleGroup(g.name)">
          <span class="bbs-vd-group-name">{{ g.name }}</span>
          <span class="bbs-vd-group-count">{{ g.items.length }}</span>
          <span class="bbs-vd-group-fold">{{ folded[g.name] ? '展开' : '收起' }}</span>
        </button>
        <div v-show="!folded[g.name]" class="bbs-vd-rows">
          <div
            v-for="it in g.items"
            :key="it.idx"
            class="bbs-vd-row"
            :class="['is-' + it.change.kind, { 'is-open': expanded[it.idx] }]"
          >
            <button class="bbs-vd-row-main" type="button" :aria-expanded="!!expanded[it.idx]" @click="toggleRow(it.idx)">
              <span class="bbs-vd-path" :title="it.change.path">{{ it.change.path }}</span>
              <span class="bbs-vd-flow">
                <template v-if="it.change.kind === 'add'">
                  <span class="bbs-vd-new">{{ fmtShort(it.change.after) }}</span>
                </template>
                <template v-else-if="it.change.kind === 'remove'">
                  <span class="bbs-vd-old">{{ fmtShort(it.change.before) }}</span>
                </template>
                <template v-else>
                  <span class="bbs-vd-old">{{ fmtShort(it.change.before) }}</span>
                  <span class="bbs-vd-arrow" aria-hidden="true">→</span>
                  <span class="bbs-vd-new">{{ fmtShort(it.change.after) }}</span>
                </template>
                <span v-if="deltaText(it.change)" class="bbs-vd-badge" :class="deltaClass(it.change)">{{ deltaText(it.change) }}</span>
              </span>
            </button>
            <div v-if="expanded[it.idx]" class="bbs-vd-detail">
              <div class="bbs-vd-detail-col">
                <span class="bbs-vd-detail-label">旧值</span>
                <pre class="bbs-vd-pre">{{ fmtFull(it.change.before) }}</pre>
              </div>
              <div class="bbs-vd-detail-col">
                <span class="bbs-vd-detail-label">新值</span>
                <pre class="bbs-vd-pre">{{ fmtFull(it.change.after) }}</pre>
              </div>
              <p v-if="it.change.note" class="bbs-vd-note">{{ it.change.note }}</p>
            </div>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.bbs-vd {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-family: var(--bbs-font-sans);
  color: var(--bbs-ink);
}
.bbs-vd-empty {
  margin: 0;
  padding: 10px 4px;
  font-size: 12.5px;
  color: var(--bbs-ink-muted);
}
.bbs-vd-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--bbs-ink-muted);
}
.bbs-vd-total {
  font-weight: 600;
  color: var(--bbs-ink);
}
.bbs-vd-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  background: var(--bbs-surface-2);
  color: var(--bbs-ink-muted);
}
.bbs-vd-chip.is-add {
  color: oklch(0.5 0.12 150);
  background: oklch(0.62 0.12 150 / 0.13);
}
.bbs-vd-chip.is-remove {
  color: var(--bbs-danger);
  background: color-mix(in oklab, var(--bbs-danger) 12%, transparent);
}
.bbs-vd-chip.is-warn {
  color: oklch(0.58 0.13 70);
  background: oklch(0.72 0.13 70 / 0.14);
}

.bbs-vd-group {
  border: 1px solid var(--bbs-line);
  border-radius: var(--bbs-radius-sm);
  background: var(--bbs-surface);
  overflow: hidden;
}
.bbs-vd-group-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-bottom: 1px solid var(--bbs-line);
  background: var(--bbs-surface-2);
  color: var(--bbs-ink);
  font-family: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.bbs-vd-group-name {
  font-weight: 600;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbs-vd-group-count {
  flex: none;
  font-size: 11px;
  color: var(--bbs-ink-muted);
}
.bbs-vd-group-fold {
  flex: none;
  margin-left: auto;
  font-size: 11px;
  color: var(--bbs-accent);
}
.bbs-vd-rows {
  display: flex;
  flex-direction: column;
}
.bbs-vd-row {
  border-bottom: 1px solid var(--bbs-line);
}
.bbs-vd-row:last-child {
  border-bottom: 0;
}
.bbs-vd-row-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease;
}
.bbs-vd-row-main:hover {
  background: var(--bbs-surface-2);
}
.bbs-vd-path {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--bbs-ink-soft);
  overflow-wrap: anywhere;
  line-height: 1.35;
}
.bbs-vd-flow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.4;
}
.bbs-vd-old,
.bbs-vd-new {
  min-width: 0;
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bbs-vd-old {
  color: var(--bbs-ink-muted);
  text-decoration: line-through;
  text-decoration-color: color-mix(in oklab, var(--bbs-ink-muted) 55%, transparent);
}
.bbs-vd-new {
  color: var(--bbs-ink);
  font-weight: 600;
}
.bbs-vd-arrow {
  flex: none;
  color: var(--bbs-ink-muted);
  font-size: 12px;
}
.bbs-vd-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10.5px;
  line-height: 1.6;
  font-weight: 600;
  background: var(--bbs-surface-2);
  color: var(--bbs-ink-muted);
}
.bbs-vd-badge.is-up,
.bbs-vd-badge.is-add {
  color: oklch(0.48 0.12 150);
  background: oklch(0.62 0.12 150 / 0.14);
}
.bbs-vd-badge.is-down,
.bbs-vd-badge.is-remove {
  color: var(--bbs-danger);
  background: color-mix(in oklab, var(--bbs-danger) 12%, transparent);
}

.bbs-vd-detail {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  padding: 2px 10px 10px;
  background: var(--bbs-surface-2);
}
.bbs-vd-detail-col {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.bbs-vd-detail-label {
  font-size: 10.5px;
  color: var(--bbs-ink-muted);
}
.bbs-vd-pre {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  padding: 6px 8px;
  border: 1px solid var(--bbs-line);
  border-radius: 6px;
  background: var(--bbs-surface);
  font-family: var(--bbs-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--bbs-ink);
}
.bbs-vd-note {
  grid-column: 1 / -1;
  margin: 0;
  font-size: 11px;
  color: var(--bbs-ink-muted);
}
@media (max-width: 560px) {
  .bbs-vd-detail {
    grid-template-columns: 1fr;
  }
  .bbs-vd-old,
  .bbs-vd-new {
    max-width: 40%;
  }
}
</style>
