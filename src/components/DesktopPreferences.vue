<template>
  <section v-if="isDesktop" ref="preferences" id="control-personalization" class="desktop-preferences" aria-labelledby="desktop-preferences-title">
    <header class="desktop-pref-head">
      <h2 id="desktop-preferences-title">{{ t('desktopPreferencesTitle') }}</h2>
    </header>

    <div class="desktop-pref-card">
      <fieldset class="desktop-pref-group">
        <legend class="desktop-pref-legend">
          <span>{{ t('startupMode') }}</span>
          <span class="desktop-pref-tag" role="status" :aria-label="t('startupMode')" :data-state="startupStatus">{{ t(statusKeys[startupStatus]) }}</span>
        </legend>
        <div class="studio-segments desktop-mode-grid" role="radiogroup" :aria-label="t('startupMode')" :aria-busy="startupBusy">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="mode in startupModes"
            :key="mode.value"
            type="button"
            role="radio"
            :tabindex="startupMode === mode.value || (startupMode === undefined && mode.value === 'companion') ? 0 : -1"
            :aria-checked="startupMode === mode.value"
            :disabled="startupMode === undefined"
            :aria-disabled="startupBusy || undefined"
            @click="saveStartupMode(mode.value)"
          >{{ t(mode.labelKey) }}</button>
        </div>
        <button v-if="startupReadFailed" class="btn btn-ghost btn-sm" type="button"
          :aria-disabled="startupBusy || undefined" @click="readStartupMode">{{ t('rereadStartupMode') }}</button>
      </fieldset>

      <fieldset class="desktop-pref-group">
        <legend class="desktop-pref-legend">
          <span>{{ t('defaultStartPage') }}</span>
          <span class="desktop-pref-tag" role="status" :aria-label="t('defaultStartPage')" :data-state="pageStatus">{{ t(statusKeys[pageStatus]) }}</span>
        </legend>
        <div class="studio-segments studio-segments--compact desktop-page-grid" role="radiogroup" :aria-label="t('defaultStartPageAria')">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="page in startPageOptions"
            :key="page.value"
            type="button"
            role="radio"
            :tabindex="startPage === page.value ? 0 : -1"
            :aria-checked="startPage === page.value"
            @click="saveStartPageValue(page.value)"
          >{{ t(page.labelKey) }}</button>
        </div>
        <button v-if="pageStatus === 'failed' || pageStatus === 'unconfirmed'" type="button" class="btn btn-ghost btn-sm" @click="retrySave">{{ t('retrySave') }}</button>
      </fieldset>
    </div>

    <DesktopShellPreferences />
    <DesktopRecoveryPreferences />
  </section>
</template>

<script setup lang="ts">
import { desktopShellText as t, type DesktopShellMessageKey } from '@/i18n/desktopShell'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import DesktopShellPreferences from './DesktopShellPreferences.vue'
import DesktopRecoveryPreferences from './DesktopRecoveryPreferences.vue'
import { prepareSettingRetry, settingWriteState } from '@/storage/settingWrites'
import { settingsRepository } from '@/storage/settingsRepository'
import { desktopPages, DESKTOP_START_PAGE_SETTING } from '@/storage/desktopPreferences'
import type { DesktopStartupMode } from '@/types/desktop'

const bridge = getDesktopCapabilities()
const isDesktop = Boolean(bridge)
const startupModes: { value: DesktopStartupMode; labelKey: DesktopShellMessageKey }[] = [
  { value: 'companion', labelKey: 'modeCompanionOnly' },
  { value: 'atelier', labelKey: 'modeAtelierOnly' },
  { value: 'both', labelKey: 'modeBoth' },
  { value: 'tray', labelKey: 'modeTray' },
]
const pageLabelKeys: Record<typeof desktopPages[number]['value'], DesktopShellMessageKey> = {
  '/': 'pageHome',
  '/prompt-builder': 'pageDrawing',
  '/gallery': 'pageGallery',
  '/video-studio': 'pageVideo',
}
const startPageOptions = [
  ...desktopPages.map(page => ({ value: page.value, labelKey: pageLabelKeys[page.value] })),
  { value: 'last' as const, labelKey: 'pageLast' as const },
] as const
const statusKeys = {
  idle: 'statusIdle', reading: 'statusReading', readFailed: 'statusReadFailed',
  saving: 'statusSaving', saved: 'statusSaved', failed: 'statusFailed', unconfirmed: 'statusUnconfirmed',
} as const
const preferences = ref<HTMLElement | null>(null)
const startupMode = ref<DesktopStartupMode>()
const startupStatus = ref<keyof typeof statusKeys>('idle')
const startupBusy = computed(() => startupStatus.value === 'reading' || startupStatus.value === 'saving')
const startupReadFailed = ref(false)

async function readStartupMode(event?: MouseEvent) {
  if (!bridge || startupBusy.value) return
  const trigger = event?.currentTarget
  startupStatus.value = 'reading'
  try {
    startupMode.value = await bridge.getStartupMode()
    startupStatus.value = 'idle'
    startupReadFailed.value = false
  } catch {
    startupStatus.value = 'readFailed'
    startupReadFailed.value = true
    return
  }
  // Only return focus when the successful retry removes the focused button.
  if (trigger === document.activeElement) {
    await nextTick()
    if (document.activeElement !== document.body) return
    preferences.value?.querySelector<HTMLElement>('.desktop-mode-grid [aria-checked="true"]')?.focus({ preventScroll: true })
  }
}
async function saveStartupMode(value: DesktopStartupMode) {
  if (!bridge || startupBusy.value || startupMode.value === undefined || startupMode.value === value) return
  startupStatus.value = 'saving'
  try {
    await bridge.setStartupMode(value)
    startupMode.value = value
    startupStatus.value = 'saved'
  } catch { startupStatus.value = 'failed' }
}
onMounted(readStartupMode)

const startPage = ref(settingsRepository.get(DESKTOP_START_PAGE_SETTING) || '/')
const pageStatus = ref<'idle' | 'saving' | 'saved' | 'failed' | 'unconfirmed'>('idle')
let saveGeneration = 0
let pageRetry: ReturnType<typeof prepareSettingRetry>
// A retry in the global notice can also settle the local error. Only the
// captured write's own receipt and a matching readback can declare success.
function reconcilePageRetry() {
  if (!pageRetry) return
  const state = pageRetry.reconcile()
  if (state === 'saved') pageRetry = undefined
  pageStatus.value = state === 'saved' && settingsRepository.get(DESKTOP_START_PAGE_SETTING) !== startPage.value ? 'failed' : state
}
watch(settingWriteState, reconcilePageRetry)
onBeforeUnmount(() => { saveGeneration++ })
function retrySave(event: MouseEvent) {
  if (document.activeElement === event.currentTarget)
    preferences.value?.querySelector<HTMLElement>('.desktop-page-grid [role="radio"][tabindex="0"]')?.focus({ preventScroll: true })
  void saveStartPageValue(startPage.value)
}

async function saveStartPageValue(value: string | number) {
  const parsed = DESKTOP_START_PAGE_SETTING.parse(String(value))
  if (!parsed || (parsed === startPage.value && pageStatus.value === 'saving')) return
  const generation = ++saveGeneration
  const retry = startPage.value === parsed ? pageRetry : undefined
  pageRetry = undefined
  startPage.value = parsed
  pageStatus.value = 'saving'
  // set() confirms this specific setting. A later sound/theme write must not
  // hold its acknowledgement or turn it into a false failure.
  let saved = false
  try { saved = await (retry ? retry.retry() : settingsRepository.set(DESKTOP_START_PAGE_SETTING, parsed)) }
  catch { /* Keep the selection and offer the same retry as a negative receipt. */ }
  if (generation !== saveGeneration) return
  if (saved && settingsRepository.get(DESKTOP_START_PAGE_SETTING) === parsed) {
    pageStatus.value = 'saved'
    return
  }
  pageRetry = prepareSettingRetry(DESKTOP_START_PAGE_SETTING.key, parsed)
  pageStatus.value = 'failed'
  reconcilePageRetry()
}
</script>

<style scoped>
.desktop-preferences {
  container-type: inline-size;
  display: grid;
  gap: var(--s-4);
  padding: var(--s-5);
  min-inline-size: 0;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
  background: var(--bg-surface);
}
.desktop-pref-head h2 { margin: 0; color: var(--text-primary); font-size: var(--fs-title-sm); }
.desktop-pref-tag[data-state='readFailed'],
.desktop-pref-tag[data-state='unconfirmed'],
.desktop-pref-tag[data-state='failed'] { color: var(--danger-text); }
.desktop-pref-card {
  display: grid;
  gap: var(--s-4);
  padding: var(--s-4);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-md);
  background: var(--bg-elevated);
}
.desktop-pref-group { margin: 0; padding: 0; border: 0; display: grid; gap: var(--s-2); min-inline-size: 0; }
.desktop-pref-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  padding: 0;
  font-size: var(--fs-label-xs);
  font-weight: 600;
  color: var(--text-secondary);
}
.desktop-pref-tag {
  padding: 1px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
  font-weight: 400;
}
.desktop-preferences .desktop-mode-grid.studio-segments[role] {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.desktop-preferences .desktop-page-grid.studio-segments[role] {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
}
.desktop-preferences :is(.desktop-mode-grid, .desktop-page-grid).studio-segments[role] > button {
  white-space: normal;
  text-align: center;
  line-height: 1.3;
}
.desktop-preferences .btn { justify-self: start; }
@container (max-width: 280px) {
  .desktop-pref-legend { flex-direction: column; align-items: flex-start; }
}
@container (max-width: 640px) {
  .desktop-preferences .desktop-mode-grid.studio-segments[role],
  .desktop-preferences .desktop-page-grid.studio-segments[role] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
