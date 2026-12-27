<template>
  <div class="room-reading-quick">
    <header class="room-reading-head">
      <strong>{{ c('readingTypography') }}</strong>
      <span class="room-reading-spec">{{ specLabel }}</span>
    </header>
    <fieldset class="room-reading-group">
      <legend>{{ a('readingFont') }}</legend>
      <RadioGroupRoot v-model="selectedFont" class="studio-segments room-reading-segments" :aria-label="a('readingFont')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in fontChoices" :key="choice.value" :value="choice.value">
          {{ a(choice.labelKey) }}
        </RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <fieldset class="room-reading-group">
      <legend>{{ a('readingDensity') }}</legend>
      <RadioGroupRoot v-model="selectedDensity" class="studio-segments room-reading-segments" :aria-label="a('readingDensity')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in densityChoices" :key="choice.value" :value="choice.value">
          {{ a(choice.labelKey) }}
        </RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <footer v-if="isCustom" class="room-reading-foot">
      <button class="btn btn-quiet btn-sm" type="button" @click="resetReadingTypography">{{ c('readingReset') }}</button>
    </footer>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RadioGroupItem, RadioGroupRoot } from 'reka-ui'
import { appearanceText as a } from '@/i18n/appearance'
import { chatRoomText as c } from '@/i18n/chatRoom'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'

const { readingFont, readingDensity, setReadingFont, setReadingDensity, resetReadingTypography } = useDesktopPreferences()
const selectedFont = computed({ get: () => readingFont.value, set: setReadingFont })
const selectedDensity = computed({ get: () => readingDensity.value, set: setReadingDensity })
const isCustom = computed(() => readingFont.value !== 'sans' || readingDensity.value !== 'comfortable')
const specLabel = computed(() => {
  if (readingDensity.value === 'compact') return '14px · 1.55'
  if (readingDensity.value === 'relaxed') return '16px · 1.88'
  return '15px · 1.70'
})

const fontChoices = [
  { value: 'sans', labelKey: 'readingFontSans' },
  { value: 'serif', labelKey: 'readingFontSerif' },
  { value: 'kai', labelKey: 'readingFontKai' },
] as const
const densityChoices = [
  { value: 'compact', labelKey: 'readingCompact' },
  { value: 'comfortable', labelKey: 'readingComfortable' },
  { value: 'relaxed', labelKey: 'readingRelaxed' },
] as const
</script>

<style scoped>
.room-reading-quick { display:grid; gap:var(--s-3); }
.room-reading-head { display:flex; align-items:baseline; justify-content:space-between; gap:var(--s-2); }
.room-reading-head strong { color:var(--text-primary); font:600 var(--fs-body-sm)/var(--lh-tight) var(--font-sans); }
.room-reading-spec { color:var(--text-muted); font:400 var(--fs-mono-xs)/var(--lh-flush) var(--font-mono); font-variant-numeric:tabular-nums; }
.room-reading-group { margin:0; padding:0; border:0; display:grid; gap:var(--s-2); }
.room-reading-group legend { margin:0; padding:0; color:var(--text-secondary); font:500 var(--fs-label-xs)/var(--lh-label) var(--font-sans); }
.room-reading-segments { width:100%; }
.room-reading-segments :deep(button) { flex:1 1 0; min-width:0; }
.room-reading-foot { display:flex; justify-content:flex-end; padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
</style>
