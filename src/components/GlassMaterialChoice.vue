<template>
  <fieldset class="glass-choice tw:min-w-0 tw:m-0 tw:p-0">
    <legend>{{ t('glass') }}</legend>
    <RadioGroupRoot v-model="selectedGlass" class="glass-choice-grid tw:grid tw:gap-s-3 tw:mb-s-3" :aria-label="t('glass')">
      <RadioGroupItem v-for="choice in choices" :key="choice.value" :value="choice.value" class="glass-choice-option tw:relative tw:min-w-0 tw:p-0 tw:rounded-lg tw:cursor-pointer tw:text-left"
        :data-value="choice.value">
        <span class="glass-choice-body tw:flex tw:items-center tw:justify-between tw:gap-s-2 tw:p-s-3 tw:rounded-lg">
          <strong>{{ t(choice.titleKey) }}</strong>
          <span class="glass-choice-indicator" aria-hidden="true"><ArchiveIcon name="success" /></span>
        </span>
      </RadioGroupItem>
    </RadioGroupRoot>
    <GlassLensPreview v-if="glassMode === effectiveGlassMode" :liquid="effectiveGlassMode === 'liquid'" />
    <StudioSlider
      v-if="glassMode === 'liquid'"
      :id="tintId"
      class="glass-tint-control"
      :model-value="glassTint"
      :min="0"
      :max="100"
      :step="1"
      :label="t('tint')"
      unit="%"
      :min-label="t('clearGlass')"
      :max-label="t('tintedGlass')"
      :disabled="effectiveGlassMode !== 'liquid'"
      :value-text="t('glassTintValue', { value: glassTint })"
      @update:model-value="setGlassTint"
    />
    <p v-if="glassMode === 'liquid' && effectiveGlassMode !== 'liquid'" class="glass-choice-note tw:m-0 tw:text-muted tw:text-label tw:leading-loose" role="status">{{ t('assistedDisplay') }}</p>
  </fieldset>
</template>

<script setup lang="ts">
import { appearanceText as t } from '@/i18n/appearance'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import GlassLensPreview from './GlassLensPreview.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
import { computed, useId } from 'vue'
import { RadioGroupRoot, RadioGroupItem } from 'reka-ui'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
const { glassMode, effectiveGlassMode, glassTint, setGlassMode, setGlassTint } = useDesktopPreferences()
const tintId = useId()
const selectedGlass = computed({ get: () => glassMode.value, set: setGlassMode })
const choices = [
  { value: 'light', titleKey: 'lightGlass' },
  { value: 'liquid', titleKey: 'liquidGlass' },
] as const
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
.glass-choice { border:0; }
.glass-choice legend { @apply tw:mb-s-2 tw:text-secondary tw:text-body; }
.glass-tint-control { margin:0 0 var(--s-3); }
.glass-choice-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
.glass-choice-option { border:0; background:transparent; color:inherit; font:inherit; }
.glass-choice-body { border:1px solid var(--border-soft); background:var(--bg-surface); }
.glass-choice-option[aria-checked='true'] .glass-choice-body { @apply tw:border-strong; box-shadow:var(--shadow-sm); }
.glass-choice-option:focus-visible { outline:none; box-shadow:var(--focus-shadow, 0 0 0 2px var(--focus-color, var(--text-secondary))); }
.glass-choice-indicator { display:grid; place-items:center; flex:none; width:20px; height:20px; border:1px solid var(--border-strong); border-radius:50%; background:var(--bg-elevated); color:transparent; }
.glass-choice-indicator .archive-icon { @apply tw:w-[13px] tw:h-[13px]; }
.glass-choice-option[aria-checked='true'] .glass-choice-indicator { @apply tw:border-strong; background:var(--bg-elevated); @apply tw:text-primary; }
.glass-choice-body strong { @apply tw:text-primary tw:text-body tw:font-semibold; }
@media (forced-colors:active) { .glass-choice-body { background:Canvas; border-color:CanvasText; } .glass-choice-option[aria-checked='true'] .glass-choice-body { outline:2px solid Highlight; } }
</style>
