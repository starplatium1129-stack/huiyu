// Ownership follows the visible surface, not the lifetime of its cached DOM.
// A dialog can contain another popover; only the last release may thaw the page.
let owners = 0

export function acquireOverlayBackdrop(): () => void {
  if (typeof document === 'undefined') return () => {}
  const root = document.documentElement
  if (++owners === 1) root.dataset.overlayOpen = 'true'
  let held = true
  return () => {
    if (!held) return
    held = false
    if (--owners === 0) delete root.dataset.overlayOpen
  }
}
