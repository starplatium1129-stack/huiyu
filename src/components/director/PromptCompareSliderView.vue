<template>
  <div class="pb-compare-slider-view">
    <div class="pb-compare-slider-stage">
      <div
        class="pb-compare-slider-frame"
        :style="{
          '--slider-ratio': sliderRatioStyle.ratio,
          '--slider-ratio-num': String(sliderRatioStyle.numeric),
        }"
      >
        <ImageCompareSlider
          :before-src="beforeSrc"
          :after-src="afterSrc"
          :before-label="panelText('previous')"
          :after-label="panelText('current')"
        />
      </div>
    </div>

    <div class="pb-compare-slider-dock">
      <div
        v-for="item in entries"
        :key="item.side"
        class="pb-compare-dock-item"
        :class="{ 'is-current': item.side === 'current' }"
      >
        <div class="pb-compare-dock-meta">
          <span class="pb-compare-dock-badge" :class="{ current: item.side === 'current' }">
            {{ item.label }}
          </span>
          <span class="pb-compare-dock-seed" :class="{ 'is-diff': seedDiffers }">
            Seed {{ item.snap.seed ?? panelText('random') }}
          </span>
          <span class="pb-compare-dock-dim">{{ item.snap.size }}</span>
          <span class="pb-compare-time">{{ item.snap.at }}</span>
        </div>
        <PromptCompareEntryActions :item="item" :actions="actions" dock />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { drawingComparisonText as panelText } from '@/i18n/drawingComparison'
import ImageCompareSlider from '@/components/visual/ImageCompareSlider.vue'
import PromptCompareEntryActions from './PromptCompareEntryActions.vue'
import type { CompareEntry } from './promptCompareFacts'
import type { PromptCompareActions } from './usePromptCompareActions'

defineProps<{
  beforeSrc: string
  afterSrc: string
  entries: CompareEntry[]
  actions: PromptCompareActions
  sliderRatioStyle: { ratio: string; numeric: number }
  seedDiffers: boolean
}>()
</script>

<style>
/* ── 滑动对比模式 ─────────────────────────────────────────────────────────── */
.pb-compare-slider-view {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
}

.pb-compare-slider-stage {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
}

.pb-compare-slider-frame {
  position: relative;
  aspect-ratio: var(--slider-ratio, 3 / 4);
  width: min(100cqw, calc(100cqh * var(--slider-ratio-num, 0.75)));
  max-width: 100cqw;
  max-height: 100cqh;
  border-radius: var(--r-lg);
  overflow: hidden;
  box-shadow: var(--shadow-md);
  border: 1px solid color-mix(in srgb, var(--on-art-line) 45%, transparent);
}

.pb-compare-slider-frame .image-compare-slider {
  border-radius: 0;
  background: transparent;
}

.pb-compare-slider-dock {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--s-3);
}

.pb-compare-dock-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-2);
  padding: var(--s-2) var(--s-3);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-elevated);
}

.pb-compare-dock-item.is-current {
  border-color: color-mix(in srgb, var(--accent) 34%, var(--border-soft));
}

.pb-compare-dock-meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--s-2);
  min-width: 0;
}

.pb-compare-dock-badge {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  background: var(--bg-deep);
  color: var(--text-secondary);
  font: 700 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-dock-badge.current {
  background: var(--accent);
  color: var(--text-inverse);
}

.pb-compare-dock-seed {
  color: var(--text-primary);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}

.pb-compare-dock-seed.is-diff {
  color: var(--accent);
}

.pb-compare-dock-dim {
  color: var(--text-secondary);
  font: 600 var(--fs-mono-xs) var(--font-mono);
}


@media (max-width: 960px) {
  .pb-compare-slider-stage {
    min-height: 48vh;
  }
  .pb-compare-slider-dock {
    grid-template-columns: 1fr;
  }
}
</style>
