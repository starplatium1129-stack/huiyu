<template>
  <Teleport to="body">
    <dialog ref="dialog" class="appearance-dialog" data-fluid-glass="regular" data-liquid-only v-glass-optics aria-labelledby="appearance-title" @close="onClosed" @cancel.prevent="close()" @click="backdropClose">
      <header class="appearance-heading">
        <div>
          <h2 id="appearance-title">{{ shellText(section === 'keyboard' ? 'shortcuts' : 'appearance') }}</h2>
          <template v-if="section === 'appearance'">
            <p class="appearance-save-note" role="status">{{ t(saveNotes[saveState]) }}</p>
            <div v-if="saveState === 'failed' || saveState === 'unconfirmed'" class="tw:flex tw:flex-wrap tw:gap-s-2 tw:mt-s-2">
              <button type="button" class="btn btn-ghost btn-sm" @click="resolveSave('retry')">{{ t('retrySave') }}</button>
              <button v-if="saveState === 'failed'" type="button" class="btn btn-ghost btn-sm" @click="resolveSave('discard')">{{ t('discard') }}</button>
            </div>
          </template>
        </div>
        <button class="btn btn-quiet btn-icon appearance-close" type="button" :aria-label="shellText('close')" autofocus @click="close()"><ArchiveIcon name="close" /></button>
      </header>
      <div ref="content" class="appearance-content" :tabindex="section === 'keyboard' ? 0 : -1" role="region" :aria-label="t(section === 'keyboard' ? 'shortcutList' : 'settings')" :aria-busy="!!request && !panel && !failed">
        <component :is="panel" v-if="request && panel" :section="section" />
        <div v-else class="appearance-feedback">
          <span class="appearance-feedback-mark" aria-hidden="true"><ArchiveIcon :name="section === 'keyboard' ? 'gear' : 'palette'" /></span>
          <p v-if="failed" role="alert">{{ t(retried ? 'panelFailedAgain' : 'panelFailed') }}</p>
          <p v-else role="status">{{ t(section === 'keyboard' ? 'openingShortcuts' : 'openingSettings') }}</p>
          <button v-if="failed" class="btn btn-ghost btn-sm" type="button" @click="retry">{{ t(retried ? 'reloadApp' : 'readAgain') }}</button>
        </div>
      </div>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { appearanceText as t } from '@/i18n/appearance'
import { shellText } from '@/i18n/shell'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch, type Component, type ShallowRef } from 'vue'
import { useRoute } from 'vue-router'
import ArchiveIcon from './visual/ArchiveIcon.vue'
import { appearanceFocusOrigin, appearanceWriter, desktopShortcutAllowed } from '@/composables/useDesktopInteraction'
import { isBackdropClick, useFluidDialog } from '@/composables/useFluidDialog'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import '@/assets/css/appearance-preferences.css'
type AppearanceSection = 'appearance' | 'keyboard'
type AppearanceRequest = { section: AppearanceSection; trigger: HTMLElement | null }
type FocusReturn = { trigger: HTMLElement | null; path: string; version: number }
const panel: ShallowRef<Component | null> = shallowRef(null)
let panelDownload: Promise<{ default: Component }> | null = null, disposed = false
const request = shallowRef<AppearanceRequest>()
const section = computed(() => request.value?.section ?? 'appearance')
const failed = ref(false), retried = ref(false)
const saveState = appearanceWriter.state
const saveNotes = { idle: 'saveIdle', saving: 'saving', saved: 'saved', failed: 'saveFailed', unconfirmed: 'saveUnconfirmed' } as const
const dialog = ref<HTMLDialogElement | null>(null), content = ref<HTMLElement | null>(null)
const route = useRoute()
let opening = 0
let focusReturn: FocusReturn | null = null
const fluidDialog = useFluidDialog(dialog)
async function open(section: AppearanceSection, trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null) {
  if (disposed) return
  focusReturn = null
  const version = ++opening, wasOpen = !!dialog.value?.open
  const changingSection = request.value?.section !== section
  const focusInside = !!content.value?.contains(document.activeElement)
  const origin = wasOpen ? request.value?.trigger ?? null : trigger
  // The frame opens independently of its lazy content and retains the first origin.
  request.value = { section, trigger: origin }
  if (!failed.value) void loadPanel()
  await nextTick()
  if (disposed || version !== opening || !request.value) return
  fluidDialog.open(appearanceFocusOrigin(origin))
  // A hidden native dialog retains its previous scroll position until showModal.
  if (changingSection && content.value) content.value.scrollTop = 0
  if (wasOpen && focusInside && document.activeElement === document.body) {
    dialog.value?.querySelector<HTMLButtonElement>('.appearance-close')?.focus({ preventScroll: true })
  }
}
async function loadPanel() {
  if (panel.value || panelDownload || disposed) return
  failed.value = false
  panelDownload = import('./AppearancePreferencesPanel.vue')
  try {
    const loaded = await panelDownload
    // Closing or changing route cancels intent, while a late module may warm the cache.
    if (!disposed) panel.value = loaded.default
  } catch { if (!disposed) failed.value = true }
  finally { panelDownload = null }
}
async function resolveSave(action: 'retry' | 'discard') {
  appearanceWriter[action]()
  await nextTick()
  // Retry and discard can remove the focused recovery controls.
  if (dialog.value?.open && document.activeElement === document.body)
    dialog.value.querySelector<HTMLButtonElement>('.appearance-close')?.focus({ preventScroll: true })
}
function retry() {
  if (disposed || !request.value || !failed.value || panelDownload) return
  if (retried.value) { window.location.reload(); return }
  retried.value = true
  content.value?.focus({ preventScroll: true })
  void loadPanel()
}
async function close(restoreFocus = true) {
  const origin = request.value?.trigger
  const path = route.fullPath, version = ++opening
  const ticket = focusReturn = restoreFocus && origin !== undefined ? { trigger: origin, path, version } : null
  request.value = undefined
  fluidDialog.close()
  if (!ticket) return
  await nextTick()
  restoreClosingFocus(ticket)
}
function restoreClosingFocus(ticket = focusReturn) {
  const active = document.activeElement
  const lostFocus = active === document.body || (active instanceof Node && dialog.value?.contains(active))
  // Responsive navigation can replace the trigger. A new opening or route owns focus.
  if (ticket && focusReturn === ticket && !disposed && opening === ticket.version && route.fullPath === ticket.path
    && !request.value && !dialog.value?.open && lostFocus)
    appearanceFocusOrigin(ticket.trigger)?.focus({ preventScroll: true })
}
function onClosed() {
  // Ignore a queued close from the previous opening of this same native dialog.
  if (dialog.value?.open) return
  if (request.value) opening++
  request.value = undefined
  // Native Escape can retain focus inside the closed dialog until after this event.
  restoreClosingFocus()
}
function backdropClose(event: MouseEvent) {
  if (isBackdropClick(event, dialog.value)) close()
}
defineExpose({ open })
function keyboard(event: KeyboardEvent) {
  const current = dialog.value
  if (current?.open) {
    if (event.key === 'F1' && !event.ctrlKey && !event.shiftKey && desktopShortcutAllowed(event)
      && event.target instanceof Node && current.contains(event.target)) {
      event.preventDefault(); void open('keyboard')
    }
  } else if (event.key === 'Escape' && desktopShortcutAllowed(event) && request.value) {
    event.preventDefault(); close()
  }
}
watch(() => route.fullPath, () => { if (request.value) close(false) }, { flush: 'sync' })
onMounted(() => {
  window.addEventListener('keydown', keyboard, true)
})
onUnmounted(() => {
  disposed = true
  focusReturn = null
  opening++
  window.removeEventListener('keydown', keyboard, true)
})
</script>
