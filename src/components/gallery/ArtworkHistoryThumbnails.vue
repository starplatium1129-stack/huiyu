<template><slot :thumbs="thumbs" :reject-thumbnail="rejectThumbnail" /></template>

<script setup lang="ts">
import { onActivated, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { artworkRepository } from '@/storage/artworkRepository'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import type { ArtworkRecord } from '@/types/artwork'
import { blobThumbDataUrl } from '@/utils/imageThumb'
import { createImageReadSlot } from '@/utils/imageMedia'
import { useArtworkThumbnailCache } from '@/composables/gallery/useArtworkThumbnailCache'

const props = defineProps<{ items: Pick<ArtworkRecord, 'id' | 'image_id'>[]; active: boolean; demand?: ReadonlySet<string> }>()
defineSlots<{ default(props: { thumbs: ReadonlyMap<string, string>; rejectThumbnail: typeof rejectThumbnail }): unknown }>()

const { urls: thumbs, remember, forget, invalidate, trim, clear: clearThumbnails } = useArtworkThumbnailCache(
  props.demand ? () => props.demand! : undefined,
)
function rejectThumbnail(id: ArtworkRecord['id'], event: Event) {
  const image = event.currentTarget as HTMLImageElement
  if (image.complete && !image.naturalWidth) invalidate(id, image.currentSrc || image.src)
}
let imageIds = new Map<string, string | undefined>()
let repositoryOwner = artworkRepository
const reads = [createImageReadSlot(), createImageReadSlot()]
const mediaVisit = ref(0)
let mediaSession = imageMediaSession()
function stopReads() { for (const slot of reads) slot.stop() }
function refreshSession() {
  const next = imageMediaSession()
  if (next === mediaSession) return
  mediaSession = next; mediaVisit.value++; stopReads()
}
const stopRuntime = onRuntimeChange(refreshSession)
watch(runtimeResourceIdentity, refreshSession, { flush: 'sync' })
function clear() {
  clearThumbnails()
  imageIds.clear()
}
onScopeDispose(() => { stopRuntime(); stopReads(); clear() })
const pageActive = ref(true)
onActivated(() => { pageActive.value = true })
onDeactivated(() => { pageActive.value = false })
// History metadata can refresh without changing any displayed image.
watch([() => props.active, pageActive, mediaVisit, () => JSON.stringify(props.items.map(item => [item.id, item.image_id]))],
  ([visible, activated, identity], previous, onCleanup) => {
    const controller = new AbortController()
    let stopDemand: (() => void) | undefined
    onCleanup(() => { stopDemand?.(); controller.abort(); stopReads() })
    const repository = artworkRepository
    const session = imageMediaSession()
    if (!activated || (!visible && !props.demand) || repository !== repositoryOwner || identity !== previous?.[2]) clear()
    repositoryOwner = repository
    if (!activated) return
    const entries = props.items.map(item => [item.id, item.image_id] as const)
    // Reuse completed previews only while their record and image remain in this window.
    const nextImages = new Map(entries.map(([id, imageId]) => [String(id), imageId] as const))
    for (const id of thumbs.keys()) {
      if (!nextImages.has(id) || nextImages.get(id) !== imageIds.get(id)) forget(id)
    }
    imageIds = nextImages
    if (!visible) { trim(); return }
    const current = () => !controller.signal.aborted && repository === artworkRepository
      && identity === mediaVisit.value && session === imageMediaSession()
    const busy = new Map<ReturnType<typeof createImageReadSlot>, string>()
    const attempted = new Set<string>()
    let next = 0, queue = entries, started = false
    async function worker(slot: ReturnType<typeof createImageReadSlot>) {
      while (current() && next < queue.length) {
        const [id, imageId] = queue[next++]
        if (!imageId || thumbs.has(String(id))) continue
        busy.set(slot, String(id))
        attempted.add(String(id))
        try {
          const thumbnail = await slot.read(async signal => {
            let value: string | null = null
            if (repository.getImageDerivative) {
              const lease = await repository.getImageDerivative(imageId, undefined, signal).catch(() => null)
              if (lease) {
                if (signal.aborted || !current()) lease.release()
                else remember(id, lease)
                return null
              }
            } else value = await repository.getThumbnail(imageId).catch(() => null)
            if (!current() || signal.aborted) return null
            if (!value) {
              // Keep the slot through the actual read and encode. Cancelling only
              // this page's wait must not admit another original into the same slot.
              const blob = await repository.getImage(imageId, signal)
              if (!current() || signal.aborted) return null
              if (blob) value = await blobThumbDataUrl(blob, undefined, undefined, signal)
            }
            return value
          }, { signal: controller.signal, current })
          if (!current()) return
          if (thumbnail?.startsWith('data:image/')) remember(id, thumbnail)
        } catch (error) {
          if (current()) console.warn('history thumbnail unavailable', error)
        } finally { busy.delete(slot) }
      }
    }
    // Viewport changes must not restart reads that are still useful. Failed
    // cards retry on a new visit rather than looping while they stay visible.
    stopDemand = watch(() => props.demand, (demand, _, cleanup) => {
      if (demand) {
        for (const id of attempted) if (!demand.has(id)) attempted.delete(id)
        for (const [slot, id] of busy) if (!demand.has(id)) slot.stop()
        trim()
      }
      queue = []
      next = 0
      if (demand?.size === 0) return
      function start() {
        started = true
        queue = demand ? entries.filter(([id]) => demand.has(String(id)) && !attempted.has(String(id))) : entries
        for (const slot of reads) if (!busy.has(slot) && next < queue.length) void worker(slot)
      }
      // Read the first viewport immediately. While scrubbing, let transient
      // cards pass without starting a full decode that will be thrown away.
      if (!started || !demand) start()
      else {
        const timer = setTimeout(start, 64)
        cleanup(() => clearTimeout(timer))
      }
    }, { immediate: true })
  }, { immediate: true })
</script>
