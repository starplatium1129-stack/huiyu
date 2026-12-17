const deferredPreviewDisposers = new WeakMap<Element, () => void>()

export function registerDeferredPreviewDispose(el: Element, dispose: () => void, fallbackMs = 400): () => void {
  let done = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    if (done) return
    done = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (deferredPreviewDisposers.get(el) === run) {
      deferredPreviewDisposers.delete(el)
    }
    dispose()
  }
  deferredPreviewDisposers.get(el)?.()
  deferredPreviewDisposers.set(el, run)
  timer = setTimeout(run, fallbackMs)
  return run
}

export function flushDeferredPreviewDispose(el: Element | null | undefined): void {
  if (!el) return
  deferredPreviewDisposers.get(el)?.()
}
