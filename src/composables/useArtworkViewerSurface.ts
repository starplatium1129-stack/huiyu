import { cssTimeToMilliseconds, listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { FluidSpring } from '@/utils/fluidSpring'
import { useMediaQuery } from '@vueuse/core'
import { useFocusTrap } from './useFocusTrap'
import {
  nextTick, onDeactivated, onUnmounted, readonly, shallowRef, watch, computed, type Ref,
  getCurrentInstance,
} from 'vue'
import { useFluidSurface, type SurfaceLayers } from './useFluidSurface'

type ImageRect = { left: number; top: number; width: number; height: number }
type Origin = { rect: ImageRect; src: string; clipPath?: string }
const UNCLIPPED = 'inset(0% 0% 0% 0%)'
type Flight = {
  proxy: HTMLCanvasElement
  target: HTMLImageElement
  host: HTMLElement
  restore: () => void
  animation: Animation | null
  clipped: boolean
  settle: (() => void) | null
  trajectory: { from: number[]; to: number[]; velocity: number[]; frequency: number } | null
}

function imageRect(image: HTMLImageElement): ImageRect {
  const box = image.getBoundingClientRect()
  const rect = { left: box.left, top: box.top, width: box.width, height: box.height }
  if (getComputedStyle(image).objectFit === 'contain' && image.naturalWidth && image.naturalHeight) {
    const fit = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight)
    const width = image.naturalWidth * fit, height = image.naturalHeight * fit
    rect.left += (rect.width - width) / 2; rect.top += (rect.height - height) / 2
    rect.width = width; rect.height = height
  }
  return rect
}

function safeOrigin(image: HTMLImageElement | null): Origin | null {
  if (!image?.isConnected || !image.complete || !image.naturalWidth) return null
  // Never turn a blurred/restricted thumbnail into an unfiltered floating copy.
  for (let node: HTMLElement | null = image; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.filter && style.filter !== 'none' || style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity || 1) === 0) return null
  }
  const fullRect = imageRect(image), rect = { ...fullRect }
  // Keep both the painted image mapping and its aperture. Shrinking the image
  // into the visible rectangle would reveal cropped edge pixels at handoff.
  for (let node = image.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node), box = node.getBoundingClientRect()
    if (/(hidden|clip|auto|scroll)/.test(style.overflowX || style.overflow)) {
      const right = Math.min(rect.left + rect.width, box.right)
      rect.left = Math.max(rect.left, box.left); rect.width = Math.max(0, right - rect.left)
    }
    if (/(hidden|clip|auto|scroll)/.test(style.overflowY || style.overflow)) {
      const bottom = Math.min(rect.top + rect.height, box.bottom)
      rect.top = Math.max(rect.top, box.top); rect.height = Math.max(0, bottom - rect.top)
    }
  }
  if (!rect.width || !rect.height || rect.left >= innerWidth || rect.top >= innerHeight || rect.left + rect.width <= 0 || rect.top + rect.height <= 0) return null
  const insets = [rect.top - fullRect.top, fullRect.left + fullRect.width - rect.left - rect.width,
    fullRect.top + fullRect.height - rect.top - rect.height, rect.left - fullRect.left]
  const clipPath = insets.some(value => value > 0)
    ? `inset(${insets.map((value, index) => `${Number((100 * value / (index % 2 ? fullRect.width : fullRect.height)).toFixed(6))}%`).join(' ')})` : undefined
  return { rect: fullRect, src: image.currentSrc || image.src, clipPath }
}

function visibleTarget(rect: ImageRect, image: HTMLImageElement, host: HTMLElement) {
  const right = rect.left + rect.width, bottom = rect.top + rect.height
  if (rect.left < 0 || rect.top < 0 || right > innerWidth + 1 || bottom > innerHeight + 1) return false
  for (let parent = image.parentElement; parent && parent !== host; parent = parent.parentElement) {
    const style = getComputedStyle(parent), box = parent.getBoundingClientRect()
    if (/(hidden|clip|auto|scroll)/.test(style.overflowX || style.overflow) && (rect.left < box.left - 1 || right > box.right + 1)) return false
    if (/(hidden|clip|auto|scroll)/.test(style.overflowY || style.overflow) && (rect.top < box.top - 1 || bottom > box.bottom + 1)) return false
  }
  return true
}

/** A bounded, reversible image flight; native/Fluid dialog keeps owning focus and opacity. */
function useImageOriginTransition(options: { proxyPixelBudget: number }) {
  let origin: Origin | null = null
  let originImage: HTMLImageElement | null = null
  let flight: Flight | null = null
  let revision = 0
  let viewport = { width: innerWidth, height: innerHeight, scale: window.visualViewport?.scale ?? 1 }
  let geometry: Array<{ element: HTMLElement; rect: DOMRect }> = []
  function rememberGeometry(...elements: Array<HTMLElement | null>) {
    viewport = { width: innerWidth, height: innerHeight, scale: window.visualViewport?.scale ?? 1 }
    geometry = elements.flatMap(element => element ? [{ element, rect: element.getBoundingClientRect() }] : [])
  }
  function clearFlight() {
    const old = flight; flight = null
    if (!old) return
    geometry = []
    old.animation?.cancel()
    old.settle?.(); old.settle = null
    old.restore(); old.proxy.remove()
    old.proxy.width = old.proxy.height = 0
  }
  function cancel() {
    revision++
    geometry = []
    clearFlight()
  }
  function capture(sourceImg: HTMLImageElement | null) {
    originImage = sourceImg
    origin = safeOrigin(sourceImg)
    rememberGeometry(sourceImg)
    return origin?.src || ''
  }

  async function move(direction: 'enter' | 'leave', target: HTMLImageElement, host: HTMLElement, sourceImg?: HTMLImageElement | null) {
    const startedAt = performance.now()
    const token = ++revision
    if (direction === 'leave' && sourceImg !== undefined) {
      originImage = sourceImg
      origin = safeOrigin(sourceImg)
    }
    const source = origin
    if (!source || prefersReducedMotion() || document.hidden || !target.isConnected || !host.isConnected || typeof target.animate !== 'function') { clearFlight(); return }
    // Only a decoded image can be copied before the dialog's enter hook yields.
    if (direction === 'enter' && flight?.target !== target && !(target.complete && target.naturalWidth > 0)) {
      clearFlight()
      return
    }
    const destination = imageRect(target)
    if (!destination.width || !destination.height || !target.naturalWidth) { clearFlight(); return }
    // A zoomed/cropped image must not reveal pixels outside its current viewport,
    // and unrelated thumbnail crops must not stretch into a different aspect ratio.
    if (!visibleTarget(destination, target, host) || Math.abs((source.rect.width / source.rect.height) / (destination.width / destination.height) - 1) > .02) { clearFlight(); return }
    const copiedProxy = host.querySelector<HTMLCanvasElement>('[data-image-origin-proxy]')
    const resumingExit = direction === 'enter' && flight?.proxy.dataset.imageOriginDirection === 'leave'
      && flight.host.closest('.fluid-dialog-exit')
    if (flight && flight.host !== host && (resumingExit || direction === 'leave' && copiedProxy
      && (target.currentSrc || target.src) === (flight.target.currentSrc || flight.target.src))) {
      // Preserve the live trajectory when a native dialog closes or reopens on the same artwork.
      if (copiedProxy) { copiedProxy.remove(); copiedProxy.width = copiedProxy.height = 0 }
      flight.restore()
      const opacity = target.style.opacity, transition = target.style.transition
      target.style.transition = 'none'; target.style.opacity = '0'
      host.append(flight.proxy)
      flight.target = target; flight.host = host
      flight.restore = () => { target.style.opacity = opacity; target.style.transition = transition }
    }
    let from = direction === 'enter' ? source.rect : destination
    let velocity = [0, 0, 0, 0]
    let clipped = Boolean(source.clipPath)
    let fromClip = direction === 'enter' ? source.clipPath || UNCLIPPED : UNCLIPPED
    if (flight?.target === target && flight.host === host) {
      from = flight.proxy.getBoundingClientRect()
      if (flight.trajectory) {
        const path = flight.trajectory, elapsed = Math.max(0, Number(flight.animation?.currentTime) || 0) / 1000
        const axes = path.from.map((value, index) => {
          const axis = new FluidSpring(value, path.frequency)
          axis.velocity = path.velocity[index]; axis.to(path.to[index]); axis.step(elapsed)
          return axis
        })
        from = { left: axes[0].value, top: axes[1].value, width: axes[2].value, height: axes[3].value }
        velocity = axes.map(axis => axis.velocity)
      }
      clipped ||= flight.clipped
      if (clipped) {
        const currentClip = getComputedStyle(flight.proxy).clipPath
        fromClip = currentClip && currentClip !== 'none' ? currentClip : UNCLIPPED
      }
      flight.animation?.cancel(); flight.animation = null
      flight.settle?.(); flight.settle = null
    } else {
      clearFlight()
      // Copy only the warm frame's display pixels so a 4K original does not
      // create another full-size animated image texture.
      const proxy = document.createElement('canvas')
      const scale = Math.min(window.devicePixelRatio || 1,
        Math.sqrt(options.proxyPixelBudget / (destination.width * destination.height)),
        target.naturalWidth / destination.width, target.naturalHeight / destination.height)
      proxy.width = Math.max(1, Math.floor(destination.width * scale))
      proxy.height = Math.max(1, Math.floor(destination.height * scale))
      try {
        const context = proxy.getContext('2d')
        if (!context || !target.complete) { proxy.width = proxy.height = 0; return }
        context.drawImage(target, 0, 0, proxy.width, proxy.height)
      } catch { proxy.width = proxy.height = 0; return }
      proxy.setAttribute('aria-hidden', 'true')
      proxy.setAttribute('data-image-origin-proxy', '')
      from = direction === 'enter' ? source.rect : destination
      Object.assign(proxy.style, {
        position: 'fixed', inset: '0 auto auto 0', display: 'block', margin: '0', border: '0',
        width: `${destination.width}px`, height: `${destination.height}px`, maxWidth: 'none', maxHeight: 'none',
        objectFit: 'fill', transformOrigin: '0 0', pointerEvents: 'none', zIndex: 'var(--z-overlay)',
        borderRadius: getComputedStyle(target).borderRadius,
      })
      const opacity = target.style.opacity, transition = target.style.transition
      target.style.transition = 'none'; target.style.opacity = '0'
      host.append(proxy)
      flight = { proxy, target, host, animation: null, clipped: false, settle: null, trajectory: null, restore: () => {
        target.style.opacity = opacity
        // Commit restoration before reenabling an image's loading fade.
        void getComputedStyle(target).opacity
        target.style.transition = transition
      } }
    }
    const active = flight!
    rememberGeometry(host, target, originImage)
    const to = direction === 'enter' ? destination : source.rect
    const width = Number.parseFloat(active.proxy.style.width), height = Number.parseFloat(active.proxy.style.height)
    const transform = (rect: ImageRect) => `translate(${rect.left}px, ${rect.top}px) scale(${rect.width / width}, ${rect.height / height})`
    active.proxy.dataset.imageOriginDirection = direction
    active.clipped = clipped
    const style = getComputedStyle(host)
    const duration = Math.max(1, cssTimeToMilliseconds(style.getPropertyValue(direction === 'enter' ? '--motion-route-cut' : '--motion-route'))
      - (direction === 'leave' ? performance.now() - startedAt : 0))
    const frequency = direction === 'enter' ? 4.6 : 5.2
    const values = (rect: ImageRect) => [rect.left, rect.top, rect.width, rect.height]
    active.trajectory = { from: values(from), to: values(to), velocity, frequency }
    await new Promise<void>(resolve => {
      active.settle = resolve
      try {
        const axes = values(from).map((value, index) => {
          const axis = new FluidSpring(value, frequency)
          axis.velocity = velocity[index]; axis.to(values(to)[index]); return axis
        })
        const steps = Math.max(1, Math.ceil(duration / (1000 / 60)))
        const frames: Keyframe[] = [{ transform: transform(from) }]
        for (let step = 1; step <= steps; step++) {
          axes.forEach(axis => axis.step(duration / steps / 1000))
          const rect = { left: axes[0].value, top: axes[1].value, width: axes[2].value, height: axes[3].value }
          frames.push({ transform: transform(step === steps ? to : rect) })
        }
        if (clipped) {
          /* compositor-exempt: one bounded image-flight aperture preserves the actual thumbnail crop; no persistent layer or loop. */
          frames[0].clipPath = fromClip
          frames[frames.length - 1].clipPath = direction === 'enter' ? UNCLIPPED : source.clipPath || UNCLIPPED
        }
        const animation = active.proxy.animate(frames, {
          duration, easing: 'linear', fill: 'both',
        })
        active.animation = animation
        void animation.finished.then(() => {
          if (token !== revision || flight !== active) return
          active.settle?.(); active.settle = null
          // Keep the collapsed image until the owning dialog finishes its fade.
          if (direction === 'enter') clearFlight()
        }, () => { resolve(); if (active.settle === resolve) active.settle = null })
      } catch { if (flight === active) clearFlight(); else resolve() }
    })
  }

  function resized() {
    if (!geometry.length) return
    // Modal scroll-lock changes can notify visualViewport without moving either
    // image frame. Every viewer shares this rule; only real geometry changes
    // invalidate a flight or its pending source capture.
    const changed = viewport.width !== innerWidth || viewport.height !== innerHeight
      || viewport.scale !== (window.visualViewport?.scale ?? 1)
      || geometry.some(({ element, rect }) => {
        if (!element.isConnected) return true
        const next = element.getBoundingClientRect()
        return Math.abs(next.left - rect.left) > .5 || Math.abs(next.top - rect.top) > .5
          || Math.abs(next.width - rect.width) > .5 || Math.abs(next.height - rect.height) > .5
      })
    if (changed) { cancel(); origin = null; originImage = null }
  }
  const preference = () => { if (prefersReducedMotion() || document.hidden) cancel() }
  const stopPreference = listenMotionChanges(preference)
  window.addEventListener('resize', resized)
  window.visualViewport?.addEventListener('resize', resized)
  const dispose = () => {
    // A native dialog's exit lease owns the flight until its surface finishes.
    const leased = flight?.proxy.dataset.imageOriginDirection === 'leave'
      && flight.host.closest('.fluid-dialog-exit')?.isConnected
    if (!leased) cancel()
    geometry = []; origin = null; originImage = null
    stopPreference()
    window.removeEventListener('resize', resized)
    window.visualViewport?.removeEventListener('resize', resized)
  }
  if (getCurrentInstance()) { onDeactivated(cancel); onUnmounted(dispose) }
  return {
    capture,
    enter: (targetImg: HTMLImageElement, host: HTMLElement) => move('enter', targetImg, host),
    leave: (targetImg: HTMLImageElement, host: HTMLElement, sourceImg?: HTMLImageElement | null) => move('leave', targetImg, host, sourceImg),
    cancel,
  }
}

/** Shared sidebar/drawer behavior for native and custom artwork viewers. */
export function useArtworkInfoDrawer(options: {
  viewer: Ref<HTMLElement | null>
  panel: Ref<HTMLElement | null>
  trigger: Ref<HTMLElement | null>
  closeButton: Ref<HTMLElement | null>
  viewerCloseButton: Ref<HTMLElement | null>
  open: Ref<boolean>
  active: () => boolean
}) {
  const compact = useMediaQuery('(max-width: 900px)')
  const hidden = computed(() => compact.value && !options.open.value)

  function close(event?: MouseEvent | KeyboardEvent) {
    options.viewer.value?.toggleAttribute('data-info-instant', !event)
    options.open.value = false
  }
  function toggle(event?: MouseEvent | KeyboardEvent) {
    if (!options.active() || !compact.value) return
    options.viewer.value?.toggleAttribute('data-info-instant', !event)
    // Both mouse and keyboard opening return to the same visible launcher.
    if (!options.open.value) options.trigger.value?.focus({ preventScroll: true })
    options.open.value = !options.open.value
  }

  const { returnFocus } = useFocusTrap(options.panel, () => options.active() && compact.value && options.open.value, {
    initialFocus: options.closeButton, onEscape: close, lockScroll: false,
  })
  watch(compact, value => {
    if (!options.active()) return
    const focused = document.activeElement
    let target: Ref<HTMLElement | null> | undefined
    if (value && !options.open.value && options.panel.value?.contains(focused)) {
      target = options.trigger
    } else if (!value && (options.open.value || focused === options.trigger.value)) {
      if (options.open.value) {
        // The information body survives as a sidebar. Let the old trap retain
        // its visible control instead of returning to a now-hidden launcher.
        const retain = focused instanceof HTMLElement && options.viewer.value?.contains(focused)
          && focused !== options.trigger.value && focused !== options.closeButton.value
          && focused.closest('dialog:modal, [aria-modal="true"]') === options.viewer.value
        returnFocus.value = retain ? focused : options.viewerCloseButton.value
      } else target = options.viewerCloseButton
      close()
    }
    // Wait for the old trap and inert state to release, then recheck the current
    // viewer/breakpoint so rapid resize or closing cannot steal focus later.
    if (target) void nextTick(() => {
      if (options.active() && compact.value === value
        && (document.activeElement === focused || document.activeElement === document.body)) target.value?.focus({ preventScroll: true })
    })
  }, { flush: 'sync' })

  return { compact, hidden, toggle, close }
}

const VIEWER_IMAGE_SELECTOR = '.zoomable-img, .image-compare-slider .after-img, .pswp__item[aria-hidden="false"] .pswp__img:not(.pswp__img--placeholder)'
const HANDOFF_WINDOW = 180
type ImageKey = string | number

interface ViewerOptions {
  active: () => boolean
  /** Stable artwork identity: metadata hydration and original URLs do not change it. */
  imageKey: () => ImageKey | null | undefined
  source?: (key: ImageKey) => HTMLImageElement | null
  mode: () => string | boolean
}

/** Viewer-only choreography stays outside ordinary form/popover dependencies.
 * The surface owns every effect, including partial setup and interrupted exits. */
const animateLayers: SurfaceLayers = (el, opacity, timing, target, add) => {
  for (const part of el.querySelectorAll<HTMLElement>('.viewer-info,.viewer-close,.viewer-nav,.viewer-mode-switch,.viewer-info-toggle,.viewer-compare-toggle,.viewer-position,.zoom-toolbar,.gallery-orbit-caption,[data-viewer-chrome]')) {
    const base = getComputedStyle(part).transform
    const frames = opacity.map(({ opacity: value }) => {
      const progress = Math.max(0, Math.min(1, (value - .24) / .76))
      // The narrow information drawer keeps owning its horizontal transform.
      return { opacity: progress, ...(part.matches('.viewer-info') ? {} : {
        transform: `${base === 'none' ? '' : base} translateY(${(1 - progress) * 10}px)`,
      }) }
    })
    add(part.animate(frames, timing))
  }
  // Neighbor covers leave with the scrim. A missing return origin keeps a plain
  // image fade; the source-to-image proxy itself remains opaque during flight.
  const returning = target === 0 && el.querySelector('[data-image-origin-direction="leave"]')
  const pictures = '.gallery-orbit-card:not(.is-current)' + (returning ? '' : ',.zoom-viewport,.image-compare-slider,.pswp__scroll-wrap')
    + (target === 0 && !returning ? ',[data-image-origin-proxy]' : '')
  for (const part of el.querySelectorAll<HTMLElement>(pictures)) add(part.animate(opacity, timing))
}

/** Own the entire thumbnail/viewer handoff. Pages supply identity, content and
 * origin lookup; neither load events nor page data updates control its timeline. */
export function useArtworkViewerSurface(options: ViewerOptions) {
  const surface = useFluidSurface(undefined, { layers: animateLayers })
  const origin = useImageOriginTransition({ proxyPixelBudget: 1920 * 1080 })
  const previewSrc = shallowRef('')
  let captured: { key: ImageKey; image: HTMLImageElement | null } | null = null
  let pending: { key: ImageKey; deadline: number } | null = null
  let currentKey: ImageKey | null = null
  let host: HTMLElement | null = null
  let leaving = false, disposed = false, revision = 0
  let unbind: (() => void) | undefined

  function interrupt() { pending = null; origin.cancel() }
  function setMediaSuspended(suspended: boolean) {
    if (suspended) {
      revision++; interrupt(); unbind?.()
      captured = null; previewSrc.value = ''
    } else if (host && !leaving && options.active()) bind(host)
  }
  function captureOrigin(image: HTMLImageElement | null, key: ImageKey) {
    revision++
    // A different work cannot borrow a previous work's frame or velocity.
    if (captured?.key !== key) interrupt()
    captured = { key, image }
    previewSrc.value = origin.capture(image)
    pending = previewSrc.value ? { key, deadline: performance.now() + HANDOFF_WINDOW } : null
  }
  function tryEnter() {
    if (!pending || !host || leaving || disposed || !options.active() || pending.key !== options.imageKey()) return
    if (performance.now() >= pending.deadline) { pending = null; return }
    const image = host.querySelector<HTMLImageElement>(VIEWER_IMAGE_SELECTOR)
    // Cached images can fire load after the surface's enter hook. Retry only
    // inside the original handoff window, never hide an already painted image.
    if (!image?.complete || !image.naturalWidth) return
    pending = null
    void origin.enter(image, host)
  }
  function mediaEvent(event: Event) {
    if (event.target !== host?.querySelector(VIEWER_IMAGE_SELECTOR)) return
    if (event.type === 'load') tryEnter()
    else interrupt()
  }
  function interact(event: Event) {
    // Escape/Tab belong to modal closing/focus and must preserve a reversible
    // flight. Only image manipulation cancels it before its geometry changes.
    if (event instanceof KeyboardEvent && (event.ctrlKey || event.metaKey || event.altKey || event.isComposing
      || !['+', '=', '-', 'Home', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', ' '].includes(event.key))) return
    if (event.target instanceof Element && event.target.closest('.gallery-orbit,.zoomable-image-viewer,.image-compare-slider,.photoswipe-stage')) interrupt()
  }
  function bind(element: HTMLElement) {
    unbind?.(); host = element
    element.addEventListener('load', mediaEvent, true)
    element.addEventListener('error', mediaEvent, true)
    for (const type of ['pointerdown', 'wheel', 'keydown']) element.addEventListener(type, interact, true)
    unbind = () => {
      element.removeEventListener('load', mediaEvent, true)
      element.removeEventListener('error', mediaEvent, true)
      for (const type of ['pointerdown', 'wheel', 'keydown']) element.removeEventListener(type, interact, true)
      unbind = undefined
    }
  }
  // Detail hydration and original-image upgrades preserve the same artwork identity.
  watch([options.active, options.imageKey], ([active, key], previous) => {
    if (!active || key == null) { if (previous?.[0]) pending = null; return }
    if (key !== currentKey && key !== captured?.key) { interrupt(); previewSrc.value = '' }
    currentKey = key
  }, { immediate: true })
  watch(options.mode, () => { if (options.active() && host && !leaving) interrupt() }, { flush: 'sync' })
  onDeactivated(() => { interrupt(); unbind?.(); host = null; captured = null; previewSrc.value = '' })
  onUnmounted(() => {
    // The native dialog keeps its exit image until the animation completes.
    disposed = true; pending = null; unbind?.(); host = null; captured = null
  })
  return {
    ...surface,
    previewSrc: readonly(previewSrc),
    captureOrigin,
    setMediaSuspended,
    enter(el: Element, done: () => void) {
      const token = ++revision
      currentKey = options.imageKey() ?? currentKey
      leaving = false; bind(el as HTMLElement)
      surface.enter(el, done)
      tryEnter()
      void nextTick(() => { if (token === revision) tryEnter() })
    },
    leave(el: Element, done: () => void) {
      const token = ++revision
      pending = null; leaving = true; unbind?.()
      // Native focus closes now; only the inert exit picture flies back.
      const image = el.querySelector<HTMLImageElement>(VIEWER_IMAGE_SELECTOR)
      const key = currentKey
      // Fall back to the current artwork when its clicked thumbnail has been recycled.
      const source = captured?.key === key && captured.image?.isConnected ? captured.image
        : key == null ? null : options.source?.(key) ?? null
      if (image) void origin.leave(image, el as HTMLElement, source)
      else origin.cancel()
      surface.leave(el, () => {
        // A stale exit must not clear the next opening's warm frame or proxy.
        if (token === revision) { origin.cancel(); host = null; captured = null; previewSrc.value = '' }
        done()
      })
    },
  }
}
