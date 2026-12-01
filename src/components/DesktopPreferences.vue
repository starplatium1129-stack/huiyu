<template>
  <section v-if="isDesktop" ref="preferences" id="control-personalization" class="desktop-preferences" aria-labelledby="desktop-preferences-title">
    <header class="desktop-pref-head">
      <h2 id="desktop-preferences-title">桌面偏好</h2>
      <span v-if="statusLine" class="desktop-pref-status" role="status">{{ statusLine }}</span>
    </header>

    <div class="desktop-pref-card">
      <fieldset class="desktop-pref-group" :disabled="startupBusy || startupMode === undefined">
        <legend class="desktop-pref-legend">
          <span>启动方式</span>
          <span class="desktop-pref-tag">下次启动生效</span>
        </legend>
        <div class="studio-segments desktop-mode-grid" role="radiogroup" aria-label="启动方式">
          <AnimatedSelection target="[aria-checked='true']" />
          <button
            v-for="mode in startupModes"
            :key="mode.value"
            type="button"
            role="radio"
            :tabindex="startupMode === mode.value || (startupMode === undefined && mode.value === 'companion') ? 0 : -1"
            :aria-checked="startupMode === mode.value"
            :disabled="startupBusy || startupMode === undefined"
            @click="saveStartupMode(mode.value)"
          >{{ mode.label }}</button>
        </div>
        <button v-if="startupReadFailed" class="btn btn-ghost btn-sm" type="button" @click="readStartupMode">重读启动方式</button>
      </fieldset>

      <fieldset class="desktop-pref-group">
        <legend class="desktop-pref-legend">默认启动页</legend>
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
        <button v-if="saveFailed" type="button" class="btn btn-ghost btn-sm" @click="retrySave">重试保存</button>
      </fieldset>
    </div>

    <DesktopShellPreferences />
    <DesktopRecoveryPreferences />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { getDesktopCapabilities } from '@/platform/desktop/capabilities'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import DesktopShellPreferences from './DesktopShellPreferences.vue'
import DesktopRecoveryPreferences from './DesktopRecoveryPreferences.vue'
import { flushProfileWrites } from '@/platform/web/profileStorage'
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
const startupMode = ref<DesktopStartupMode>()
const startupBusy = ref(false)
const startupReadFailed = ref(false)
const startupFeedback = ref('读取中…')
async function readStartupMode() {
  if (!bridge || startupBusy.value) return
  startupBusy.value = true
  startupReadFailed.value = false
  try { startupMode.value = await bridge.getStartupMode(); startupFeedback.value = '' }
  catch { startupReadFailed.value = true; startupFeedback.value = '启动方式读取失败' }
  finally { startupBusy.value = false }
}
async function saveStartupMode(value: string | number) {
  const option = startupModes.find(mode => mode.value === value)
  if (!bridge || !option || startupBusy.value || startupMode.value === option.value) return
  startupBusy.value = true
  startupFeedback.value = '保存中…'
  try {
    await bridge.setStartupMode(option.value)
    startupMode.value = option.value
    startupFeedback.value = '已保存 · 下次启动生效'
  } catch { startupFeedback.value = '保存失败，请重试' }
  finally { startupBusy.value = false }
}
onMounted(readStartupMode)
const preferences = ref<HTMLElement | null>(null)
const startPage = ref(settingsRepository.get(DESKTOP_START_PAGE_SETTING) || '/')
const feedback = ref('')
const saveFailed = ref(false)
const statusLine = computed(() => feedback.value || startupFeedback.value)
let saveGeneration = 0
onBeforeUnmount(() => { saveGeneration++ })
function retrySave(event: MouseEvent) {
  if (document.activeElement === event.currentTarget)
    preferences.value?.querySelector<HTMLElement>('.desktop-page-grid [role="radio"][tabindex="0"]')?.focus({ preventScroll: true })
  void saveStartPageValue(startPage.value)
}

async function saveStartPageValue(value: string | number) {
  const parsed = DESKTOP_START_PAGE_SETTING.parse(String(value))
  if (!parsed) return
  const generation = ++saveGeneration
  startPage.value = parsed
  saveFailed.value = false
  feedback.value = '保存中…'
  try {
    if (!await settingsRepository.set(DESKTOP_START_PAGE_SETTING, parsed)) throw new Error('启动页尚未保存')
    await flushProfileWrites()
    if (generation !== saveGeneration) return
    if (settingsRepository.get(DESKTOP_START_PAGE_SETTING) !== parsed) throw new Error('Start page was not saved')
    feedback.value = '已保存 · 下次启动生效'
  } catch {
    if (generation !== saveGeneration) return
    saveFailed.value = true
    feedback.value = '保存失败，请重试'
  }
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
.desktop-pref-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--s-2);
}
.desktop-pref-head h2 { margin: 0; color: var(--text-primary); font-size: var(--fs-title-sm); }
.desktop-pref-status {
  padding: 2px var(--s-2);
  border-radius: var(--r-pill);
  border: 1px solid var(--border-soft);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--fs-label-xs);
}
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
@container (max-width: 640px) {
  .desktop-preferences .desktop-mode-grid.studio-segments[role],
  .desktop-preferences .desktop-page-grid.studio-segments[role] {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
