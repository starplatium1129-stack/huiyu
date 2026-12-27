<template>
  <div v-if="section === 'appearance'" v-content-motion:up="section" class="appearance-fields" @keydown="onChoiceKeydown">
    <UiLanguageSelector />
    <fieldset class="appearance-choice-field">
      <legend>{{ t('style') }}</legend>
      <RadioGroupRoot v-model="selectedStyle" class="appearance-style-choices" :aria-label="t('style')">
        <RadioGroupItem v-for="choice in styleChoices" :key="choice.value" :value="choice.value" :data-value="choice.value"
          @click.capture="captureOrigin">
          <span class="appearance-style-preview" :class="choice.value" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="appearance-style-label"><strong>{{ t(choice.labelKey) }}</strong><ArchiveIcon v-if="selectedStyle === choice.value" name="success" /></span>
        </RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <fieldset class="appearance-choice-field">
      <legend>{{ t('theme') }}</legend>
      <RadioGroupRoot v-model="selectedTheme" class="appearance-segments studio-segments"
        :class="{ 'appearance-segments--grid': themeChoices.length > 3 }"
        data-segment-keyboard="managed" :aria-label="t('theme')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in themeChoices" :key="choice.value" :value="choice.value"
          :data-value="choice.value">{{ t(choice.labelKey) }}</RadioGroupItem>
      </RadioGroupRoot>
      <p v-if="themeStyle === 'terraria' && selectedTheme === 'daylight'" class="tw:m-0 tw:text-muted">
        {{ t('daylightHint') }}
      </p>
    </fieldset>
    <fieldset v-if="themeStyle === 'atelier'" class="appearance-choice-field">
      <legend>{{ t('palette') }}</legend>
      <RadioGroupRoot v-model="selectedPalette" class="appearance-segments studio-segments" data-segment-keyboard="managed" :aria-label="t('palette')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in paletteChoices" :key="choice.value" :value="choice.value"
          :data-value="choice.value" @click.capture="captureOrigin">{{ t(choice.labelKey) }}</RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <div v-if="themeStyle === 'atelier'" class="appearance-range-wrap">
      <StudioSlider
        :id="atmosphereId"
        :model-value="atmosphereTint"
        :min="0"
        :max="100"
        :step="5"
        :label="t('atmosphereTint')"
        unit="%"
        :min-label="t('atmosphereSubtle')"
        :max-label="t('atmosphereRich')"
        :value-text="t('atmosphereTintValue', { value: atmosphereTint })"
        @update:model-value="setAtmosphereTint"
      />
    </div>
    <fieldset class="appearance-choice-field">
      <legend>{{ t('readingFont') }}</legend>
      <RadioGroupRoot v-model="selectedReadingFont" class="appearance-segments studio-segments" data-segment-keyboard="managed" :aria-label="t('readingFont')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in readingFontChoices" :key="choice.value" :value="choice.value"
          :data-value="choice.value">{{ t(choice.labelKey) }}</RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <fieldset class="appearance-choice-field">
      <legend>{{ t('readingDensity') }}</legend>
      <RadioGroupRoot v-model="selectedReadingDensity" class="appearance-segments studio-segments" data-segment-keyboard="managed" :aria-label="t('readingDensity')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in readingDensityChoices" :key="choice.value" :value="choice.value"
          :data-value="choice.value">{{ t(choice.labelKey) }}</RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <fieldset class="appearance-choice-field">
      <legend>{{ t('motion') }}</legend>
      <RadioGroupRoot v-model="selectedMotion" class="appearance-segments studio-segments" data-segment-keyboard="managed" :aria-label="t('motion')">
        <AnimatedSelection />
        <RadioGroupItem v-for="choice in motionChoices" :key="choice.value" :value="choice.value"
          :data-value="choice.value">{{ t(choice.labelKey) }}</RadioGroupItem>
      </RadioGroupRoot>
    </fieldset>
    <AsyncPanel v-if="themeStyle === 'atelier'" :loader="loadGlassMaterial" :label="t('glassSettings')" v-slot="{ component }"><component :is="component" /></AsyncPanel>
    <div v-if="zoomAvailable" class="appearance-range-wrap">
      <StudioSlider
        :id="zoomId"
        :model-value="Math.round(zoom * 100)"
        :min="75"
        :max="200"
        :step="5"
        :label="t('zoom')"
        unit="%"
        @update:model-value="setZoom($event / 100)"
      >
        <template #actions>
          <button class="btn btn-ghost btn-sm" type="button" @click="setZoom(1)">{{ t('resetZoom') }}</button>
        </template>
      </StudioSlider>
    </div>
    <p v-if="zoomError" role="status">{{ zoomError }}</p>
    <ToggleSwitch v-if="themeStyle === 'atelier'" class="appearance-check" :model-value="reducedGlass" :label="t('reduceGlass')" @update:model-value="setReducedGlass">
      <span>{{ t('reduceGlassHint') }}</span>
    </ToggleSwitch>
  </div>
  <dl v-else v-content-motion:up="section" class="appearance-shortcuts">
    <div><dt><kbd>F6</kbd> / <kbd>Shift F6</kbd></dt><dd>{{ t('navigateRegions') }}</dd></div>
    <div><dt><kbd>←</kbd> <kbd>→</kbd> / <kbd>Home</kbd> <kbd>End</kbd></dt><dd>{{ t('moveFocus') }}</dd></div>
    <div><dt><kbd>Enter</kbd></dt><dd>{{ t('activateNav') }}</dd></div>
    <div><dt><kbd>Ctrl / ⌘ K</kbd></dt><dd>{{ t('director') }}</dd></div>
    <div><dt><kbd>Ctrl / ⌘ + Shift + K</kbd> / <kbd>/</kbd></dt><dd>{{ shellText('searchLabel') }}</dd></div>
    <div><dt><kbd>Tab</kbd> / <kbd>Shift Tab</kbd></dt><dd>{{ t('tabOrder') }}</dd></div>
    <div><dt><kbd>Esc</kbd></dt><dd>{{ t('closeDialog') }}</dd></div>
    <div><dt><kbd>Ctrl + / − / 0</kbd></dt><dd>{{ t(zoomAvailable ? 'zoomKeys' : 'browserZoom') }}</dd></div>
  </dl>
</template>

<script setup lang="ts">
import { appearanceText as t } from '@/i18n/appearance'
// Load the optional theme tokens and surfaces before a user can select their style.
import '@/assets/css/terraria-theme.css'
import '@/assets/css/terraria-surfaces.css'
import { computed, nextTick, useId } from 'vue'
import { RadioGroupRoot, RadioGroupItem } from 'reka-ui'
import UiLanguageSelector from './UiLanguageSelector.vue'
import { shellText } from '@/i18n/shell'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import AnimatedSelection from './visual/AnimatedSelection.vue'
import ToggleSwitch from './visual/ToggleSwitch.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioSlider from '@/components/ui/StudioSlider.vue'
const loadGlassMaterial = () => import('./GlassMaterialChoice.vue')
import { useDesktopPreferences } from '@/composables/useDesktopInteraction'
import { useDesktopZoom } from '@/composables/useDesktopZoom'
defineProps<{ section: 'appearance' | 'keyboard' }>()
const { themeMode, themeStyle, themePalette, motionMode, reducedGlass, atmosphereTint, readingFont, readingDensity, setThemeMode, setThemeStyle, setThemePalette, setMotionMode, setReducedGlass, setAtmosphereTint, setReadingFont, setReadingDensity } = useDesktopPreferences()
// Focus can also come from a cancelled press or dialog restoration. Only
// confirm a keyboard move handled by Reka, after it has moved the tab stop.
function onChoiceKeydown(event: KeyboardEvent) {
  const item = event.target
  if (!(item instanceof HTMLButtonElement) || item.getAttribute('role') !== 'radio') return
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.key === 'Enter') {
    event.preventDefault()
    if (!event.repeat) item.click()
    return
  }
  if (!event.defaultPrevented || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) return
  // Don't also arm the window-level deferred click (which misses quick taps).
  event.stopPropagation()
  const group = item.closest('[role="radiogroup"]')
  void nextTick(() => {
    const target = document.activeElement
    if (target instanceof HTMLButtonElement && group?.contains(target) && target.matches('[role="radio"][aria-checked="false"]')) target.click()
  })
}
const selectedTheme = computed({
  get: () => themeStyle.value !== 'terraria' && themeMode.value === 'daylight' ? 'system' : themeMode.value,
  set: setThemeMode,
})
let pendingOrigin: HTMLElement | null = null
function captureOrigin(event: MouseEvent) {
  pendingOrigin = 'pointerType' in event && event.pointerType === 'mouse' && event.currentTarget instanceof HTMLElement ? event.currentTarget : null
}
function consumeOrigin() {
  const origin = pendingOrigin
  pendingOrigin = null
  return origin
}
const selectedStyle = computed({ get: () => themeStyle.value, set: value => setThemeStyle(value, consumeOrigin()) })
const selectedPalette = computed({ get: () => themePalette.value, set: value => setThemePalette(value, consumeOrigin()) })
const selectedMotion = computed({ get: () => motionMode.value, set: setMotionMode })
const selectedReadingFont = computed({ get: () => readingFont.value, set: setReadingFont })
const selectedReadingDensity = computed({ get: () => readingDensity.value, set: setReadingDensity })
const { available: zoomAvailable, zoom, error: zoomError, setZoom } = useDesktopZoom()
const zoomId = useId()
const atmosphereId = useId()
const studioThemeChoices = [
  { value: 'system', labelKey: 'system' },
  { value: 'light', labelKey: 'light' },
  { value: 'dark', labelKey: 'dark' },
] as const
const pixelThemeChoices = [
  { value: 'daylight', labelKey: 'daylight' },
  { value: 'light', labelKey: 'parchment' },
  { value: 'dark', labelKey: 'campfire' },
  { value: 'system', labelKey: 'system' },
] as const
const themeChoices = computed(() => themeStyle.value === 'terraria' ? pixelThemeChoices : studioThemeChoices)
const paletteChoices = [
  { value: 'default', labelKey: 'warmInk' },
  { value: 'yozakura', labelKey: 'yozakura' },
] as const
const styleChoices = [
  { value: 'atelier', labelKey: 'atelier' },
  { value: 'terraria', labelKey: 'terraria' },
  { value: 'manga', labelKey: 'manga' },
] as const
const motionChoices = [
  { value: 'system', labelKey: 'system' },
  { value: 'full', labelKey: 'fullMotion' },
  { value: 'reduce', labelKey: 'reducedMotion' },
] as const
const readingFontChoices = [
  { value: 'sans', labelKey: 'readingFontSans' },
  { value: 'serif', labelKey: 'readingFontSerif' },
  { value: 'kai', labelKey: 'readingFontKai' },
] as const
const readingDensityChoices = [
  { value: 'compact', labelKey: 'readingCompact' },
  { value: 'comfortable', labelKey: 'readingComfortable' },
  { value: 'relaxed', labelKey: 'readingRelaxed' },
] as const
</script>
