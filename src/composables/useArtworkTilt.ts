import { onDeactivated, onScopeDispose, watch, type Ref } from 'vue'
import { cancelFrame, frame } from 'motion'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

// Inspira UI 3D Card, adapted to an illustration plane with a stationary link.
// Source: unovue/inspira-ui@04c57ab62b9713872ebbf68988dff1836ed3d764,
// app/components/inspira/ui/card-3d/CardContainer.vue; MIT: assets/licenses/inspira-ui.txt.
export interface ArtworkTiltOptions {
  /** Upper bound in degrees for pointer-driven 3D tilt (macOS-restrained default: 6°). */
  maxTilt?: number
  /** Upper bound in px for vertical lift on the inner artwork plane. */
  maxLift?: number
}

export function useArtworkTilt(plane: Ref<HTMLElement | null>, enabled = () => true, options: ArtworkTiltOptions = {}) {
  const maxTilt = options.maxTilt ?? 6
  const maxLift = options.maxLift ?? 6
  let host: HTMLElement | null = null
  let cachedRect: DOMRect | null = null
  let x = 0, y = 0, transform = ''
  let release: (() => void) | undefined
  function reset() {
    host = null
    cachedRect = null
    cancelFrame(measure); cancelFrame(paint)
    plane.value?.style.removeProperty('transform')
    release?.(); release = undefined
    document.removeEventListener('keydown', reset, true)
    document.removeEventListener('scroll', reset, true)
    window.removeEventListener('resize', reset)
  }
  function move(event: PointerEvent) {
    if (!host || event.pointerType === 'touch') return
    x = event.clientX; y = event.clientY
    frame.read(measure)
  }
  function measure() {
    if (!host?.isConnected || host.closest('[inert], [hidden]')) { reset(); return }
    const rect = cachedRect ?? (cachedRect = host.getBoundingClientRect())
    if (!rect.width || !rect.height) { reset(); return }
    const horizontal = Math.max(-.5, Math.min(.5, (x - rect.left) / rect.width - .5))
    const vertical = Math.max(-.5, Math.min(.5, (y - rect.top) / rect.height - .5))
    const span = Math.max(rect.width, rect.height)
    const tilt = Math.min(maxTilt, 2600 / span)
    const lift = Math.min(maxLift, rect.height * .02)
    transform = `perspective(${Math.max(700, span * 2.1)}px) translateY(${-lift.toFixed(2)}px) rotateX(${(-vertical * tilt).toFixed(2)}deg) rotateY(${(horizontal * tilt).toFixed(2)}deg)`
    // Share the card edge light's read/render phases; neither writes between reads.
    frame.render(paint)
  }
  function paint() {
    if (host && plane.value) plane.value.style.transform = transform
  }
  function enter(event: PointerEvent) {
    if (!enabled() || event.pointerType === 'touch' || document.hidden || prefersReducedMotion()
      || !matchMedia('(hover:hover) and (pointer:fine)').matches) return
    reset()
    host = event.currentTarget as HTMLElement
    release = listenMotionChanges(() => { if (document.hidden || prefersReducedMotion()) reset() })
    document.addEventListener('keydown', reset, true)
    document.addEventListener('scroll', reset, true)
    window.addEventListener('resize', reset)
    move(event)
  }
  function flatten() {
    reset()
    // Snap the plane back before a viewer or a particle effect measures its pixels.
    for (const animation of plane.value?.getAnimations() ?? []) {
      if ('transitionProperty' in animation && animation.transitionProperty === 'transform') animation.cancel()
    }
  }
  watch([plane, enabled], reset, { flush: 'sync' })
  onDeactivated(reset)
  onScopeDispose(reset)
  return { enter, move, reset, flatten }
}

/** Shared artwork tilt controller for v-for card lists: resolves the hovered
 * card's inner plane on enter without creating per-item composables. */
export function useListArtworkTilt(planeSelector: string, enabled = () => true, options: ArtworkTiltOptions = {}) {
  const activePlane = { value: null as HTMLElement | null }
  const maxTilt = options.maxTilt ?? 5
  const maxLift = options.maxLift ?? 4
  let host: HTMLElement | null = null
  let cachedRect: DOMRect | null = null
  let x = 0, y = 0, transform = ''
  let release: (() => void) | undefined
  function reset() {
    host = null
    cachedRect = null
    cancelFrame(measure); cancelFrame(paint)
    activePlane.value?.style.removeProperty('transform')
    activePlane.value = null
    release?.(); release = undefined
    document.removeEventListener('keydown', reset, true)
    document.removeEventListener('scroll', reset, true)
    window.removeEventListener('resize', reset)
  }
  function move(event: PointerEvent) {
    if (!host || event.pointerType === 'touch') return
    x = event.clientX; y = event.clientY
    frame.read(measure)
  }
  function measure() {
    if (!host?.isConnected || host.closest('[inert], [hidden]') || !activePlane.value?.isConnected) { reset(); return }
    const rect = cachedRect ?? (cachedRect = host.getBoundingClientRect())
    if (!rect.width || !rect.height) { reset(); return }
    const horizontal = Math.max(-.5, Math.min(.5, (x - rect.left) / rect.width - .5))
    const vertical = Math.max(-.5, Math.min(.5, (y - rect.top) / rect.height - .5))
    const span = Math.max(rect.width, rect.height)
    const tilt = Math.min(maxTilt, 2200 / span)
    const lift = Math.min(maxLift, rect.height * .018)
    transform = `perspective(${Math.max(700, span * 2.1)}px) translateY(${-lift.toFixed(2)}px) rotateX(${(-vertical * tilt).toFixed(2)}deg) rotateY(${(horizontal * tilt).toFixed(2)}deg)`
    frame.render(paint)
  }
  function paint() {
    if (host && activePlane.value) activePlane.value.style.transform = transform
  }
  function enter(event: PointerEvent) {
    if (!enabled() || event.pointerType === 'touch' || document.hidden || prefersReducedMotion()
      || !matchMedia('(hover:hover) and (pointer:fine)').matches) return
    const targetHost = event.currentTarget as HTMLElement | null
    const plane = targetHost?.querySelector<HTMLElement>(planeSelector) ?? null
    if (!targetHost || !plane) return
    reset()
    host = targetHost
    activePlane.value = plane
    release = listenMotionChanges(() => { if (document.hidden || prefersReducedMotion()) reset() })
    document.addEventListener('keydown', reset, true)
    document.addEventListener('scroll', reset, true)
    window.addEventListener('resize', reset)
    move(event)
  }
  function flatten() {
    const plane = activePlane.value
    reset()
    for (const animation of plane?.getAnimations() ?? []) {
      if ('transitionProperty' in animation && animation.transitionProperty === 'transform') animation.cancel()
    }
  }
  watch(enabled, reset, { flush: 'sync' })
  onDeactivated(reset)
  onScopeDispose(reset)
  return { enter, move, reset, flatten }
}
