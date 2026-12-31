<script setup lang="ts">
/** 插件自绘开关(替代浏览器原生 checkbox) */
defineProps<{
  modelValue: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();
</script>

<template>
  <button
    type="button"
    role="switch"
    class="bbs-switch"
    :class="{ 'is-on': modelValue }"
    :aria-checked="modelValue"
    :aria-label="ariaLabel"
    :disabled="disabled"
    @click="emit('update:modelValue', !modelValue)"
  >
    <span class="bbs-switch-knob"></span>
  </button>
</template>

<style scoped>
.bbs-switch {
  position: relative;
  flex: none;
  width: 40px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--bbs-line-strong);
  border-radius: 999px;
  background: var(--bbs-surface-2);
  cursor: pointer;
  transition:
    background var(--bbs-dur) var(--bbs-ease),
    border-color var(--bbs-dur) var(--bbs-ease);
}
.bbs-switch.is-on {
  background: var(--bbs-accent);
  border-color: var(--bbs-accent);
}
.bbs-switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--bbs-surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform var(--bbs-dur) var(--bbs-ease);
}
.bbs-switch.is-on .bbs-switch-knob {
  transform: translateX(18px);
  background: var(--bbs-accent-ink);
}
.bbs-switch:disabled {
  opacity: 0.45;
  cursor: default;
}
.bbs-switch:focus-visible {
  outline: 2px solid var(--bbs-accent);
  outline-offset: 2px;
}
</style>
