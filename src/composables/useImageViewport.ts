import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import { cancelFrame, frame } from 'motion'
import { createFluidMotion } from '@/utils/fluidSpring'
import { prefersReducedMotion } from '@/utils/motionPreference'

const decodedImageUrls = new Set<string>()
export function markImageUrlDecoded(url: string) {
  if (!url) return
  decodedImageUrls.delete(url)
  decodedImageUrls.add(url)
  if (decodedImageUrls.size > 64) {
    const oldest = decodedImageUrls.values().next().value
    if (oldest !== undefined) decodedImageUrls.delete(oldest)
  }
}
export function forgetDecodedImageUrl(url: string) {
  if (url) decodedImageUrls.delete(url)
}
function isImageUrlDecoded(url: string | undefined) {
  if (!url) return false
  return decodedImageUrls.has(url) || decodedImageUrls.has(resolveRuntimeUrl(url))
}

/** Current-picture decoding and explicit recovery; no neighboring loads or retry loop. */
export function useViewerImage(props: Readonly<{
  src: string; previewSrc?: string; imageKey?: string | number; loadFailed?: boolean; reload?: () => Promise<void>
}>, callbacks: { loaded: () => void; error: () => void; reset: () => void; focus: () => void }) {
  const imageEl = ref<HTMLImageElement | null>(null), fullImageEl = ref<HTMLImageElement | null>(null)
  const initialDirectFull = Boolean(props.src && (!props.previewSrc || props.src === props.previewSrc || isImageUrlDecoded(props.src)))
  const displayedSrc = ref(initialDirectFull ? props.src : (props.previewSrc || props.src))
  const fullImageFailed = ref(false), imageReady = ref(initialDirectFull), imageFailed = ref(false)
  const upgradeReady = ref(false), promotingUpgrade = ref(false), holdingFrame = ref(false)
  const imageAttempt = ref(0), fullAttempt = ref(0), imageRevision = ref(0), retrying = ref(false)
  let sourceRevision = 0, retryRevision = 0
  let promoteTimer: ReturnType<typeof setTimeout> | undefined
  let handoffTimer: ReturnType<typeof setTimeout> | undefined
  function clearUpgrade() {
    clearTimeout(promoteTimer)
    clearTimeout(handoffTimer)
    promotingUpgrade.value = false; upgradeReady.value = false
  }
  onBeforeUnmount(() => { sourceRevision++; retryRevision++; clearUpgrade(); holdingFrame.value = false })

  function requestSrc(source: string, attempt: number) {
    const src = resolveRuntimeUrl(source)
    if (!attempt || /^(data:|blob:)/.test(src)) return src
    try { const url = new URL(src, location.href); url.searchParams.set('_imageRetry', String(attempt)); return url.href }
    catch { return src }
  }
  function currentImage(image: EventTarget | null, full = false): image is HTMLImageElement {
    return image instanceof HTMLImageElement && image === (full ? fullImageEl.value : imageEl.value)
      && image.dataset.imageAttempt === String(full ? fullAttempt.value : imageAttempt.value)
      && image.getAttribute('src') === requestSrc(full ? props.src : displayedSrc.value, full ? fullAttempt.value : imageAttempt.value)
  }
  function baseReady() {
    if (promotingUpgrade.value && imageEl.value) void getComputedStyle(imageEl.value).opacity
    imageReady.value = true; imageFailed.value = false; holdingFrame.value = false
    if (displayedSrc.value === props.src) {
      markImageUrlDecoded(props.src)
      fullImageFailed.value = false; retrying.value = false; clearUpgrade()
    }
    callbacks.loaded()
  }
  async function onImageLoad(event: Event) {
    const image = event.target, revision = sourceRevision
    if (!currentImage(image) || !(props.src || props.previewSrc)) return
    const request = image.getAttribute('src')
    const current = () => revision === sourceRevision && image.getAttribute('src') === request && currentImage(image)
    try { if (typeof image.decode === 'function') await image.decode() }
    catch { if (current()) failImage(image); return }
    if (current() && image.currentSrc === image.src && image.naturalWidth && image.naturalHeight) baseReady()
  }
  function onImageError(event: Event) { failImage(event.target) }
  function failImage(image: EventTarget | null) {
    if (!currentImage(image) || !(props.src || props.previewSrc)) return
    holdingFrame.value = false
    // The decoded overlay is still the visible original if the base request fails.
    if (promotingUpgrade.value) return
    if (displayedSrc.value !== props.src) { imageReady.value = false; imageAttempt.value = fullAttempt.value; displayedSrc.value = props.src; return }
    imageReady.value = false; imageFailed.value = true; retrying.value = false
    callbacks.error()
  }
  function failFullImage() { clearUpgrade(); fullImageFailed.value = true; retrying.value = false; callbacks.error() }
  function onFullImageError(event: Event) {
    if (currentImage(event.target, true)) failFullImage()
  }
  async function upgradeImage(event: Event) {
    const image = event.target, revision = sourceRevision
    if (!currentImage(image, true)) return
    const source = image.getAttribute('src'), identity = runtimeResourceIdentity(), attempt = fullAttempt.value
    const current = () => revision === sourceRevision && identity === runtimeResourceIdentity() && attempt === fullAttempt.value
      && image.getAttribute('src') === source && currentImage(image, true)
    try { if (typeof image.decode === 'function') await image.decode() }
    catch { if (current()) failFullImage(); return }
    // Native event targets may be cleared after dispatch; retain the decoded node.
    if (current() && image.complete && image.naturalWidth && image.naturalHeight) {
      markImageUrlDecoded(props.src)
      const promote = () => {
        if (!current()) return
        const settle = () => {
          const base = imageEl.value
          if (!promotingUpgrade.value || !current()) return
          if (currentImage(base) && base.complete && base.currentSrc === base.src && base.naturalWidth && base.naturalHeight) baseReady()
        }
        promotingUpgrade.value = true; upgradeReady.value = true
        imageAttempt.value = fullAttempt.value
        displayedSrc.value = props.src
        holdingFrame.value = false; imageReady.value = true
        // A cached request may already be ready after Vue patches the base.
        // Keep the decoded overlay if the safety check still finds it pending.
        void nextTick(settle)
        clearTimeout(handoffTimer)
        handoffTimer = setTimeout(settle, 150)
      }
      // If reduced motion or base preview isn't painted yet, swap immediately; otherwise
      // cross-fade the decoded HD layer on top so there is never a harsh blur-to-sharp pop.
      clearTimeout(promoteTimer)
      if (prefersReducedMotion() || !imageReady.value) {
        promote()
      } else {
        upgradeReady.value = true
        promoteTimer = setTimeout(promote, 200)
      }
    }
  }
  async function retryImage() {
    if (retrying.value) return
    const revision = ++retryRevision, source = props.src, preview = props.previewSrc, imageSourceRevision = sourceRevision
    retrying.value = true
    // Recovery disappears after success; leave focus on the picture without scrolling.
    callbacks.focus()
    try { await props.reload?.() }
    catch { if (revision === retryRevision && imageSourceRevision === sourceRevision) { retrying.value = false; callbacks.error() }; return }
    if (revision !== retryRevision || imageSourceRevision !== sourceRevision) return
    if (props.loadFailed || !props.src) { retrying.value = false; return }
    // A repository refresh can replace the source; its decode owns completion.
    if (props.src !== source || props.previewSrc !== preview) return
    clearUpgrade()
    fullAttempt.value = Date.now(); fullImageFailed.value = false
    if (imageFailed.value) { imageRevision.value++; imageAttempt.value = fullAttempt.value; imageReady.value = false; imageFailed.value = false }
  }
  watch([() => props.src, () => props.previewSrc, () => props.imageKey,
    () => resolveRuntimeUrl(props.src), () => resolveRuntimeUrl(props.previewSrc), runtimeResourceIdentity],
  ([src, preview, key, resolved, resolvedPreview, identity], [previousSrc, previousPreview, previousKey, previousResolved, previousResolvedPreview, previousIdentity]) => {
    const changedOwner = key !== previousKey || identity !== previousIdentity
    const changedSource = src !== previousSrc || resolved !== previousResolved || changedOwner
    // Snapshot an already painted alias before its actual request changes in place.
    const paintedRequest = imageEl.value?.src
    const retainedPainted = !changedOwner && src === previousSrc && resolved !== previousResolved
      && displayedSrc.value === src && imageReady.value && !!paintedRequest
    if (retainedPainted) displayedSrc.value = paintedRequest!
    // Entrance previews can change while the same original is decoding.
    // Actual requests and runtime owners also invalidate a decode of the same raw path.
    if (changedSource) { sourceRevision++; clearUpgrade() }
    if (changedOwner) { retryRevision++; retrying.value = false }
    if (changedSource) fullAttempt.value = src === previousSrc ? fullAttempt.value + 1 : 0
    fullImageFailed.value = false
    const directFull = Boolean(src && (!preview || src === preview || isImageUrlDecoded(src)))
    // Hydrating the same picture preserves its frame and geometry through decoding.
    const preserve = !changedOwner && (retainedPainted || retrying.value || !imageFailed.value && ((preview && preview === previousPreview && resolvedPreview === previousResolvedPreview)
      || (imageReady.value && (key !== undefined || !changedSource))))
    if (preserve && !imageFailed.value && (src || preview)) {
      // If the already-decoded HD original arrives right as we open, upgrade directly.
      if (directFull && displayedSrc.value !== src) {
        clearUpgrade()
        imageAttempt.value = fullAttempt.value
        displayedSrc.value = src; imageReady.value = true
      }
      return
    }
    const nextDisplayed = directFull ? src : (preview || src)
    const nextResolved = directFull ? resolved : resolvedPreview
    // Preserve the browser's current request while newer selections load, including
    // selections that have neither a preview nor an original URL yet.
    const base = imageEl.value
    const hasPaintedFrame = holdingFrame.value || Boolean(imageReady.value && base?.complete && base.naturalWidth)
    const reusePictureNode = identity === previousIdentity && (key !== previousKey || (holdingFrame.value && !!nextDisplayed))
      && !imageFailed.value && hasPaintedFrame && (!!nextDisplayed || !props.loadFailed)
    const keepRequest = reusePictureNode && (!nextDisplayed || base?.getAttribute('src') === nextResolved)
    const decodedInPlace = Boolean(keepRequest && nextDisplayed && base?.complete && base.naturalWidth && base.naturalHeight)
    if (!reusePictureNode) imageRevision.value++
    if (!keepRequest) { displayedSrc.value = nextDisplayed; imageAttempt.value = 0 }
    imageReady.value = decodedInPlace || Boolean(directFull && isImageUrlDecoded(src)); imageFailed.value = false
    holdingFrame.value = Boolean(reusePictureNode && !decodedInPlace)
    callbacks.reset()
    // Two saved records can reference the same image. No second load event
    // fires if its already decoded request stays on the same DOM node.
    if (decodedInPlace) baseReady()
  })
  watch(() => props.loadFailed, failed => {
    if (failed && holdingFrame.value && !props.src && !props.previewSrc) {
      holdingFrame.value = false; displayedSrc.value = ''; imageReady.value = false
    }
  })
  return { imageEl, fullImageEl, displayedSrc, fullImageFailed, upgradeReady, promotingUpgrade, holdingFrame,
    imageAttempt, fullAttempt, imageRevision, retrying, imageReady, imageFailed,
    requestSrc, onImageLoad, onImageError, upgradeImage, onFullImageError, retryImage }
}

/** Shared by zoom and the short glide after releasing a magnified image. */
const ZOOM_SPRING = { frequency: 5.2, damping: 0.92 } as const
const PAN_GLIDE_SECONDS = .06
const MAX_GLIDE_PX = 120

/** Own the fitted image geometry; pointer moves update only the transformed layer. */
export function useImageViewport(
  viewport: Ref<HTMLElement | null>,
  image: Ref<HTMLImageElement | null>,
  layer: Ref<HTMLElement | null>,
  limits: Readonly<{ minScale?: number; maxScale?: number }>,
) {
  const scale = ref(1), isPanning = ref(false)
  let x = 0, y = 0
  let liveX = 0, liveY = 0, liveScale = 1
  let geometry = { width: 0, height: 0, viewportWidth: 0, viewportHeight: 0 }
  let pan: { target: HTMLElement; id: number; lastX: number; lastY: number; time: number;
    vx: number; vy: number; ratioX: number; ratioY: number } | null = null
  let zoomSpring: ReturnType<typeof createFluidMotion> | undefined
  let wheelRemainder = 0, lastWheel = -Infinity
  let observer: ResizeObserver | null = null, active = false
  const ZOOM_STEP = 0.25, KEYBOARD_PAN_STEP = 32

  function paintTransform(tx: number, ty: number, ts: number) {
    if (layer.value) layer.value.style.transform = `translate(${tx}px, ${ty}px) scale(${ts})`
  }
  function paint() {
    cancelFrame(paint)
    liveX = x; liveY = y; liveScale = scale.value
    paintTransform(liveX, liveY, liveScale)
  }
  function clampOffsets(tx: number, ty: number, ts: number) {
    const boundX = Math.max(0, (geometry.width * ts - geometry.viewportWidth) / 2)
    const boundY = Math.max(0, (geometry.height * ts - geometry.viewportHeight) / 2)
    return {
      x: Math.max(-boundX, Math.min(boundX, tx)),
      y: Math.max(-boundY, Math.min(boundY, ty)),
    }
  }
  function interruptSpring(adoptLivePose = true) {
    if (!zoomSpring) return
    zoomSpring.dispose()
    zoomSpring = undefined
    if (!adoptLivePose) return
    const minScale = limits.minScale ?? 1
    const maxScale = limits.maxScale ?? 4
    const adoptedScale = Number(Math.max(minScale, Math.min(maxScale, liveScale)).toFixed(2))
    if (adoptedScale <= 1.01) {
      scale.value = 1; x = 0; y = 0
      liveX = 0; liveY = 0; liveScale = 1
    } else {
      const clamped = clampOffsets(liveX, liveY, adoptedScale)
      scale.value = adoptedScale
      x = liveX = clamped.x
      y = liveY = clamped.y
      liveScale = adoptedScale
    }
  }
  function constrain(deferPaint = false) {
    const clamped = clampOffsets(x, y, scale.value)
    x = clamped.x; y = clamped.y
    if (deferPaint) frame.render(paint)
    else paint()
  }
  function animateTo(nextX: number, nextY: number, nextScale: number, velocities?: readonly number[]) {
    cancelFrame(paint)
    const clamped = clampOffsets(nextX, nextY, nextScale)
    x = clamped.x; y = clamped.y; scale.value = nextScale
    if (!active || prefersReducedMotion() || document.hidden || typeof requestAnimationFrame !== 'function') {
      interruptSpring(false)
      paint()
      return
    }
    zoomSpring ??= createFluidMotion([liveX, liveY, liveScale], ([nx, ny, ns]) => {
      const boundedScale = Math.max(limits.minScale ?? 1, Math.min(limits.maxScale ?? 4, ns))
      const bounded = clampOffsets(nx, ny, boundedScale)
      if (liveX === bounded.x && liveY === bounded.y && liveScale === boundedScale) return
      liveX = bounded.x; liveY = bounded.y; liveScale = boundedScale
      paintTransform(liveX, liveY, liveScale)
    }, ZOOM_SPRING.frequency, ZOOM_SPRING.damping, velocities)
    const current = zoomSpring
    current.to([x, y, scale.value], false, () => {
      if (zoomSpring === current) {
        zoomSpring.dispose()
        zoomSpring = undefined
      }
      liveX = x; liveY = y; liveScale = scale.value
      paintTransform(liveX, liveY, liveScale)
    })
  }
  function releasePan() {
    const previous = pan
    pan = null; isPanning.value = false
    if (previous) paint()
    if (previous?.target.hasPointerCapture(previous.id)) previous.target.releasePointerCapture(previous.id)
  }
  function refreshBounds() {
    const host = viewport.value, picture = image.value
    if (!active || !host?.isConnected || !picture?.naturalWidth || !picture.naturalHeight) return
    // client dimensions ignore our transform and ancestor cover-flow transforms.
    // The image element can contain letterboxing; constrain the painted picture.
    const viewportWidth = host.clientWidth, viewportHeight = host.clientHeight
    const fittedScale = Math.min(picture.clientWidth / picture.naturalWidth, picture.clientHeight / picture.naturalHeight)
    if (!viewportWidth || !viewportHeight || !fittedScale) return
    const width = picture.naturalWidth * fittedScale, height = picture.naturalHeight * fittedScale
    if (width !== geometry.width || height !== geometry.height || viewportWidth !== geometry.viewportWidth || viewportHeight !== geometry.viewportHeight) {
      // Preserve the normalized picture position through resizing and an original
      // replacing its preview. Finish capture before its coordinate basis changes.
      releasePan()
      interruptSpring(false)
      if (geometry.width && geometry.height) { x *= width / geometry.width; y *= height / geometry.height }
      geometry = { width, height, viewportWidth, viewportHeight }
      constrain()
    } else if (!zoomSpring) {
      constrain()
    }
  }
  function applyReset(animated: boolean) {
    releasePan()
    if (animated) {
      animateTo(0, 0, 1)
    } else {
      interruptSpring(false)
      scale.value = 1; x = y = 0
      paint()
    }
  }
  function resetZoom() { applyReset(true) }
  function resetImage() {
    wheelRemainder = 0
    applyReset(false)
    geometry = { width: 0, height: 0, viewportWidth: 0, viewportHeight: 0 }
  }
  function setScale(value: number, point?: { clientX: number; clientY: number }, animated = false) {
    releasePan()
    if (!animated) interruptSpring(true)
    refreshBounds()
    const next = Number(Math.max(limits.minScale ?? 1, Math.min(limits.maxScale ?? 4, value)).toFixed(2))
    if (next <= 1.01) { applyReset(animated); return }
    const rect = point ? viewport.value?.getBoundingClientRect() : null
    const anchorX = point && rect?.width ? (point.clientX - rect.left) * geometry.viewportWidth / rect.width - geometry.viewportWidth / 2 : 0
    const anchorY = point && rect?.height ? (point.clientY - rect.top) * geometry.viewportHeight / rect.height - geometry.viewportHeight / 2 : 0
    const ratio = next / scale.value
    const nextX = anchorX - (anchorX - x) * ratio
    const nextY = anchorY - (anchorY - y) * ratio
    if (animated) {
      animateTo(nextX, nextY, next)
    } else {
      x = nextX; y = nextY; scale.value = next
      constrain()
    }
  }
  function zoomIn() { setScale(scale.value + ZOOM_STEP, undefined, true) }
  function zoomOut() { setScale(scale.value - ZOOM_STEP, undefined, true) }
  function toggleZoom(event: MouseEvent) {
    if (scale.value > 1.05) applyReset(true)
    else setScale(2.2, event, true)
  }
  function containsImagePoint(point: { clientX: number; clientY: number }) {
    const rect = viewport.value?.getBoundingClientRect()
    if (!active || !geometry.width || !geometry.height || !rect?.width || !rect.height
      || point.clientX < rect.left || point.clientX > rect.right || point.clientY < rect.top || point.clientY > rect.bottom) return false
    // Use the fitted picture, including its live pan/zoom, rather than the
    // full-size <img> box whose object-contain letterboxing is still a hit target.
    const localX = (point.clientX - rect.left) * geometry.viewportWidth / rect.width - geometry.viewportWidth / 2
    const localY = (point.clientY - rect.top) * geometry.viewportHeight / rect.height - geometry.viewportHeight / 2
    return Math.abs(localX - liveX) <= geometry.width * liveScale / 2
      && Math.abs(localY - liveY) <= geometry.height * liveScale / 2
  }
  function handleWheel(event: WheelEvent) {
    if (!event.deltaY) return
    // Accumulate against the requested zoom, never a partially painted frame.
    // A wheel notch keeps its 25% step. Small trackpad deltas move proportionally.
    const pixels = event.deltaMode === 0 ? event.deltaY : Math.sign(event.deltaY) * 100
    if (event.timeStamp - lastWheel > 160 || Math.abs(pixels) >= 100) wheelRemainder = 0
    lastWheel = event.timeStamp
    const delta = -Math.max(-1, Math.min(1, pixels / 100)) * ZOOM_STEP
    const target = Math.max(1, Math.min(limits.maxScale ?? 4, scale.value + delta + wheelRemainder))
    // Carry sub-percent movement through this gesture, so many small events
    // have the same effect as one larger event even at the fitted size.
    const rounded = Math.round(target * 100) / 100
    const next = rounded <= 1.01 ? 1 : rounded
    wheelRemainder = target - next
    if (next !== scale.value) setScale(next, event, true)
  }
  function onKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === '+' || event.key === '=') { event.preventDefault(); setScale(scale.value + ZOOM_STEP); return }
    if (event.key === '-') { event.preventDefault(); setScale(scale.value - ZOOM_STEP); return }
    if (event.key === 'Home') { event.preventDefault(); applyReset(false); return }
    let dx = 0, dy = 0
    if (event.key === 'ArrowLeft') dx = -KEYBOARD_PAN_STEP
    else if (event.key === 'ArrowRight') dx = KEYBOARD_PAN_STEP
    else if (event.key === 'ArrowUp') dy = -KEYBOARD_PAN_STEP
    else if (event.key === 'ArrowDown') dy = KEYBOARD_PAN_STEP
    else return
    if (scale.value <= 1.01) return
    event.preventDefault()
    // Honor a just-requested zoom before its first painted frame. Only
    // interrupt an in-flight pan glide at its live position.
    interruptSpring(scale.value === liveScale)
    releasePan(); refreshBounds()
    x += dx; y += dy
    constrain()
  }
  function startPan(event: PointerEvent) {
    if (!active || pan || event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof HTMLElement)) return
    interruptSpring(true)
    if (scale.value <= 1.01) return
    refreshBounds()
    const rect = viewport.value?.getBoundingClientRect()
    if (!rect?.width || !rect.height || !geometry.width) return
    pan = { target: event.currentTarget, id: event.pointerId, lastX: event.clientX, lastY: event.clientY,
      time: event.timeStamp, vx: 0, vy: 0,
      ratioX: geometry.viewportWidth / rect.width, ratioY: geometry.viewportHeight / rect.height }
    pan.target.setPointerCapture(event.pointerId)
    pan.target.focus({ preventScroll: true })
    isPanning.value = true
    event.preventDefault()
  }
  function onPan(event: PointerEvent) {
    if (!pan || event.pointerId !== pan.id) return
    const previousX = x, previousY = y
    x += (event.clientX - pan.lastX) * pan.ratioX
    y += (event.clientY - pan.lastY) * pan.ratioY
    pan.lastX = event.clientX; pan.lastY = event.clientY
    // Pointer samples share one painted frame; settled/keyboard operations stay immediate.
    constrain(true)
    // Measure actual travel after clamping. Pushing against an edge must not
    // build up speed or require a dead stretch before reversing direction.
    const elapsed = event.timeStamp - pan.time
    if (elapsed > 0) {
      const weight = 1 - Math.exp(-elapsed / 35)
      const velocity = (previous: number, distance: number) =>
        (previous * distance > 0 ? previous * (1 - weight) : 0) + distance * 1000 / elapsed * weight
      pan.vx = velocity(pan.vx, x - previousX)
      pan.vy = velocity(pan.vy, y - previousY)
      pan.time = event.timeStamp
    }
  }
  function stopPan(event: PointerEvent) {
    if (!pan || event.pointerId !== pan.id) return
    const { vx, vy, time } = pan
    releasePan()
    if (event.type !== 'pointerup' || event.timeStamp - time > 70 || !active || document.hidden || prefersReducedMotion()) return
    const speed = Math.hypot(vx, vy)
    if (speed < 100) return
    const travel = Math.min(PAN_GLIDE_SECONDS, MAX_GLIDE_PX / speed)
    const end = clampOffsets(x + vx * travel, y + vy * travel, scale.value)
    if (end.x === x && end.y === y) return
    animateTo(end.x, end.y, scale.value, [(end.x - x) / PAN_GLIDE_SECONDS, (end.y - y) / PAN_GLIDE_SECONDS, 0])
  }
  function observe() {
    observer?.disconnect()
    if (!active) return
    observer ??= new ResizeObserver(refreshBounds)
    if (viewport.value) observer.observe(viewport.value)
    if (image.value) observer.observe(image.value)
    refreshBounds()
    if (!zoomSpring) paint()
  }
  function activate() {
    if (active) return
    active = true
    window.addEventListener('blur', releasePan)
    observe()
  }
  function deactivate() {
    active = false
    interruptSpring(false)
    releasePan(); observer?.disconnect()
    cancelFrame(paint)
    window.removeEventListener('blur', releasePan)
  }
  watch([viewport, image, layer], observe, { flush: 'post' })
  onMounted(activate); onActivated(activate)
  onDeactivated(deactivate); onBeforeUnmount(deactivate)
  return { scale, isPanning, refreshBounds, resetZoom, resetImage, zoomIn, zoomOut, toggleZoom, containsImagePoint, handleWheel, onKeydown, startPan, onPan, stopPan }
}
