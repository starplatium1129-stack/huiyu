<template><span class="character-portrait tw:grid tw:place-items-center tw:w-[48px] tw:h-[60px] tw:flex-none tw:overflow-hidden tw:rounded-md" :data-state="failed || pending || !image.src ? 'placeholder' : 'image'" aria-hidden="true"><img v-if="image.src && !failed && !pending" v-bind="image" class="character-portrait-img tw:block tw:w-full tw:h-full tw:object-cover" :class="{ 'is-ready': ready, 'is-instant': instantReady }" alt="" :loading="eager ? 'eager' : 'lazy'" :decoding="instantReady ? 'sync' : 'async'" /><span v-else class="portrait-initial tw:text-secondary tw:text-body-lg tw:font-semibold">{{ name.slice(0, 1) || t('unknownInitial') }}</span></span></template>
<script lang="ts">
import { runtimeResourceCors } from '@/platform/runtimeUrl'

const MAX_WARMED_PORTRAITS = 240
const warmedPortraits = new Set<string>()
const warmingPortraits = new Set<string>()

export function isPortraitWarmed(url: string | undefined): boolean {
  return Boolean(url && warmedPortraits.has(url))
}

export function warmCharacterPortraits(urls: Iterable<string | undefined>): void {
  if (typeof Image === 'undefined') return
  const cors = runtimeResourceCors()
  for (const url of urls) {
    if (!url || warmedPortraits.has(url) || warmingPortraits.has(url)) continue
    warmingPortraits.add(url)
    const probe = new Image()
    if (cors) probe.crossOrigin = cors
    probe.decoding = 'async'
    probe.setAttribute('fetchpriority', 'low')
    const markReady = () => {
      warmingPortraits.delete(url)
      warmedPortraits.add(url)
      if (warmedPortraits.size > MAX_WARMED_PORTRAITS) {
        const oldest = warmedPortraits.values().next().value
        if (oldest !== undefined) warmedPortraits.delete(oldest)
      }
    }
    probe.onload = () => {
      if (typeof probe.decode === 'function') void probe.decode().catch(() => {}).finally(markReady)
      else markReady()
    }
    probe.onerror = () => { warmingPortraits.delete(url) }
    probe.src = url
  }
}
</script>
<script setup lang="ts">
import { characterLibraryText as t } from '@/i18n/characterLibrary'
import { useRuntimeImage } from '@/composables/useRuntimeImage'

import { computed, ref, watch } from 'vue'
const props = defineProps<{ preview?: string; src?: string; fallback?: string; name: string; eager?: boolean }>()
const sources = computed(() => [...new Set([props.preview, props.src, props.fallback].filter(Boolean))])
const sourceIndex = ref(0)
const source = computed(() => sources.value[sourceIndex.value])
const { image, loaded, failed } = useRuntimeImage(source)
const pending = computed(() => !source.value || source.value.includes('portrait-pending'))
const instantReady = computed(() => Boolean(image.value.src && isPortraitWarmed(image.value.src)))
const ready = computed(() => loaded.value || instantReady.value)
watch(loaded, ok => { if (ok && image.value.src) warmedPortraits.add(image.value.src) }, { flush: 'sync' })
watch(sources, () => { sourceIndex.value = 0 }, { flush: 'sync' })
watch(failed, broken => {
  if (broken && sourceIndex.value + 1 < sources.value.length) sourceIndex.value++
})
</script>
<style scoped>
.character-portrait { border: 1px solid var(--border-soft); background: var(--bg-elevated); }
.character-portrait img { object-position: center 20%; }
.character-portrait-img { opacity: 0; transition: opacity 160ms var(--ease-out); }
.character-portrait-img.is-ready { opacity: 1; }
.character-portrait-img.is-instant { transition: none; }
@media (prefers-reduced-motion: reduce) {
  :root:not([data-motion='full']) .character-portrait-img { transition: none; }
}
:root:is([data-motion='reduce'], [data-motion='reduced'], [data-reduced-motion='true']) .character-portrait-img { transition: none; }
</style>
