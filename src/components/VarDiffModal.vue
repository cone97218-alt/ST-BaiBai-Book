<script setup lang="ts">
/**
 * 全局「变量变化」弹窗:按楼层展示 stat_data 前后对比(diff 相邻两份有变量的楼层)。
 * 数据按需实时读取(标准 MVU 走 window.Mvu,卡引擎走酒馆助手消息变量),不额外落盘。
 */
import { computed } from 'vue';
import Icon from '@/components/Icon.vue';
import ModalMask from '@/components/ModalMask.vue';
import VarDiffList from '@/components/VarDiffList.vue';
import { closeVarDiff, varDiffState } from '@/state/ui';
import { getFloorVarChanges, type FloorVarDiff } from '@/memory/mvuSync';

const diffs = computed<FloorVarDiff[]>(() => {
  if (!varDiffState.open) return [];
  return varDiffState.floors.map(f => getFloorVarChanges(f));
});
</script>

<template>
  <ModalMask :open="varDiffState.open" @close="closeVarDiff">
    <div class="bbs-modal bbs-vardiff-modal" role="dialog" aria-modal="true" :aria-label="varDiffState.title || '变量变化'">
      <header class="bbs-modal-head">
        <span class="bbs-modal-title">{{ varDiffState.title || '变量变化' }}</span>
        <button class="bbs-item-act" type="button" title="关闭" @click="closeVarDiff"><Icon name="close" /></button>
      </header>
      <div class="bbs-vardiff-body">
        <section v-for="d in diffs" :key="d.floor" class="bbs-vardiff-floor">
          <header class="bbs-vardiff-floor-head">
            <span class="bbs-vardiff-floor-title">第 {{ d.floor }} 楼</span>
            <span class="bbs-vardiff-floor-sub">{{ d.baseFloor === null ? '对比：初始（此前没有变量数据）' : `对比第 ${d.baseFloor} 楼` }}</span>
          </header>
          <VarDiffList v-if="d.result" :result="d.result" />
          <p v-else class="bbs-vd-empty">这一楼没有 MVU 变量数据（可能还没初始化 stat_data，或该楼未启用 MVU）。</p>
        </section>
      </div>
    </div>
  </ModalMask>
</template>

<style scoped>
.bbs-vardiff-modal {
  width: min(720px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
}
.bbs-vardiff-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-right: 2px;
}
.bbs-vardiff-floor {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bbs-vardiff-floor-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.bbs-vardiff-floor-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--bbs-ink);
}
.bbs-vardiff-floor-sub {
  font-size: 11.5px;
  color: var(--bbs-ink-muted);
}
</style>
