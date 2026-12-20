<template>
  <figure
    class="pb-compare-card"
    :class="{ 'is-current': item.side === 'current', 'is-archived': item.snap.archived }"
  >
    <div
      class="pb-compare-stage"
      tabindex="-1"
      role="group"
      :aria-label="item.side === 'previous' ? panelText('previousFrame') : panelText('currentFrame')"
      :aria-busy="!!item.preview.src.value && !item.preview.loaded.value && !item.preview.failed.value"
    >
      <div
        class="pb-compare-frame"
        :class="{ 'is-placeholder': !item.preview.loaded.value }"
        :style="!item.preview.loaded.value ? { '--snapshot-ratio': snapshotRatioStyle(item.snap.size).ratio, '--snapshot-ratio-num': String(snapshotRatioStyle(item.snap.size).numeric) } : undefined"
      >
        <img
          v-if="item.preview.src.value && !item.preview.failed.value"
          v-bind="item.preview.image.value"
          class="pb-compare-img"
          :alt="item.side === 'previous' ? panelText('previousResult') : panelText('currentResult')"
          decoding="async"
          :class="{ 'is-ready': item.preview.loaded.value }"
          @load="emit('measured', item.side, $event)"
        />
        <div v-if="!item.preview.loaded.value" class="pb-compare-feedback" role="status">
          <ArchiveIcon :name="item.preview.failed.value ? 'warning' : 'image'" />
          <span>{{ item.preview.failed.value ? panelText('failed') : item.preview.src.value ? panelText('journalLoading') : panelText('noImage') }}</span>
          <button
            v-if="item.preview.failed.value"
            class="btn btn-ghost btn-sm"
            type="button"
            @click="retryImage($event)"
          >
            {{ panelText('reload') }}
          </button>
        </div>
        <span class="pb-compare-tag" :class="{ current: item.side === 'current' }">
          {{ item.label }}
        </span>
        <span v-if="item.snap.archived" class="pb-compare-corner-saved" role="status">
          <ArchiveIcon name="success" />
          <span>{{ panelText('added') }}</span>
        </span>
      </div>
    </div>

    <figcaption class="pb-compare-footer">
      <div class="pb-compare-facts" :aria-label="panelText('params')">
        <span
          v-for="fact in item.facts"
          :key="fact.key"
          class="pb-compare-chip"
          :class="{ 'is-diff': fact.diff }"
        >
          {{ fact.text }}
        </span>
        <span class="pb-compare-time">{{ item.snap.at }}</span>
      </div>

      <PromptCompareEntryActions :item="item" :actions="actions" />
    </figcaption>
  </figure>
</template>

<script setup lang="ts">
import { drawingComparisonText as panelText } from '@/i18n/drawingComparison'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import type { CompareSide } from '@/composables/prompt/usePromptResultActions'
import PromptCompareEntryActions from './PromptCompareEntryActions.vue'
import { snapshotRatioStyle, type CompareEntry } from './promptCompareFacts'
import type { PromptCompareActions } from './usePromptCompareActions'

const props = defineProps<{ item: CompareEntry; actions: PromptCompareActions }>()
const emit = defineEmits<{ measured: [side: CompareSide, event: Event] }>()

function retryImage(event: MouseEvent) {
  if (document.activeElement === event.currentTarget && event.currentTarget instanceof HTMLElement) {
    event.currentTarget.closest<HTMLElement>('.pb-compare-stage')?.focus({ preventScroll: true })
  }
  props.item.preview.retry()
}
</script>

<style>
.pb-compare-card {
  margin: 0;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-xl);
  background: color-mix(in srgb, var(--bg-elevated) 72%, var(--bg-surface));
  overflow: hidden;
  transition: border-color var(--motion-hover) var(--ease-out);
}

.pb-compare-card.is-current {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border-soft));
}

.pb-compare-card.is-archived {
  border-color: color-mix(in srgb, var(--success) 38%, var(--border-soft));
}

/* 舞台容器使用 container-type: size，让内部画框严格紧贴图像自然比例，彻底消除黑边/黑圈 */
.pb-compare-stage {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
  margin: var(--s-3) var(--s-3) var(--s-2);
}

.pb-compare-stage:focus-visible {
  outline: none;
  border-radius: var(--r-lg);
  box-shadow: var(--focus-shadow);
}

.pb-compare-frame {
  position: relative;
  display: inline-grid;
  place-items: center;
  max-width: 100cqw;
  max-height: 100cqh;
  border-radius: var(--r-lg);
  overflow: hidden;
  box-shadow: var(--shadow-md);
  line-height: 0;
}

.pb-compare-frame::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  border: 1px solid color-mix(in srgb, var(--on-art-line) 55%, transparent);
  pointer-events: none;
}

.pb-compare-frame.is-placeholder {
  aspect-ratio: var(--snapshot-ratio, 3 / 4);
  width: min(100cqw, calc(100cqh * var(--snapshot-ratio-num, 0.75)));
  max-height: 100cqh;
  background: var(--bg-deep);
}

.pb-compare-img {
  grid-area: 1 / 1;
  display: block;
  width: auto;
  height: auto;
  max-width: 100cqw;
  max-height: 100cqh;
  opacity: 0;
  transition: opacity var(--motion-surface) var(--ease-out);
}

.pb-compare-img.is-ready {
  opacity: 1;
}

.pb-compare-feedback {
  grid-area: 1 / 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-3);
  max-width: 100%;
  padding: var(--s-4);
  color: var(--text-secondary);
  font-size: var(--fs-label);
  line-height: var(--lh-body);
  text-align: center;
}

.pb-compare-feedback > .archive-icon {
  width: 28px;
  height: 28px;
  color: var(--accent);
}

.pb-compare-tag {
  position: absolute;
  top: var(--s-3);
  left: var(--s-3);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  padding: 3px var(--s-3);
  border-radius: var(--r-pill);
  border: 1px solid color-mix(in srgb, var(--on-art-line) 70%, transparent);
  background: color-mix(in srgb, var(--art-scrim) 84%, transparent);
  color: var(--on-art-primary);
  font: 700 var(--fs-mono-xs)/1.3 var(--font-mono);
  -webkit-backdrop-filter: var(--glass-filter-scrim, blur(8px));
  backdrop-filter: var(--glass-filter-scrim, blur(8px));
  pointer-events: none;
}

.pb-compare-tag.current {
  border-color: color-mix(in srgb, var(--accent) 80%, transparent);
  background: var(--accent);
  color: var(--text-inverse);
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
}

.pb-compare-corner-saved {
  position: absolute;
  top: var(--s-3);
  right: var(--s-3);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px var(--s-3);
  border-radius: var(--r-pill);
  border: 1px solid color-mix(in srgb, var(--success) 55%, var(--border-soft));
  background: var(--bg-surface);
  color: var(--success-text);
  font: 600 var(--fs-mono-xs)/1.3 var(--font-sans);
  box-shadow: var(--shadow-sm);
  pointer-events: none;
}

.pb-compare-corner-saved > .archive-icon {
  width: 13px;
  height: 13px;
}

/* ── 卡片底部参数与操作栏 ─────────────────────────────────────────────────── */
.pb-compare-footer {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3) var(--s-3);
  border-top: 1px solid color-mix(in srgb, var(--border-soft) 70%, transparent);
  background: color-mix(in srgb, var(--bg-surface) 78%, var(--bg-elevated));
}

.pb-compare-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.pb-compare-chip {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 2px var(--s-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font: 600 var(--fs-mono-xs)/1.4 var(--font-mono);
}

.pb-compare-chip.is-diff {
  border-color: color-mix(in srgb, var(--accent) 52%, var(--border-soft));
  background: var(--accent-soft);
  color: var(--text-primary);
}


@media (max-width: 960px) {
  .pb-compare-stage { min-height: 46vh; }
}

html[data-reduced-glass='true'] .pb-compare-tag,
html[data-reduced-glass='true'] .pb-compare-corner-saved {
  -webkit-backdrop-filter: none;
  backdrop-filter: none;
  background: var(--bg-surface);
  color: var(--text-primary);
  border-color: var(--border-strong);
}

html[data-reduced-glass='true'] .pb-compare-tag.current {
  background: var(--accent);
  color: var(--text-inverse);
}

@media (forced-colors: active) {
  .pb-compare-stage:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: -2px;
  }
  .pb-compare-tag,
  .pb-compare-corner-saved {
    background: Canvas;
    color: CanvasText;
    border-color: CanvasText;
  }
}
</style>
