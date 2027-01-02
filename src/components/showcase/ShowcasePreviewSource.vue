<template>
  <slot :image="image" :loaded="loaded" :failed="failed" :preview="preview" :preview-ready="previewReady" />
</template>

<script lang="ts">
import { computed, onActivated, onDeactivated, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter } from 'vue'
import { resolveRuntimeUrl, runtimeFetch, runtimeResourceCors, runtimeResourceIdentity } from '@/platform/runtimeUrl'

interface ImageObserver {
  visible: (value: boolean) => void
  resize: (width: number, height: number) => void
  density: () => void
}

// Quantized tiers aligned with the Blood gateway allowlist and native 1216x832 / 832x1216 assets.
const DIRECT_PREVIEW_WIDTH = 1280
const MAX_PREVIEW_WIDTH = 3360
const PREVIEW_TIERS = [256, 560, 1280, 1680, 2240, 2800, 3360] as const
const SCROLL_ACTIVE_WINDOW_MS = 80
const SCROLL_SETTLE_MS = 48
const observed = new Map<Element, ImageObserver>()
const inViewport = new Set<Element>()
const previewSupport = new Map<string, Promise<boolean>>()
const previewSupportedOrigins = ref<Record<string, boolean>>({})
let intersection: IntersectionObserver | undefined, resize: ResizeObserver | undefined
let densityQuery: MediaQueryList | undefined
let lastScrollAt = -Infinity

export function markShowcasePreviewSupported(identity = runtimeResourceIdentity()): void {
  if (previewSupportedOrigins.value[identity] === true) return
  previewSupportedOrigins.value = { ...previewSupportedOrigins.value, [identity]: true }
  previewSupport.set(identity, Promise.resolve(true))
}

function onPageScroll() { lastScrollAt = performance.now() }

function buildPreviewUrl(source: string, width: number): string {
  const url = new URL(source, window.location.href)
  url.searchParams.set('preview', String(Math.min(width, MAX_PREVIEW_WIDTH)))
  return url.href
}

// Probe `?preview=` support once per runtime origin via HEAD (0-byte body) so
// cards can load native `<img>` directly through WebView2's immutable HTTP cache
// without per-card fetch/Blob/ObjectURL overhead, while still guarding older
// static-only gateways from pulling multi-MB originals into cards.
function checkPreviewSupport(sampleUrl: string): Promise<boolean> {
  const identity = runtimeResourceIdentity()
  const cached = previewSupport.get(identity)
  if (cached) return cached
  let definitive = false
  const pending = (async () => {
    try {
      const response = await runtimeFetch(sampleUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) return false
      definitive = true
      const provided = Number(response.headers.get('X-Huiyu-Preview-Width'))
      return Number.isFinite(provided) && provided > 0
    } catch {
      return false
    }
  })()
  previewSupport.set(identity, pending)
  void pending.then(ok => {
    if (ok) {
      if (previewSupportedOrigins.value[identity] !== true) {
        previewSupportedOrigins.value = { ...previewSupportedOrigins.value, [identity]: true }
      }
      return
    }
    if (!definitive && previewSupport.get(identity) === pending) {
      previewSupport.delete(identity)
    }
  })
  return pending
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
  }, { rootMargin: '160px 0px' })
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

/** Keep the thumbnail painted while a visible card gets display-sized pixels via native <img>. */
function useShowcaseCardPreview(
  thumbnail: MaybeRefOrGetter<string>,
  original: MaybeRefOrGetter<string>,
  fit: () => 'contain' | 'cover',
) {
  const previewSrc = ref(''), previewReady = ref(false)
  const source = computed(() => resolveRuntimeUrl(toValue(original)))
  let image: HTMLImageElement | undefined, active = true, visible = false, watching = false
  let boxWidth = 0, boxHeight = 0, requestedTier = 0, satisfied = 0, failed = 0
  let token = 0
  let settleTimer: ReturnType<typeof setTimeout> | undefined

  function cancelSettle() {
    if (settleTimer !== undefined) { clearTimeout(settleTimer); settleTimer = undefined }
  }
  function clearPreview() {
    cancelSettle()
    token++
    requestedTier = 0
    satisfied = 0
    previewSrc.value = ''
    previewReady.value = false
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
    for (const tier of PREVIEW_TIERS) {
      if (required <= tier) return tier
    }
    return MAX_PREVIEW_WIDTH
  }
  function requestPreview() {
    if (!active || !visible || !image || !source.value) return
    const width = previewTier(), currentImage = image, currentSource = source.value
    if (width <= Math.max(currentImage.naturalWidth, requestedTier, satisfied, failed)) return
    const nextUrl = buildPreviewUrl(currentSource, width)
    const currentToken = ++token
    requestedTier = width
    void checkPreviewSupport(nextUrl).then(supported => {
      if (currentToken !== token || !active || !visible || image !== currentImage || source.value !== currentSource) return
      if (!supported) {
        requestedTier = 0
        failed = width
        return
      }
      if (previewSrc.value === nextUrl) return
      previewReady.value = false
      previewSrc.value = nextUrl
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
    const currentToken = token
    const expectedSrc = previewSrc.value
    try { await target.decode() }
    catch { if (currentToken === token) failPreviewImage(target); return }
    if (currentToken !== token || previewSrc.value !== expectedSrc || !active || !visible) return
    if (target.naturalWidth > 0 && target.naturalWidth < requestedTier) satisfied = Infinity
    else satisfied = requestedTier
    previewReady.value = true
    if (previewTier() > satisfied) requestPreview()
  }
  function onPreviewError(event: Event) {
    failPreviewImage(event.target)
  }
  function failPreviewImage(target: EventTarget | null) {
    if (!(target instanceof HTMLImageElement) || target.getAttribute('src') !== previewSrc.value) return
    failed = Math.max(failed, requestedTier, previewTier())
    clearPreview()
  }
  watch([source, () => toValue(thumbnail), runtimeResourceIdentity], ([, thumb, identity], previous) => {
    stopWatching(); failed = 0
    if (previous && (thumb !== previous[1] || identity !== previous[2])) image = undefined
    else beginWatching()
  }, { flush: 'sync' })
  onDeactivated(() => { active = false; stopWatching() })
  onActivated(() => { active = true; beginWatching() })
  onScopeDispose(() => { active = false; stopWatching(); image = undefined })
  return {
    attach,
    preview: computed(() => ({
      src: previewSrc.value,
      crossorigin: runtimeResourceCors(),
      onLoad: onPreviewLoad,
      onError: onPreviewError,
    })),
    previewReady,
  }
}
</script>

<script setup lang="ts">
import { useRuntimeImage } from '@/composables/useRuntimeImage'

const props = withDefaults(defineProps<{ src?: string; fullSrc?: string; fit?: 'contain' | 'cover'; responsiveLandscape?: boolean }>(), { src: '', fullSrc: '', fit: 'contain', responsiveLandscape: true })
const emit = defineEmits<{ load: [event: Event] }>()
const resolvedFullSrc = computed(() => resolveRuntimeUrl(props.fullSrc))
const directFallback = ref(false)
// Decide direct single-<img> high-res mount when inputs initialize so already-loading
// thumbs never restart mid-flight, while every card mounted after capability detection
// (including card #1 when manifest.json advertises X-Huiyu-Preview-Support: 1) skips
// the redundant 480px thumb request and second <img> overlay completely.
const useDirectMount = ref(false)
watch([() => props.src, resolvedFullSrc, runtimeResourceIdentity], ([, fullUrl, identity]) => {
  directFallback.value = false
  useDirectMount.value = Boolean(fullUrl) && previewSupportedOrigins.value[identity] === true
  if (fullUrl && previewSupportedOrigins.value[identity] !== true) {
    void checkPreviewSupport(buildPreviewUrl(fullUrl, DIRECT_PREVIEW_WIDTH))
  }
}, { immediate: true, flush: 'sync' })

const primarySource = computed(() =>
  useDirectMount.value && !directFallback.value && resolvedFullSrc.value
    ? buildPreviewUrl(resolvedFullSrc.value, DIRECT_PREVIEW_WIDTH)
    : props.src
)
const { image: thumbnail, loaded, failed } = useRuntimeImage(primarySource)
const { attach, preview, previewReady } = useShowcaseCardPreview(primarySource, () => props.fullSrc, () => props.fit)
const image = computed(() => ({
  ...thumbnail.value,
  onLoad: (event: Event) => {
    if (!thumbnail.value.onLoad(event)) return
    attach(event.target as HTMLImageElement)
    emit('load', event)
  },
  onError: (event: Event) => {
    const target = event.target
    if (
      useDirectMount.value && !directFallback.value && props.src
      && target instanceof HTMLImageElement && target.getAttribute('src') === thumbnail.value.src
    ) {
      directFallback.value = true
      return
    }
    thumbnail.value.onError(event)
  },
}))
</script>
