import { onDeactivated, onScopeDispose, watch, type Ref } from 'vue'
import { cancelFrame, frame } from 'motion'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { observeWindowVisibility } from '@/platform/windowVisibility'

const EPSILON = 0.002
const DAMPING = 0.14

/**
 * Smooth, compositor-only pointer parallax that writes normalized (-1..1)
 * coordinates into --stage-px and --stage-py on the stage host element.
 * Stops scheduling frames once settled or when hidden / reduced-motion.
 */
export function useStageParallax(hostRef: Ref<HTMLElement | null>) {
  let targetX = 0
  let targetY = 0
  let currentX = 0
  let currentY = 0
  let pointerX = 0
  let pointerY = 0
  let active = false
  let cachedRect: DOMRect | null = null
  let windowVisible = typeof document === 'undefined' ? true : !document.hidden
  let fineHoverQuery: MediaQueryList | undefined
  let releaseMotion: (() => void) | undefined
  let stopVisibility: (() => void) | undefined

  function invalidateRect() {
    cachedRect = null
  }

  function supportsFineHover(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    fineHoverQuery ??= window.matchMedia('(hover: hover) and (pointer: fine)')
    return fineHoverQuery.matches
  }

  function clearVars() {
    const el = hostRef.value
    if (!el) return
    el.style.removeProperty('--stage-px')
    el.style.removeProperty('--stage-py')
    el.removeAttribute('data-parallax-active')
  }

  function stop(immediate = false) {
    active = false
    cachedRect = null
    targetX = 0
    targetY = 0
    cancelFrame(measure)
    cancelFrame(step)
    if (immediate) {
      currentX = 0
      currentY = 0
      clearVars()
    } else if (Math.abs(currentX) > EPSILON || Math.abs(currentY) > EPSILON) {
      frame.render(step)
    } else {
      currentX = 0
      currentY = 0
      clearVars()
    }
    releaseMotion?.()
    releaseMotion = undefined
    stopVisibility?.()
    stopVisibility = undefined
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('resize', invalidateRect)
      window.removeEventListener('scroll', invalidateRect, true)
    }
  }

  function onBlur() {
    stop(false)
  }

  function measure() {
    const el = hostRef.value
    if (!active || !el?.isConnected || el.closest('[inert], [hidden]')) {
      stop(false)
      return
    }
    const rect = cachedRect ?? (cachedRect = el.getBoundingClientRect())
    if (!rect.width || !rect.height) {
      stop(true)
      return
    }
    const nx = ((pointerX - rect.left) / rect.width - 0.5) * 2
    const ny = ((pointerY - rect.top) / rect.height - 0.5) * 2
    targetX = Math.max(-1, Math.min(1, nx))
    targetY = Math.max(-1, Math.min(1, ny))
    frame.render(step)
  }

  function step() {
    const el = hostRef.value
    if (!el?.isConnected || prefersReducedMotion() || !windowVisible) {
      currentX = 0
      currentY = 0
      clearVars()
      return
    }
    currentX += (targetX - currentX) * DAMPING
    currentY += (targetY - currentY) * DAMPING
    const settled = Math.abs(targetX - currentX) < EPSILON && Math.abs(targetY - currentY) < EPSILON
    if (settled) {
      currentX = targetX
      currentY = targetY
    }
    if (Math.abs(currentX) < EPSILON && Math.abs(currentY) < EPSILON && !active) {
      currentX = 0
      currentY = 0
      clearVars()
      return
    }
    el.style.setProperty('--stage-px', currentX.toFixed(4))
    el.style.setProperty('--stage-py', currentY.toFixed(4))
    if (!settled) frame.render(step)
  }

  function enter(event: PointerEvent) {
    if (
      event.pointerType === 'touch'
      || !windowVisible
      || prefersReducedMotion()
      || !supportsFineHover()
      || !hostRef.value
    ) return
    if (!active) {
      active = true
      cachedRect = null
      hostRef.value.setAttribute('data-parallax-active', 'true')
      releaseMotion = listenMotionChanges(() => {
        if (prefersReducedMotion() || document.hidden) stop(true)
      })
      stopVisibility = observeWindowVisibility(visible => {
        windowVisible = visible
        if (!visible) stop(true)
      })
      window.addEventListener('blur', onBlur)
      window.addEventListener('resize', invalidateRect, { passive: true })
      window.addEventListener('scroll', invalidateRect, { passive: true, capture: true })
    }
    move(event)
  }

  function move(event: PointerEvent) {
    if (!active || event.pointerType === 'touch') return
    pointerX = event.clientX
    pointerY = event.clientY
    frame.read(measure)
  }

  function leave() {
    stop(false)
  }

  watch(hostRef, () => stop(true), { flush: 'sync' })
  onDeactivated(() => stop(true))
  onScopeDispose(() => stop(true))

  return { enter, move, leave }
}
