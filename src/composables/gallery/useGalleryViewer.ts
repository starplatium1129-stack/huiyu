import { computed, onDeactivated, onUnmounted, ref, shallowRef, watch, type Ref } from 'vue'
import { artworkRepository } from '@/storage/artworkRepository'
import { useOriginalImage } from '../useOriginalImage'
import type { ArtworkRecord } from '@/types/artwork'
import { artworkIndexById, readGalleryThumbnail, safeImageUrl, sameArtworkMedia } from './galleryHelpers'
import type { ArtworkDerivativeLease } from '@/application/artwork/artworkRepository'
import { forgetDecodedImageUrl, markImageUrlDecoded } from '@/composables/useImageViewport'
import { tComposablesGallery } from '@/i18n/composablesGallery'

// Original prefetch is optional; foreground reads must not compete with a hover sweep.
const MAX_ORIGINAL_PREFETCH_READS = 2

/** Gallery owns the image until its enclosing transition actually finishes. */
export function useGalleryViewer(options: {
  history: Ref<ArtworkRecord[]>
  visible: Ref<ArtworkRecord[]>
  hasMore?: Readonly<Ref<boolean>>
  loadMore?: () => Promise<boolean>
  resetControls: () => void
}) {
  const viewerIndex = ref(-1)
  const viewerItemId = ref<string | number | null>(null)
  const original = useOriginalImage()
  const viewerUrl = original.url
  const viewerLoadFailed = computed(() => Boolean(original.error.value))
  const neighborPreviews = shallowRef<Record<string, string>>(Object.create(null))
  const previewMedia = new Map<string, Pick<ArtworkRecord, 'id' | 'image_id' | 'image_url' | 'image_data'>>()
  const previewLeases = new Map<string, ArtworkDerivativeLease>()
  const previewReads = new Map<string, { item: ArtworkRecord; controller: AbortController }>()
  const details = shallowRef<ArtworkRecord | null>(null)
  const current = computed(() => {
    const index = artworkIndexById(options.history.value, viewerItemId.value)
    const item = index >= 0 ? options.history.value[index] : null
    return item?._gallerySummary && details.value?.id === item.id && details.value._galleryRevision === item._galleryRevision
      ? { ...details.value, favorite: item.favorite } : item
  })
  let loadedMedia: ArtworkRecord | null = null
  let disposed = false
  let mediaSuspended = false
  let previewRevision = 0, navigationRevision = 0
  let lastDirection: -1 | 0 | 1 = 0
  let detailsController: AbortController | null = null

  interface PrefetchedOriginal {
    url: string
    owned: boolean
    mediaKey: string
    decoded: boolean
  }
  const prefetchedOriginals = new Map<string, PrefetchedOriginal>()
  const prefetchControllers = new Map<string, AbortController>()

  const mediaKeyOf = (item: Pick<ArtworkRecord, 'image_id' | 'image_url' | 'image_data'> & { _galleryRevision?: number }) =>
    JSON.stringify([item.image_id ?? '', item.image_url ?? '', item.image_data ? item.image_data.length : 0, item._galleryRevision ?? 0])

  function revokePrefetchedEntry(entry: PrefetchedOriginal | undefined) {
    if (!entry) return
    if (entry.owned && entry.url.startsWith('blob:')) {
      forgetDecodedImageUrl(entry.url)
      URL.revokeObjectURL(entry.url)
    }
  }

  function releasePrefetchedOriginals() {
    detailsController?.abort(); detailsController = null
    for (const controller of prefetchControllers.values()) controller.abort()
    prefetchControllers.clear()
    for (const entry of prefetchedOriginals.values()) revokePrefetchedEntry(entry)
    prefetchedOriginals.clear()
  }

  function trimPrefetchedOriginals(maxEntries: number) {
    while (prefetchedOriginals.size > maxEntries) {
      const oldestKey = prefetchedOriginals.keys().next().value
      if (oldestKey === undefined) break
      const oldest = prefetchedOriginals.get(oldestKey)
      prefetchedOriginals.delete(oldestKey)
      revokePrefetchedEntry(oldest)
    }
  }

  /** Preload & pre-decode full-res original on hover/pointerdown or neighbor browsing so viewer opens razor-sharp on frame 1. */
  function prefetchViewerImage(source: ArtworkRecord | null | undefined) {
    if (disposed || mediaSuspended || !source?.image_id) return
    const id = String(source.id)
    const key = mediaKeyOf(source)
    const existing = prefetchedOriginals.get(id)
    if (existing && existing.mediaKey === key) {
      prefetchedOriginals.delete(id)
      prefetchedOriginals.set(id, existing)
      return
    }
    if (existing) {
      prefetchedOriginals.delete(id)
      revokePrefetchedEntry(existing)
    }
    if (prefetchControllers.has(id) || prefetchControllers.size >= MAX_ORIGINAL_PREFETCH_READS) return
    const controller = new AbortController()
    prefetchControllers.set(id, controller)
    const repository = artworkRepository
    const session = original.session.value
    const imageId = source.image_id
    void (async () => {
      let createdUrl = ''
      try {
        const blob = await repository.getImage(imageId, controller.signal)
        if (disposed || mediaSuspended || controller.signal.aborted || !blob?.size
          || repository !== artworkRepository || session !== original.session.value) return
        createdUrl = URL.createObjectURL(blob)
        // Decode offscreen before storing so ZoomableImageViewer paints frame 1 at full sharpness.
        const img = new Image()
        img.src = createdUrl
        if (typeof img.decode === 'function') {
          await img.decode()
        }
        if (disposed || mediaSuspended || controller.signal.aborted
          || repository !== artworkRepository || session !== original.session.value) {
          URL.revokeObjectURL(createdUrl)
          return
        }
        markImageUrlDecoded(createdUrl)
        const prev = prefetchedOriginals.get(id)
        if (prev) revokePrefetchedEntry(prev)
        prefetchedOriginals.set(id, { url: createdUrl, owned: true, mediaKey: key, decoded: true })
        createdUrl = ''
        trimPrefetchedOriginals(6)
      } catch {
        if (createdUrl) URL.revokeObjectURL(createdUrl)
      } finally {
        if (prefetchControllers.get(id) === controller) prefetchControllers.delete(id)
      }
    })()
  }


  function hydrateDetailsOnly(source: ArtworkRecord) {
    if (!source._gallerySummary) return
    detailsController?.abort()
    const controller = new AbortController()
    detailsController = controller
    const repository = artworkRepository
    const session = original.session.value
    const snapshot = { ...source }
    void repository.readArtwork(snapshot.id, controller.signal).then(complete => {
      if (disposed || controller.signal.aborted || detailsController !== controller
        || repository !== artworkRepository || session !== original.session.value
        || !complete || !sameArtworkMedia(current.value ?? undefined, snapshot)) return
      const hydrated = { ...complete, _galleryRevision: snapshot._galleryRevision }
      loadedMedia = hydrated
      details.value = hydrated
    }).catch(() => {})
  }

  function hydratePreviews() {
    if (mediaSuspended) return
    previewRevision++
    const repository = artworkRepository, session = original.session.value
    const center = artworkIndexById(options.visible.value, viewerItemId.value)
    const behind = lastDirection === 0 ? 4 : lastDirection > 0 ? 3 : 5
    const ahead = lastDirection === 0 ? 4 : lastDirection > 0 ? 5 : 3
    const neighbors = viewerIndex.value < 0 || center < 0 ? []
      : options.visible.value.slice(Math.max(0, center - behind), center + ahead + 1)
    const wanted = new Map(neighbors.map(item => [String(item.id), item]))
    // Keep overlapping reads alive so rapid navigation can benefit from prefetch.
    for (const [id, { item, controller }] of previewReads) if (!sameArtworkMedia(wanted.get(id), item)) {
      controller.abort()
      previewReads.delete(id)
    }
    const previous = neighborPreviews.value
    const retained: Record<string, string> = Object.create(null)
    for (const source of neighbors) {
      const id = String(source.id)
      if (sameArtworkMedia(previewMedia.get(id), source) && previous[id]) retained[id] = previous[id]
    }
    for (const id of previewMedia.keys()) if (!Object.hasOwn(retained, id)) {
      previewMedia.delete(id)
      previewLeases.get(id)?.release()
      previewLeases.delete(id)
    }
    const prevKeys = Object.keys(previous)
    const nextKeys = Object.keys(retained)
    const unchanged = prevKeys.length === nextKeys.length && nextKeys.every(key => previous[key] === retained[key])
    if (!unchanged) neighborPreviews.value = retained
    for (const source of neighbors) {
      const id = String(source.id), imageId = source.image_id
      if (retained[id] || previewReads.has(id) || !imageId) continue
      const item = { ...source }
      const controller = new AbortController()
      previewReads.set(id, { item, controller })
      void (async () => {
        let lease: ArtworkDerivativeLease | null = null
        try {
          lease = await readGalleryThumbnail(repository, imageId, 256, controller.signal)
          if (disposed || viewerIndex.value < 0 || controller.signal.aborted || repository !== artworkRepository
            || session !== original.session.value || !lease) return
          const live = options.visible.value.find(candidate => String(candidate.id) === String(item.id))
          if (sameArtworkMedia(live, item)) {
            previewMedia.set(String(item.id), { id: item.id, image_id: item.image_id, image_url: item.image_url, image_data: item.image_data })
            previewLeases.set(String(item.id), lease)
            neighborPreviews.value = Object.assign(Object.create(null), neighborPreviews.value, { [item.id]: lease.url })
            lease = null
          }
        } catch { /* Missing previews stay empty; neighboring originals are never fetched here. */ }
        finally {
          lease?.release()
          if (previewReads.get(id)?.controller === controller) previewReads.delete(id)
        }
      })()
    }
  }

  function releaseImage() {
    original.release()
    loadedMedia = null
    details.value = null
  }

  async function hydrate(source: ArtworkRecord, preserve = false) {
    if (mediaSuspended) return
    let item = { ...source }
    loadedMedia = item
    await original.load({
      preserve,
      current: () => !disposed && viewerIndex.value >= 0 && sameArtworkMedia(current.value ?? undefined, item),
      async read(signal, repository) {
        // When image_id is already on the summary row, fetch image bytes in parallel with
        // detail metadata instead of blocking the picture behind a sequential metadata roundtrip.
        const imagePromise = item.image_id
          ? repository.getImage(item.image_id, signal).catch(() => null)
          : null
        const detailsPromise = item._gallerySummary
          ? repository.readArtwork(item.id, signal).then(complete => {
              if (!signal.aborted && complete && !disposed && viewerIndex.value >= 0
                && sameArtworkMedia(current.value ?? undefined, item)) {
                item = { ...complete, _galleryRevision: item._galleryRevision }
                loadedMedia = { ...item }; details.value = item
              }
              return complete
            })
          : null

        if (imagePromise) {
          const blob = await imagePromise
          signal.throwIfAborted()
          if (blob?.size) {
            if (detailsPromise) void detailsPromise.catch(() => {})
            return blob
          }
        }
        if (detailsPromise) {
          const complete = await detailsPromise
          signal.throwIfAborted()
          if (!complete) throw new Error(tComposablesGallery('gmArtworkMissing'))
        }
        const fallback = safeImageUrl(item.image_url) || (item.image_data?.startsWith('data:image/') ? item.image_data : '')
        try { return (item.image_id ? await repository.getImage(item.image_id, signal) : null) || fallback }
        catch { signal.throwIfAborted(); return fallback }
      },
    })
  }
  async function retryViewerImage() {
    if (!disposed && viewerIndex.value >= 0 && current.value) await hydrate(current.value, true)
  }

  async function openViewer(index: number) {
    const revision = ++navigationRevision
    if (index >= options.visible.value.length && options.hasMore?.value) {
      if (!await options.loadMore?.() || revision !== navigationRevision || disposed || viewerIndex.value < 0) return
    }
    const item = options.visible.value[index]
    if (disposed || !item) return
    const previousIndex = viewerIndex.value
    if (previousIndex < 0) lastDirection = 0
    else if (index !== previousIndex) lastDirection = index > previousIndex ? 1 : -1
    // Double clicks and gesture-viewer change events can select the same image
    // before its original finishes. Keep the owned read until close or a switch.
    const reuseImage = sameArtworkMedia(loadedMedia ?? undefined, item) && Boolean(viewerUrl.value || original.loading.value)
    const id = String(item.id)
    const prefetched = !reuseImage ? prefetchedOriginals.get(id) : undefined
    const canAdoptPrefetched = Boolean(prefetched && prefetched.mediaKey === mediaKeyOf(item) && prefetched.url)
    if (!reuseImage) {
      // Preserve the outgoing decoded original in the prefetch cache so stepping back is instant.
      const outgoing = loadedMedia
      const detached = outgoing && String(outgoing.id) !== id && !original.loading.value ? original.detach() : null
      if (detached && outgoing) {
        const outId = String(outgoing.id)
        const oldCached = prefetchedOriginals.get(outId)
        if (oldCached && oldCached.url !== detached.url) revokePrefetchedEntry(oldCached)
        markImageUrlDecoded(detached.url)
        prefetchedOriginals.delete(outId)
        prefetchedOriginals.set(outId, { url: detached.url, owned: detached.owned, mediaKey: mediaKeyOf(outgoing), decoded: true })
        trimPrefetchedOriginals(6)
      } else if (!canAdoptPrefetched) {
        original.release()
      }
    }
    if (canAdoptPrefetched && prefetched) {
      prefetchedOriginals.delete(id)
      loadedMedia = { ...item }
      original.adopt(prefetched.url, prefetched.owned)
    }
    viewerItemId.value = item.id
    if (details.value?.id !== item.id) details.value = null
    viewerIndex.value = index
    options.resetControls()
    if (canAdoptPrefetched) hydrateDetailsOnly(item)
    else if (!reuseImage) void hydrate(item)
    hydratePreviews()
    // Pre-decode immediate neighbor originals in the navigation direction so left/right clicks paint sharp on frame 1.
    const primaryStep = lastDirection < 0 ? -1 : 1
    prefetchViewerImage(options.visible.value[index + primaryStep])
    prefetchViewerImage(options.visible.value[index - primaryStep])
    if (index >= options.visible.value.length - 5 && options.hasMore?.value) void options.loadMore?.()
  }

  function closeViewer() {
    detailsController?.abort(); detailsController = null
    navigationRevision++; original.stop()
    previewRevision++
    cancelPreviewReads()
    viewerIndex.value = -1
    // Keep image, comparison and metadata intact while the surface leaves.
  }

  function onViewerClosed() {
    // A reversed leave must never clear the image of the reopened viewer.
    if (viewerIndex.value >= 0) return
    viewerItemId.value = null
    releasePreviews()
    releaseImage()
    options.resetControls()
  }

  function releasePreviews() {
    previewRevision++
    cancelPreviewReads()
    for (const lease of previewLeases.values()) lease.release()
    previewLeases.clear()
    previewMedia.clear()
    neighborPreviews.value = Object.create(null)
  }
  function cancelPreviewReads() {
    for (const { controller } of previewReads.values()) controller.abort()
    previewReads.clear()
  }

  function setViewerMediaSuspended(suspended: boolean) {
    mediaSuspended = suspended
    if (suspended) {
      releasePrefetchedOriginals()
      releasePreviews()
      original.release()
      loadedMedia = null
    } else if (!disposed && viewerIndex.value >= 0 && current.value) {
      void hydrate(current.value)
      hydratePreviews()
    }
  }

  function step(delta: number) {
    const next = artworkIndexById(options.visible.value, viewerItemId.value) + delta
    if (viewerIndex.value >= 0 && next >= 0 && (next < options.visible.value.length || options.hasMore?.value)) void openViewer(next)
  }

  watch(options.visible, () => {
    if (viewerIndex.value < 0) return
    const index = artworkIndexById(options.visible.value, viewerItemId.value)
    if (index < 0) closeViewer()
    else viewerIndex.value = index
    hydratePreviews()
  })
  watch(() => { const item = current.value; return item && [item.image_id, item.image_url, item.image_data, item._galleryRevision] }, () => {
    const item = current.value
    const changedDetails = item?._gallerySummary && loadedMedia?._galleryRevision !== item._galleryRevision
    if (viewerIndex.value >= 0 && item && (changedDetails || !sameArtworkMedia(loadedMedia ?? undefined, item))) { void hydrate(item); hydratePreviews() }
  })
  function dispose() { releasePrefetchedOriginals(); closeViewer(); onViewerClosed() }
  watch(original.session, dispose)
  onDeactivated(dispose)
  onUnmounted(() => { disposed = true; dispose() })

  return { viewerIndex, viewerUrl, viewerLoadFailed, retryViewerImage, neighborPreviews, current, openViewer, prefetchViewerImage, closeViewer, onViewerClosed, step, setViewerMediaSuspended, getViewerRevision: () => previewRevision }
}
