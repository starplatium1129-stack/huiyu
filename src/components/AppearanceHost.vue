<template>
  <component :is="panel" v-if="panel" ref="preferences" />
</template>

<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, shallowRef, type Component } from 'vue'
import { useRoute } from 'vue-router'
import { useToast } from '@/composables/useToast'
import { beginDialogOpening } from '@/composables/pendingDialog'

type Section = 'appearance' | 'keyboard'
const panel = shallowRef<Component>()
const preferences = ref<{ open: (section: Section, trigger: HTMLElement | null) => void }>()
const route = useRoute()
const toast = useToast()
let download: Promise<{ default: Component }> | undefined
let pending: ReturnType<typeof beginDialogOpening> | undefined

async function open(section: Section) {
  const request = pending = beginDialogOpening(() => route.fullPath)
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  try {
    download ??= import('./AppearancePreferences.vue').catch(error => { download = undefined; throw error })
    const component = await download
    if (request.signal.aborted) return
    panel.value = component.default
    await nextTick()
    if (!request.signal.aborted) preferences.value?.open(section, trigger)
  } catch {
    if (!request.signal.aborted) {
      void import('@/i18n/appearance')
        .then(({ appearanceText }) => toast.warning(appearanceText('openSettingsFailed')))
        .catch(() => {})
    }
  } finally {
    request.finish()
    if (pending === request) pending = undefined
  }
}
function appearance(event: Event) { void open((event as CustomEvent).detail?.section === 'keyboard' ? 'keyboard' : 'appearance') }
function keyboardHelp() { void open('keyboard') }
onMounted(() => {
  window.addEventListener('atelier:appearance-open', appearance)
  window.addEventListener('atelier:keyboard-help', keyboardHelp)
})
onUnmounted(() => {
  pending?.finish()
  window.removeEventListener('atelier:appearance-open', appearance)
  window.removeEventListener('atelier:keyboard-help', keyboardHelp)
})
</script>
