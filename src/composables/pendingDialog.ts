import { watch } from 'vue'

let cancelPrevious: (() => void) | undefined

/** Share ownership only while a panel is loading. Once visible, its own focus
 * and dismissal logic take over. Older responses may warm the cache, not open. */
export function claimPanelOpening(cancel: () => void) {
  cancelPrevious?.()
  cancelPrevious = cancel
  return () => { if (cancelPrevious === cancel) cancelPrevious = undefined }
}

export function beginDialogOpening(path: () => string, onCancel?: () => void) {
  const listeners = new AbortController()
  const { signal } = listeners
  const release = claimPanelOpening(cancel)
  const stop = watch(path, cancel, { flush: 'sync' })
  function finish() {
    if (signal.aborted) return
    release()
    stop()
    listeners.abort()
  }
  function cancel() {
    if (signal.aborted) return
    finish()
    onCancel?.()
  }
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) cancel()
  }, { signal })
  // A warm shortcut can open an existing panel without a new download.
  window.addEventListener('focusin', event => {
    if (event.target instanceof Element && event.target.closest('dialog[open], [aria-modal="true"]')) cancel()
  }, { signal })
  return { signal, finish }
}
