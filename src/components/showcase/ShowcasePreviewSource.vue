<template>
  <slot :image="image" :loaded="loaded" :failed="failed" :preview="preview" :preview-ready="previewReady" />
</template>

<script lang="ts">
import { computed, onActivated, onDeactivated, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { resolveRuntimeUrl, runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { tUiControls } from '@/i18n/uiControls'

interface ImageObserver {
  visible: (value: boolean) => void
  resize: (width: number, height: number) => void
  density: () => void
}

// A page can contain many cards, so share observers and the image-work budget.
const CARD_WIDTH = 560
const MAX_PREVIEW_WIDTH = 3360
const PREVIEW_TIERS = [256, 560, 1280, 1680, 2240, 2800, 3360] as const
const MAX_CONCURRENT_WORKERS = 6
const SCROLL_ACTIVE_WINDOW_MS = 80
const SCROLL_SETTLE_MS = 48
const observed = new Map<Element, ImageObserver>()
const inViewport = new Set<Element>()
let intersection: IntersectionObserver | undefined, resize: ResizeObserver | undefined
let densityQuery: MediaQueryList | undefined, workers = 0
let lastScrollAt = -Infinity
const waiting = new Set<() => void>()
interface CachedPreview { url: string; width: number; bytes: number; readers: number }
const previewCache = new Map<string, CachedPreview>()
let cacheBytes = 0
function onPageScroll() { lastScrollAt = performance.now() }
function evictPreview(key: string, entry: CachedPreview) {
  if (previewCache.get(key) !== entry) return
  previewCache.delete(key); cacheBytes -= entry.bytes
  if (!entry.readers) URL.revokeObjectURL(entry.url)
}
function trimPreviews() {
  for (const [key, entry] of previewCache) {
    if (previewCache.size <= 48 && cacheBytes <= 24 * 1024 * 1024) break
    if (!entry.readers) evictPreview(key, entry)
  }
}
async function leasePreview(source: string, width: number, signal: AbortSignal) {
  const key = JSON.stringify([runtimeResourceIdentity(), source, width])
  let entry = previewCache.get(key)
  if (!entry) {
    const result = await createPreview(source, width, signal)
    signal.throwIfAborted()
    if (!result) return
    entry = previewCache.get(key)
    if (!entry) {
      entry = { url: URL.createObjectURL(result.blob), width: result.width, bytes: result.blob.size, readers: 0 }
      cacheBytes += entry.bytes
    }
  }
  const current = entry
  previewCache.delete(key); previewCache.set(key, current)
  current.readers++
  trimPreviews()
  return {
    url: current.url, width: current.width,
    invalidate: () => evictPreview(key, current),
    release() {
      if (--current.readers === 0 && previewCache.get(key) !== current) URL.revokeObjectURL(current.url)
      trimPreviews()
    },
  }
}

function watchDensity() {
  densityQuery?.removeEventListener('change', densityChanged)
  densityQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
  densityQuery.addEventListener('change', densityChanged)
}
function densityChanged() {
  watchDensity()
  for (const observer of observed.values()) observer.density()
}
function visibilityChanged() {
  for (const element of inViewport) observed.get(element)?.visible(!document.hidden)
}
function observeImage(element: HTMLImageElement, observer: ImageObserver) {
  if (!observed.size) {
    document.addEventListener('visibilitychange', visibilityChanged)
    window.addEventListener('scroll', onPageScroll, { passive: true, capture: true })
  }
  observed.set(element, observer)
  intersection ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const owner = observed.get(entry.target)
      if (!owner) continue
      if (entry.isIntersecting) inViewport.add(entry.target)
      else inViewport.delete(entry.target)
      owner.visible(entry.isIntersecting && !document.hidden)
    }
  })
  resize ??= new ResizeObserver(entries => {
    for (const entry of entries) observed.get(entry.target)?.resize(entry.contentRect.width, entry.contentRect.height)
  })
  if (!densityQuery) watchDensity()
  intersection.observe(element); resize.observe(element)
}
function unobserveImage(element: HTMLImageElement) {
  observed.delete(element); inViewport.delete(element); intersection?.unobserve(element); resize?.unobserve(element)
  if (observed.size) return
  document.removeEventListener('visibilitychange', visibilityChanged)
  window.removeEventListener('scroll', onPageScroll, true)
  intersection?.disconnect(); resize?.disconnect(); intersection = undefined; resize = undefined
  densityQuery?.removeEventListener('change', densityChanged); densityQuery = undefined
}
async function acquire(signal: AbortSignal) {
  signal.throwIfAborted()
  if (workers < MAX_CONCURRENT_WORKERS) { workers++; return }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { waiting.delete(ready); signal.removeEventListener('abort', abort) }
    const ready = () => { if (workers < MAX_CONCURRENT_WORKERS) { cleanup(); workers++; resolve() } }
    const abort = () => { cleanup(); reject(signal.reason) }
    waiting.add(ready); signal.addEventListener('abort', abort, { once: true })
  })
}
async function createPreview(source: string, width: number, signal: AbortSignal) {
  await acquire(signal)
  try {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    const url = new URL(source, window.location.href)
    url.searchParams.set('preview', String(Math.min(width, MAX_PREVIEW_WIDTH)))
    const response = await runtimeFetch(url.href, { signal: bounded, priority: 'low' } as RequestInit)
    if (!response.ok) throw new Error(tUiControls('previewUnavailable'))
    const providedWidth = Number(response.headers.get('X-Huiyu-Preview-Width'))
    // Older/static-only gateways may ignore the range of display sizes.
    // Keep the existing thumbnail without pulling the original into a card.
    if (!(providedWidth > 0 && providedWidth <= width)) {
      await response.body?.cancel().catch(() => {})
      return
    }
    const blob = await response.blob()
    bounded.throwIfAborted()
    return { blob, width: providedWidth }
  } finally {
    workers--
    for (const ready of waiting) ready()
  }
}

/** Keep the thumbnail painted while a visible card gets display-sized pixels. */
function useShowcaseCardPreview(thumbnail: MaybeRefOrGetter<string>, original: MaybeRefOrGetter<string>,
  fit: () => 'contain' | 'cover', responsiveLandscape: () => boolean) {
  const previewSrc = ref(''), previewReady = ref(false)
  const source = computed(() => resolveRuntimeUrl(toValue(original)))
  let image: HTMLImageElement | undefined, active = true, visible = false, watching = false
  let boxWidth = 0, boxHeight = 0, satisfied = 0, failed = 0
  let request: AbortController | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let lease: Awaited<ReturnType<typeof leasePreview>>
  const retired = new Set<NonNullable<typeof lease>>()
  function releaseRetired() {
    for (const entry of retired) entry.release()
    retired.clear()
  }
  function cancelSettle() {
    if (settleTimer !== undefined) { clearTimeout(settleTimer); settleTimer = undefined }
  }

  function clearPreview() {
    cancelSettle()
    request?.abort(); request = undefined; satisfied = 0
    lease?.release(); lease = undefined
    releaseRetired(); previewSrc.value = ''; previewReady.value = false
  }
  function stopWatching() {
    if (image && watching) unobserveImage(image)
    watching = false; visible = false; boxWidth = boxHeight = 0
    clearPreview()
  }
  function previewTier() {
    if (!image || !boxWidth || !boxHeight || !image.naturalHeight) return 0
    const ratio = image.naturalWidth / image.naturalHeight
    const width = fit() === 'cover' ? Math.max(boxWidth, boxHeight * ratio) : Math.min(boxWidth, boxHeight * ratio)
    const pixels = width * (window.devicePixelRatio || 1)
    const required = pixels * 1.06 // Keep room for the card's hover zoom.
    if (required <= image.naturalWidth) return 0
    if (!responsiveLandscape()) {
      return required <= 256 ? 256 : CARD_WIDTH
    }
    for (const tier of PREVIEW_TIERS) {
      if (required <= tier) return tier
    }
    return MAX_PREVIEW_WIDTH
  }
  function requestPreview() {
    if (!active || !visible || request || !image || !source.value) return
    const width = previewTier(), currentImage = image, currentSource = source.value
    if (width <= Math.max(currentImage.naturalWidth, satisfied, failed)) return
    const controller = new AbortController()
    request = controller
    void leasePreview(currentSource, width, controller.signal).then(result => {
      if (!result) { if (!controller.signal.aborted && request === controller) failed = width; return }
      if (controller.signal.aborted || request !== controller || !active || !visible
        || image !== currentImage || source.value !== currentSource) {
        result.release(); return
      }
      // The runtime never upscales. A smaller response exhausts this source;
      // keep the sharper layer if the original is no larger than its thumbnail.
      satisfied = result.width < width ? Infinity : width
      if (result.width <= Math.max(currentImage.naturalWidth, lease?.width ?? 0)) {
        result.release()
        return
      }
      if (lease) retired.add(lease)
      lease = result
      previewReady.value = false
      previewSrc.value = result.url
    }).catch(() => {
      if (!controller.signal.aborted && request === controller) failed = width
    }).finally(() => {
      if (request !== controller) return
      request = undefined
      // A larger layout may have arrived while the previous image was decoding.
      if (!controller.signal.aborted && previewTier() > width) requestPreview()
    })
  }
  function beginWatching() {
    if (!active || !image || !source.value || watching) return
    watching = true
    observeImage(image, {
      visible(value) {
        visible = value
        if (value) {
          cancelSettle()
          const scrolling = performance.now() - lastScrollAt < SCROLL_ACTIVE_WINDOW_MS
          if (scrolling) {
            settleTimer = setTimeout(() => { settleTimer = undefined; requestPreview() }, SCROLL_SETTLE_MS)
          } else {
            requestPreview()
          }
        } else { failed = 0; clearPreview() }
      },
      resize(width, height) {
        boxWidth = width; boxHeight = height
        if (visible && settleTimer === undefined) requestPreview()
      },
      density: requestPreview,
    })
  }
  function attach(element: HTMLImageElement) {
    if (image !== element) { stopWatching(); image = element; failed = 0 }
    beginWatching()
  }
  async function onPreviewLoad(event: Event) {
    const target = event.target
    if (!(target instanceof HTMLImageElement) || target.getAttribute('src') !== previewSrc.value) return
    const current = lease
    try { await target.decode() }
    catch { if (current === lease) failPreviewImage(target); return }
    if (current !== lease || !target.isConnected) return
    previewReady.value = true
    releaseRetired()
  }
  function onPreviewError(event: Event) {
    failPreviewImage(event.target)
  }
  function failPreviewImage(target: EventTarget | null) {
    if (!(target instanceof HTMLImageElement) || target.getAttribute('src') !== previewSrc.value) return
    failed = previewTier()
    lease?.invalidate()
    clearPreview()
  }
  watch([source, () => resolveRuntimeUrl(toValue(thumbnail)), runtimeResourceIdentity], ([, thumb, identity], previous) => {
    stopWatching(); failed = 0
    if (previous && (thumb !== previous[1] || identity !== previous[2])) image = undefined
    else beginWatching()
  }, { flush: 'sync' })
  onDeactivated(() => { active = false; stopWatching() })
  onActivated(() => { active = true; beginWatching() })
  onScopeDispose(() => { active = false; stopWatching(); image = undefined })
  return { attach, preview: computed(() => ({ src: previewSrc.value, onLoad: onPreviewLoad, onError: onPreviewError })), previewReady }
}
</script>

<script setup lang="ts">
import { useRuntimeImage } from '@/composables/useRuntimeImage'

const props = withDefaults(defineProps<{ src?: string; fullSrc?: string; fit?: 'contain' | 'cover'; responsiveLandscape?: boolean }>(), { src: '', fullSrc: '', fit: 'contain' })
const emit = defineEmits<{ load: [event: Event] }>()
const { image: thumbnail, loaded, failed } = useRuntimeImage(() => props.src)
const { attach, preview, previewReady } = useShowcaseCardPreview(() => props.src, () => props.fullSrc, () => props.fit, () => props.responsiveLandscape)
const image = computed(() => ({ ...thumbnail.value, onLoad: (event: Event) => {
  if (!thumbnail.value.onLoad(event)) return
  attach(event.target as HTMLImageElement)
  emit('load', event)
} }))
</script>
