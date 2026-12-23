<template>
  <fieldset class="live2d-quality-control">
    <legend>
      <span>{{ tStageAvatarControls('qualityTitle') }}</span>
      <small>{{ qualityHint }}</small>
    </legend>
    <StudioTooltip :content="tStageAvatarControls('qualityTip')">
      <div
        class="live2d-quality-options"
        role="radiogroup"
        :aria-label="tStageAvatarControls('qualityTitle')"
        :data-value="quality"
      >
        <button
          v-for="option in options"
          :key="option.value"
          type="button"
          role="radio"
          class="live2d-quality-option"
          :data-value="option.value"
          :aria-checked="quality === option.value"
          @click="setQuality(option.value)"
        >
          <strong>{{ option.label }}</strong>
          <small>{{ option.caption }}</small>
        </button>
      </div>
    </StudioTooltip>
  </fieldset>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useLive2DPreferences } from '@/composables/live2d/preferences'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import { tStageAvatarControls } from '@/i18n/stageAvatarControls'

const { quality, setQuality } = useLive2DPreferences()
const options = computed(() => [
  { value: 'original' as const, label: tStageAvatarControls('qualityOriginal'), caption: tStageAvatarControls('qualityOriginalCaption') },
  { value: 'standard' as const, label: tStageAvatarControls('qualityStandard'), caption: tStageAvatarControls('qualityStandardCaption') },
  { value: 'compact' as const, label: tStageAvatarControls('qualityCompact'), caption: tStageAvatarControls('qualityCompactCaption') },
])
const qualityHint = computed(() => options.value.find(option => option.value === quality.value)?.caption || tStageAvatarControls('qualityOriginalCaption'))
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.live2d-quality-control { @apply tw:min-w-0; margin:var(--s-3) 0 0; @apply tw:p-0; border:0; @apply tw:text-secondary; }
.live2d-quality-control legend { @apply tw:flex tw:items-baseline tw:justify-between tw:gap-s-2 tw:w-full tw:mb-s-2 tw:p-0 tw:text-label-sm; }
.live2d-quality-control legend small { @apply tw:text-muted tw:text-label-xs; }
.live2d-quality-options { @apply tw:grid; grid-template-columns:repeat(3,minmax(0,1fr)); @apply tw:gap-s-1 tw:p-s-1; border:1px solid var(--border-soft); @apply tw:rounded-lg; background:var(--bg-deep); }
.live2d-quality-option { @apply tw:grid tw:gap-[2px] tw:min-w-0 tw:min-h-[44px]; place-content:center; padding:var(--s-1) var(--s-2); border:1px solid transparent; @apply tw:rounded-md; background:transparent; @apply tw:text-secondary; font:inherit; @apply tw:cursor-pointer tw:text-center; }
.live2d-quality-option strong { @apply tw:text-label-sm; font-weight:650; }
.live2d-quality-option small { @apply tw:text-muted tw:text-label-xs; }
.live2d-quality-option[aria-checked='true'] { border-color:var(--border-strong); background:var(--bg-elevated); @apply tw:text-primary; box-shadow:inset 0 1px 0 var(--glass-highlight); }
.live2d-quality-option[aria-checked='true'] small { color:var(--text-secondary); }
.live2d-quality-option:is(:hover,:focus-visible):not(:disabled) { border-color:var(--border-strong); @apply tw:text-primary; }
.live2d-quality-option:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.live2d-quality-option:disabled { @apply tw:text-disabled tw:cursor-not-allowed; }
.live2d-quality-option:disabled small { @apply tw:text-disabled; }
@media (forced-colors:active) { .live2d-quality-options { background:Canvas; border-color:CanvasText; } .live2d-quality-option[aria-checked='true'] { outline:2px solid Highlight; } }
</style>
