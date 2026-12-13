<template>
  <section v-if="isDesktop" ref="preferences" id="control-personalization" class="desktop-preferences" aria-labelledby="desktop-preferences-title">
    <header class="desktop-pref-head">
      <h2 id="desktop-preferences-title">桌面偏好</h2>
    </header>

    <div class="desktop-pref-card">
      <fieldset class="desktop-pref-group">
        <legend class="desktop-pref-legend">
          <span>启动方式</span>
          <span class="desktop-pref-tag" role="status" aria-label="启动方式" :data-state="startupStatus">{{ labels[startupStatus] }}</span>
        </legend>
        <div class="studio-segments desktop-mode-grid" role="radiogroup" aria-label="启动方式" :aria-busy="startupBusy">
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
          >{{ mode.label }}</button>
        </div>
        <button v-if="startupReadFailed" class="btn btn-ghost btn-sm" type="button"
          :aria-disabled="startupBusy || undefined" @click="readStartupMode">重读启动方式</button>
      </fieldset>

      <fieldset class="desktop-pref-group">
        <legend class="desktop-pref-legend">
          <span>默认启动页</span>
          <span class="desktop-pref-tag" role="status" aria-label="默认启动页" :data-state="pageStatus">{{ labels[pageStatus] }}</span>
        </legend>
        <div class="studio-segments studio-segments--compact desktop-page-grid" role="radiogroup" aria-label="画室默认启动页">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="page in startPageOptions"
            :key="page.value"
            type="button"
            role="radio"
            :tabindex="startPage === page.value ? 0 : -1"
            :aria-checked="startPage === page.value"
            @click="saveStartPageValue(page.value)"
          >{{ page.label }}</button>
        </div>
        <button v-if="pageStatus === 'failed' || pageStatus === 'unconfirmed'" type="button" class="btn btn-ghost btn-sm" @click="retrySave">重试保存</button>
      </fieldset>
    </div>

    <DesktopShellPreferences />
    <DesktopRecoveryPreferences />
  </section>
</template>

<script setup lang="ts">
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
const startupModes: { value: DesktopStartupMode; label: string }[] = [
  { value: 'companion', label: '仅桌宠' },
  { value: 'atelier', label: '仅主画室' },
  { value: 'both', label: '桌宠 + 画室' },
  { value: 'tray', label: '托盘静默' },
]
const startPageOptions = [...desktopPages, { value: 'last', label: '上次工作页' }] as const
const labels = {
  idle: '下次启动生效', reading: '读取中…', readFailed: '读取失败',
  saving: '保存中…', saved: '已保存 · 下次启动生效', failed: '未保存，请重试', unconfirmed: '保存待确认，请重试',
}
const preferences = ref<HTMLElement | null>(null)
const startupMode = ref<DesktopStartupMode>()
const startupStatus = ref<keyof typeof labels>('idle')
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
