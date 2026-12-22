import { canUseLiquidGlassMotion } from './fluidGlass'
import { listenMotionChanges, prefersReducedMotion } from './motionPreference'

const FLEX_SELECTOR = 'button[data-fluid-glass="clear"], .studio-glass--interactive, .viewer-close, .viewer-nav, .viewer-mode-switch, .directory-pocket'
const DISABLED_SELECTOR = ':disabled, [aria-disabled="true"], [data-disabled]'

/**
 * Zero-hover-overhead elastic press flex for explicit interactive glass controls.
 * Never listens to global pointermove when idle and never mutates DOM nodes inside
 * backdrop-filter containers, keeping page scroll and hover completely free of layer rebuilds.
 */
function mountGlassFlexPress() {
  let target: HTMLElement | undefined
  let press: { id: number; x: number; y: number; circular: boolean } | undefined
  let savedTransform: { value: string; priority: string } | undefined
  let frame = 0
  let curX = 0, curY = 0
  let paused = false

  const clear = () => {
    cancelAnimationFrame(frame)
    frame = 0
    window.removeEventListener('pointermove', onDrag)
    window.removeEventListener('pointerup', onRelease)
    window.removeEventListener('pointercancel', clear)
    if (target && savedTransform) {
      target.style.setProperty('transform', savedTransform.value, savedTransform.priority)
    }
    target = press = savedTransform = undefined
  }

  const paint = () => {
    frame = 0
    if (!target?.isConnected || !press || paused) { clear(); return }
    const offsetX = curX - press.x
    const offsetY = curY - press.y
    const travel = Math.hypot(offsetX, offsetY)
    const pull = 3.2 / (12 + travel)
    const vertical = Math.abs(offsetY) / (8 + Math.abs(offsetX) + Math.abs(offsetY))
    const sx = press.circular ? 1.06 : 1.045 - 0.065 * vertical
    const sy = press.circular ? 1.06 : 0.968 + 0.065 * vertical
    savedTransform ??= { value: target.style.transform, priority: target.style.getPropertyPriority('transform') }
    target.style.transform = `translate3d(${(offsetX * pull).toFixed(2)}px,${(offsetY * pull).toFixed(2)}px,0) scale(${sx.toFixed(4)},${sy.toFixed(4)})`
  }

  const onDrag = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.id) return
    if (event.buttons === 0) { clear(); return }
    curX = event.clientX
    curY = event.clientY
    if (!frame) frame = requestAnimationFrame(paint)
  }

  const onRelease = (event: PointerEvent) => {
    if (press?.id === event.pointerId) clear()
  }

  const onPointerDown = (event: PointerEvent) => {
    if (paused || press || event.button !== 0 || prefersReducedMotion()
      || document.documentElement.dataset.reducedMotion === 'true') return
    const next = event.target instanceof Element ? event.target.closest<HTMLElement>(FLEX_SELECTOR) : null
    if (!next || next.matches(DISABLED_SELECTOR)) return
    target = next
    curX = event.clientX
    curY = event.clientY
    press = { id: event.pointerId, x: curX, y: curY, circular: next.matches('.viewer-close, .viewer-nav') }
    window.addEventListener('pointermove', onDrag, { passive: true })
    window.addEventListener('pointerup', onRelease)
    window.addEventListener('pointercancel', clear)
    if (!frame) frame = requestAnimationFrame(paint)
  }

  const stopMotion = listenMotionChanges(() => { if (!canUseLiquidGlassMotion() || document.hidden) clear() })
  document.addEventListener('pointerdown', onPointerDown, { passive: true })

  return {
    setPaused(value: boolean) { paused = value; if (value) clear() },
    stop() {
      clear()
      stopMotion()
      document.removeEventListener('pointerdown', onPointerDown)
    },
  }
}

/** Mount zero-idle-overhead liquid glass press physics. */
export function mountFluidGlass() {
  if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return
  const flexPress = mountGlassFlexPress()
  const root = document.documentElement
  delete root.dataset.glassScrolling
  delete root.dataset.glassOverArt
  delete root.dataset.glassPaused

  return {
    prewarmGlassElement(_element: HTMLElement) {},
    setPaused(value: boolean) { flexPress.setPaused(value) },
    stop() {
      flexPress.stop()
      delete root.dataset.glassPaused
      delete root.dataset.glassScrolling
      delete root.dataset.glassOverArt
    },
  }
}
