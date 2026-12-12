import { onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { createContentSpring, type ContentSpring } from '@/utils/fluidSpring'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'

/** The grid takes its final size immediately. Only the outgoing panel floats
 * over it, at its former width. A reversal reuses the running spring. */
export function usePanelMotion(
  element: () => HTMLElement | null,
  visible: () => boolean,
  width: () => number | 'compact' | null,
  edge: 'left' | 'right',
) {
  const retained = ref(visible())
  const offset = edge === 'left' ? -16 : 16
  let target: HTMLElement | null = null
  let motion: ContentSpring | undefined
  let unsubscribe: (() => void) | undefined

  function settle() {
    motion?.cancel()
    motion = undefined
    unsubscribe?.()
    unsubscribe = undefined
    if (target?.hasAttribute('data-panel-leaving')) {
      target.removeAttribute('data-panel-leaving')
      target.style.removeProperty('--panel-exit-width')
      target.inert = false
    }
    target = null
    retained.value = visible()
  }

  watch([visible, width], ([open, size], [wasOpen, previousSize]) => {
    // Resizing, responsive layout changes and focus mode must snap immediately.
    if (open === wasOpen || size === null || previousSize === null
      || (size === 'compact') !== (previousSize === 'compact')
      || document.hidden || prefersReducedMotion()) { settle(); return }
    const panel = element()
    if (!panel?.isConnected || panel.closest('[inert].route-view')) { settle(); return }
    if (target !== panel) settle()
    target = panel
    retained.value = true
    panel.inert = !open
    panel.toggleAttribute('data-panel-leaving', !open)
    if (open) panel.style.removeProperty('--panel-exit-width')
    else panel.style.setProperty('--panel-exit-width', previousSize === 'compact' ? '100%' : `${previousSize}px`)
    unsubscribe ??= listenMotionChanges(() => {
      if (document.hidden || prefersReducedMotion()) settle()
    })
    // One progress spring keeps travel and opacity in phase on rapid reversals.
    motion ??= createContentSpring(panel, [open ? 0 : 1],
      ([progress]) => ({ translate: `${offset * (1 - progress)}px 0`, opacity: progress }),
      { frequency: 7, damping: 1, opacity: 0 })
    motion.to([open ? 1 : 0], settle)
  }, { flush: 'post' })

  onDeactivated(settle)
  onScopeDispose(settle)
  return retained
}
