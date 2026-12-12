<script setup lang="ts">
import { defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { directorCommandEvent, isDirectorShortcut } from '@/composables/directorCommandEntry'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'

const Command = defineAsyncComponent(() => import('./DirectorCommandDialog.vue'))
const mounted = ref(false)
const request = ref(0)
const trigger = ref<HTMLElement | null>(null)
function open() {
  if (!isLocalStudioHost() || document.querySelector('dialog[open], [aria-modal="true"]')) return false
  trigger.value = document.activeElement instanceof HTMLElement ? document.activeElement : null
  mounted.value = true
  request.value++
  return true
}
function keyboard(event: KeyboardEvent) {
  if (!event.defaultPrevented && !event.repeat && isDirectorShortcut(event) && open()) event.preventDefault()
}
onMounted(() => {
  window.addEventListener(directorCommandEvent, open)
  document.addEventListener('keydown', keyboard)
})
onUnmounted(() => {
  window.removeEventListener(directorCommandEvent, open)
  document.removeEventListener('keydown', keyboard)
})
</script>
<template><Command v-if="mounted" :request="request" :trigger="trigger" /></template>
