<script setup lang="ts">
import { onboardingText as t } from '@/i18n/onboarding'
import { ref } from 'vue'
import type { MediaPacksTask } from '@/api/resourceApi'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { formatPackBytes, formatPackSpeed } from '@/composables/useMediaPacks'

defineProps<{
  task: MediaPacksTask | null
  pauseAction: { disabled: boolean; phase: 'pausing' | 'requestingPause' | 'checkingTask' | 'pause' }
  activePackLabel: string
  progressValue: number | undefined
  progressId: string
}>()

defineEmits<{
  background: []
  cancel: []
}>()

const backgroundButton = ref<HTMLButtonElement | null>(null)

defineExpose({
  focusBackgroundButton() {
    backgroundButton.value?.focus({ preventScroll: true })
  },
})
</script>

<template>
  <div class="media-onboarding-progress">
    <div class="media-progress-head">
      <div role="status" aria-live="polite" aria-atomic="true">
        <strong>{{ activePackLabel }} · <span v-if="task?.message" lang="zh-CN">{{ task.message }}</span><template v-else>{{ t('processing') }}</template></strong>
        <span v-if="task?.mirrorLabel">{{ task.mirrorLabel }}</span>
      </div>
      <span v-if="progressValue !== undefined" class="media-progress-pct">{{ progressValue }}%</span>
    </div>

    <progress
      :id="progressId"
      class="media-native-progress"
      max="100"
      :value="progressValue"
      :aria-label="t('progress', { pack: activePackLabel })"
    />

    <div v-if="task" class="media-progress-meta">
      <span v-if="task.phase === 'extracting' && task.filesTotal > 0">
        {{ t('extracting', { done: task.filesDone, total: task.filesTotal }) }}
      </span>
      <span v-else-if="task.total > 0">
        {{ formatPackBytes(task.bytes) }} / {{ formatPackBytes(task.total) }}
      </span>
      <span v-else>{{ t('preparing') }}</span>
      <span v-if="task.speedBps > 0" class="media-progress-speed">{{ formatPackSpeed(task.speedBps) }}</span>
    </div>

    <div class="media-progress-actions">
      <button ref="backgroundButton" class="btn btn-primary" type="button" @click="$emit('background')">{{ t('background') }}</button>
      <button :key="task?.id" class="btn btn-ghost" type="button" :disabled="pauseAction.disabled" @click="$emit('cancel')">
        <ArchiveIcon name="stop" />{{ t(pauseAction.phase) }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.media-onboarding-progress {
  display: grid;
  gap: var(--s-3);
  padding: var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-deep);
}
.media-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
}
.media-progress-head > div {
  display: grid;
  gap: 2px;
  min-inline-size: 0;
}
.media-progress-head strong {
  font-size: var(--fs-body);
}
.media-progress-head span {
  font-size: var(--fs-label-xs);
  color: var(--text-secondary);
}
.media-progress-pct {
  font-size: var(--fs-title);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
}
.media-native-progress {
  inline-size: 100%;
  block-size: 10px;
  appearance: none;
  border: 0 solid;
  border-radius: var(--r-pill);
  overflow: clip;
  background: var(--border-soft);
  container-type: inline-size;
  --progress-bar-indeterminate-size: 30%;
  --progress-bar-indeterminate-duration: 1.5s;
}
.media-native-progress::-webkit-progress-bar {
  background: transparent;
}
.media-native-progress::-webkit-progress-value {
  background: var(--accent);
  border-radius: var(--r-pill);
  transition: inline-size 0.25s ease;
}
.media-native-progress::-moz-progress-bar {
  background: var(--accent);
  border-radius: var(--r-pill);
  transition: inline-size 0.25s ease;
}
.media-native-progress:indeterminate::-webkit-progress-value {
  margin-right: auto;
  animation: media-pack-indeterminate var(--progress-bar-indeterminate-duration) infinite linear;
}
.media-native-progress:indeterminate::-moz-progress-bar {
  margin-right: auto;
  animation: media-pack-indeterminate var(--progress-bar-indeterminate-duration) infinite linear;
}
@keyframes media-pack-indeterminate {
  from, to {
    inline-size: var(--progress-bar-indeterminate-size);
  }
  from { translate: -100%; }
  to { translate: 100cqi; }
}
@media (prefers-reduced-motion: reduce) {
  .media-native-progress {
    --progress-bar-indeterminate-duration: 10s;
  }
}
.media-progress-meta {
  display: flex;
  justify-content: space-between;
  gap: var(--s-2);
  font-size: var(--fs-label-sm);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.media-progress-speed {
  color: var(--text-primary);
}
.media-progress-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s-3);
  margin-top: var(--s-2);
}
.media-progress-actions button:disabled {
  color: var(--text-disabled);
  opacity: 1;
}
</style>
