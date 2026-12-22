<template>
  <button class="task-center-button tw:inline-flex tw:items-center tw:justify-center tw:gap-s-2 tw:rounded-md tw:text-primary tw:cursor-pointer"
    data-spring-button type="button" aria-haspopup="dialog" :aria-label="activeCount ? t('activeTasks', { count: activeCount }) : t('tasks')" @click="opened = true">
    <span class="task-center-content" data-press-content :data-completing="completing || undefined"
      @animationend.self="completing = false" @animationcancel.self="completing = false">
      <ArchiveIcon name="queue" /><span class="task-center-label">{{ t('tasks') }}</span><strong v-if="activeCount"><StudioRollingNumber :value="activeCount > 99 ? 99 : activeCount" :suffix="activeCount > 99 ? '+' : ''" :bounce-key="badgeBounce" /></strong>
    </span>
  </button>
</template>
<script setup lang="ts">
import { ref, watch } from 'vue'
import { shellText as t } from '@/i18n/shell'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import { useTaskCenter } from '@/composables/useTaskCenter'
import { prefersReducedMotion } from '@/utils/motionPreference'

const { opened, activeCount } = useTaskCenter()
const completing = ref(false)
const badgeBounce = ref(0)
watch(activeCount, (next, prev) => {
  if (typeof prev !== 'number' || next >= prev || document.hidden || prefersReducedMotion()) return
  if (next > 0) badgeBounce.value += 1
  else {
    completing.value = false
    requestAnimationFrame(() => { completing.value = true })
  }
})
</script>
<style scoped>
@reference "../../assets/css/tailwind.css";
.task-center-button { min-height:var(--control-height); padding:var(--s-2) var(--s-3); border:1px solid var(--border-soft); background:var(--bg-surface); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.task-center-content { display:inline-flex; align-items:center; gap:var(--s-2); }
.task-center-content > .archive-icon { width:16px; height:16px; }
.task-center-button strong { @apply tw:text-accent; font-variant-numeric: tabular-nums; }
@media (hover:hover) and (pointer:fine) {
  .task-center-button:hover { background:transparent; border-color:var(--border-strong); color:var(--text-primary); }
}
</style>
