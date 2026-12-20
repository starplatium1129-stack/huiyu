<template>
  <div class="pb-compare-overlay" @click.self="$emit('close')">
    <div ref="dialog" class="pb-compare" role="dialog" aria-modal="true" :aria-label="panelText('title')">
      <header class="pb-compare-head">
        <div class="pb-compare-heading">
          <h3>{{ panelText('title') }}</h3>
          <span v-if="diffSummary" class="pb-compare-summary">{{ diffSummary }}</span>
        </div>
        <div class="pb-compare-toolbar">
          <div class="pb-compare-modes" role="group" :aria-label="panelText('viewMode')">
            <button
              class="pb-compare-mode-btn"
              type="button"
              :aria-pressed="viewMode === 'side'"
              @click="viewMode = 'side'"
            >
              {{ panelText('sideBySide') }}
            </button>
            <button
              class="pb-compare-mode-btn"
              type="button"
              :aria-pressed="viewMode === 'slider'"
              @click="viewMode = 'slider'"
            >
              {{ panelText('slider') }}
            </button>
          </div>
          <button
            ref="closeButton"
            class="btn btn-ghost btn-sm btn-compare-close"
            type="button"
            :aria-label="panelText('close')"
            @click="$emit('close')"
          >
            <ArchiveIcon name="close" />
            <span>{{ panelText('closeAction') }}</span>
          </button>
        </div>
      </header>

      <!-- 模式一：并排对比（画框紧贴图像边界，零黑边/黑圈） -->
      <div
        v-if="viewMode === 'side'"
        class="pb-compare-grid"
        role="region"
        :aria-label="panelText('sideActions')"
        tabindex="0"
      >
        <PromptCompareCard v-for="item in entries" :key="item.side" :item="item" :actions="actions" @measured="onImageLoad" />
      </div>

      <!-- 模式二：滑动对比（拖动分割线逐像素比对，底部双侧均可一键入册） -->
      <PromptCompareSliderView v-else :before-src="previous.url" :after-src="current.url" :slider-ratio-style="sliderRatioStyle"
        :entries="entries" :actions="actions" :seed-differs="diffs.seed" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingComparisonText as panelText } from '@/i18n/drawingComparison'
import { computed, reactive, ref } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { useRuntimeImage } from '@/composables/useRuntimeImage'
import type { CompareSide, ResultSnapshot } from '@/composables/prompt/usePromptResultActions'
import PromptCompareCard from './PromptCompareCard.vue'
import PromptCompareSliderView from './PromptCompareSliderView.vue'
import { compareDifferences, compareFacts, compareSummary, parseDimensions, type CompareEntry } from './promptCompareFacts'
import { usePromptCompareActions } from './usePromptCompareActions'

const props = defineProps<{
  open: boolean
  previous: ResultSnapshot
  current: ResultSnapshot
  saving?: Record<CompareSide, boolean>
}>()

const emit = defineEmits<{
  close: []
  save: [side: CompareSide]
  applySeed: [seed: number, side: CompareSide]
}>()

const dialog = ref<HTMLElement | null>(null)
const closeButton = ref<HTMLButtonElement | null>(null)
const viewMode = ref<'side' | 'slider'>('side')


const previousPreview = useRuntimeImage(() => props.previous.url)
const currentPreview = useRuntimeImage(() => props.current.url)
const naturalSizes = reactive<Record<CompareSide, { w: number; h: number } | null>>({
  previous: null,
  current: null,
})

function onImageLoad(side: CompareSide, event: Event) {
  const img = event.target
  if (img instanceof HTMLImageElement && img.naturalWidth > 0 && img.naturalHeight > 0) {
    naturalSizes[side] = { w: img.naturalWidth, h: img.naturalHeight }
  }
}

const sliderRatioStyle = computed(() => {
  const dim = naturalSizes.current
    ?? naturalSizes.previous
    ?? parseDimensions(props.current.size)
    ?? parseDimensions(props.previous.size)
    ?? { w: 3, h: 4 }
  return {
    ratio: `${dim.w} / ${dim.h}`,
    numeric: dim.w / dim.h,
  }
})

const diffs = computed(() => compareDifferences(props.previous, props.current))
const diffSummary = computed(() => compareSummary(diffs.value, props.current.size))
const entries = computed<CompareEntry[]>(() => [
  { side: 'previous', label: panelText('previous'), snap: props.previous, preview: previousPreview, facts: compareFacts(props.previous, diffs.value) },
  { side: 'current', label: panelText('current'), snap: props.current, preview: currentPreview, facts: compareFacts(props.current, diffs.value) },
])
const actions = usePromptCompareActions(
  side => Boolean(props.saving?.[side]),
  side => emit('save', side),
  (seed, side) => emit('applySeed', seed, side),
)

useFocusTrap(dialog, () => props.open, {
  onEscape: () => emit('close'),
  initialFocus: closeButton,
})
</script>

<style>
@reference "../../assets/css/tailwind.css";

.pb-compare-overlay {
  @apply tw:fixed;
  inset: var(--desktop-chrome-height, 0px) 0 0;
  z-index: var(--z-overlay);
  @apply tw:grid;
  place-items: center;
  padding: var(--s-4);
  background: color-mix(in srgb, var(--art-backdrop) 74%, transparent);
  -webkit-backdrop-filter: var(--glass-filter-sheet);
  backdrop-filter: var(--glass-filter-sheet);
}

.pb-compare {
  box-sizing: border-box;
  width: min(1380px, calc(100vw - 2 * var(--s-4)));
  height: min(92dvh, calc(100dvh - var(--desktop-chrome-height, 0px) - 2 * var(--s-4)));
  @apply tw:flex tw:flex-col tw:min-h-0 tw:overflow-hidden;
  padding: var(--s-4) var(--s-5) var(--s-4);
  border: 1px solid var(--glass-edge);
  @apply tw:rounded-stage;
  background: var(--bg-surface);
  @apply tw:text-primary;
  box-shadow: var(--shadow-glass-elevated);
  transform-origin: center;
}

.pb-compare-head {
  flex: 0 0 auto;
  @apply tw:flex tw:flex-wrap tw:items-center tw:justify-between tw:gap-s-3;
  padding-bottom: var(--s-3);
  margin-bottom: var(--s-3);
  border-bottom: 1px solid var(--border-soft);
}

.pb-compare-heading {
  @apply tw:flex tw:flex-wrap tw:items-center tw:gap-s-3;
  min-width: 0;
}

.pb-compare-head h3 {
  margin: 0;
  @apply tw:text-title-sm;
  letter-spacing: -0.01em;
}

.pb-compare-summary {
  padding: 2px var(--s-3);
  border: 1px solid var(--border-soft);
  @apply tw:rounded-pill tw:text-secondary;
  background: var(--bg-elevated);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-toolbar {
  @apply tw:flex tw:items-center tw:gap-s-3;
  flex-shrink: 0;
}

.pb-compare-modes {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-deep);
}

.pb-compare-mode-btn {
  appearance: none;
  border: 1px solid transparent;
  border-radius: var(--r-pill);
  background: transparent;
  color: var(--text-secondary);
  padding: 4px var(--s-3);
  font: 600 var(--fs-label-sm)/1.2 var(--font-sans);
  cursor: pointer;
  transition: color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out), border-color var(--motion-hover) var(--ease-out);
}

.pb-compare-mode-btn:hover {
  color: var(--text-primary);
}

.pb-compare-mode-btn[aria-pressed='true'] {
  background: var(--bg-elevated);
  border-color: var(--border-strong);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}

.pb-compare-mode-btn:focus-visible {
  outline: none;
  box-shadow: var(--focus-shadow);
}

.pb-compare-head .btn-compare-close {
  @apply tw:inline-flex tw:shrink-0 tw:items-center tw:gap-[4px] tw:rounded-md;
}

/* ── 并排模式 ─────────────────────────────────────────────────────────────── */
.pb-compare-grid {
  flex: 1 1 auto;
  min-height: 0;
  @apply tw:grid tw:gap-s-4;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
}

.pb-compare-grid:focus-visible {
  outline: none;
  border-radius: var(--r-lg);
  box-shadow: var(--focus-shadow);
}

.pb-compare-time {
  margin-left: auto;
  color: var(--text-muted);
  font: 600 var(--fs-mono-xs)/1.4 var(--font-mono);
  white-space: nowrap;
}

@media (max-width: 960px) {
  .pb-compare {
    height: auto;
    max-height: min(92dvh, calc(100dvh - var(--desktop-chrome-height, 0px) - 2 * var(--s-4)));
    padding: var(--s-3) var(--s-4);
  }
  .pb-compare-grid {
    grid-template-columns: 1fr;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
}

html[data-reduced-glass='true'] .pb-compare-overlay {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: var(--art-backdrop);
}

@media (forced-colors: active) {
  .pb-compare-mode-btn:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
}
</style>
