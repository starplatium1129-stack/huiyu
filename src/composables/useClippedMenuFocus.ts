import { watch, type Ref } from 'vue'

/** A resize or focus change can clip a link in a short window. Observe only
 * the focused item, and use already-computed intersection geometry: opening a
 * menu never synchronously measures its scroll height or bounding boxes. */
export function useClippedMenuFocus(panel: Ref<HTMLElement | null>, isOpen: () => boolean) {
  watch([panel, isOpen], ([root, open], _, cleanup) => {
    if (!root || !open || typeof IntersectionObserver === 'undefined') return
    let focused: Element | null = null
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const bounds = entry.rootBounds
        if (!bounds || !bounds.height || focused !== entry.target || document.activeElement !== focused
          || !isOpen() || entry.intersectionRatio >= 1) continue
        const before = entry.boundingClientRect.top - bounds.top
        const after = entry.boundingClientRect.bottom - bounds.bottom
        // An item taller than the port already straddles both edges; don't bounce it.
        if (before < 0 && after > 0) continue
        if (before < -0.5 || after > 0.5) root.scrollBy({ top: before < 0 ? before : after, behavior: 'instant' })
      }
    }, { root, threshold: 1 })
    function track() {
      if (focused) observer.unobserve(focused)
      const target = document.activeElement
      focused = target && target !== root && root?.contains(target) && target.matches(':focus-visible') ? target : null
      if (focused) observer.observe(focused)
    }
    track()
    root.addEventListener('focusin', track)
    cleanup(() => { observer.disconnect(); root.removeEventListener('focusin', track) })
  }, { flush: 'post', immediate: true })
}
