<template><slot :thumbs="thumbs" /></template>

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

const props = defineProps<{ items: Pick<ArtworkRecord, 'id' | 'image_id'>[]; active: boolean }>()
defineSlots<{ default(props: { thumbs: ReadonlyMap<string, string> }): unknown }>()

const { urls: thumbs, remember, forget, clear: clearThumbnails } = useArtworkThumbnailCache()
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
    onCleanup(() => { controller.abort(); stopReads() })
    const repository = artworkRepository
    const session = imageMediaSession()
    if (!visible || !activated || repository !== repositoryOwner || identity !== previous?.[2]) clear()
    repositoryOwner = repository
    if (!visible || !activated) return
    const entries = props.items.map(item => [item.id, item.image_id] as const)
    // Reuse completed previews only while their record and image remain in this window.
    const nextImages = new Map(entries.map(([id, imageId]) => [String(id), imageId] as const))
    for (const id of thumbs.keys()) {
      if (!nextImages.has(id) || nextImages.get(id) !== imageIds.get(id)) forget(id)
    }
    imageIds = nextImages
    const current = () => !controller.signal.aborted && repository === artworkRepository
      && identity === mediaVisit.value && session === imageMediaSession()
    let next = 0
    async function worker(slot: ReturnType<typeof createImageReadSlot>) {
      while (current() && next < entries.length) {
        const [id, imageId] = entries[next++]
        if (!imageId || thumbs.has(String(id))) continue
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
            if (!current()) return null
            if (!value) {
              // Keep the slot through the actual read and encode. Cancelling only
              // this page's wait must not admit another original into the same slot.
              const blob = await repository.getImage(imageId)
              if (!current()) return null
              if (blob) value = await blobThumbDataUrl(blob)
            }
            return value
          }, { signal: controller.signal, current })
          if (!current()) return
          if (thumbnail?.startsWith('data:image/')) remember(id, thumbnail)
        } catch (error) {
          if (current()) console.warn('history thumbnail unavailable', error)
        }
      }
    }
    void Promise.all(reads.slice(0, entries.length).map(worker))
  }, { immediate: true })
</script>
