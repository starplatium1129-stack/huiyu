import type { Component } from 'vue'
import { isWindowVisible, observeWindowVisibility } from '@/platform/windowVisibility'

export type AsyncPanelLoader<T extends Component = Component> = () => Promise<{ default: T }>

type NetworkHint = { saveData?: boolean; effectiveType?: string }

const resolvedModules = new WeakMap<AsyncPanelLoader<Component>, { default: Component }>()
const inflightLoaders = new WeakMap<AsyncPanelLoader<Component>, Promise<{ default: Component }>>()
const resolvedModulesByKey = new Map<string, { default: Component }>()
const inflightByKey = new Map<string, Promise<{ default: Component }>>()
const invokingKeys = new Set<string>()

function connectionAllowsPrewarm(): boolean {
  if (typeof navigator === 'undefined') return false
  const connection = (navigator as Navigator & { connection?: NetworkHint }).connection
  return !connection?.saveData && !/^(slow-)?2g$/.test(connection?.effectiveType ?? '')
}

export function canPrewarmChunks(): boolean {
  return connectionAllowsPrewarm() && isWindowVisible()
}

function peekModule<T extends Component = Component>(loader: AsyncPanelLoader<T>, key?: string): { default: T } | null {
  const byLoader = resolvedModules.get(loader as AsyncPanelLoader<Component>)
  if (byLoader) return byLoader as { default: T }
  return key ? ((resolvedModulesByKey.get(key) as { default: T } | undefined) ?? null) : null
}

/** Synchronous O(1) lookup so AsyncPanel can render a prewarmed component on frame 0 with zero spinner flash. */
export function peekAsyncPanel<T extends Component = Component>(loader: AsyncPanelLoader<T>, key?: string): T | null {
  return peekModule(loader, key)?.default ?? null
}

/** Deduplicated loader that preserves the original ES module namespace (so defineAsyncComponent unwraps `.default` natively). */
export function loadAsyncPanel<T extends Component = Component>(loader: AsyncPanelLoader<T>, key?: string): Promise<{ default: T }> {
  const cached = peekModule(loader, key)
  if (cached) return Promise.resolve(cached)
  const loaderKey = loader as AsyncPanelLoader<Component>
  const existing = inflightLoaders.get(loaderKey) ?? (key && !invokingKeys.has(key) ? inflightByKey.get(key) : undefined)
  if (existing) return existing as Promise<{ default: T }>

  // Invoke `loader()` synchronously before storing `inflightByKey` so wrapper loaders
  // that call `loadAsyncPanel(innerLoader, sameKey)` never receive the outer promise
  // and form an indirect multi-step Promise cycle (which would hang forever).
  let inner: Promise<{ default: T }>
  if (key) invokingKeys.add(key)
  try {
    inner = Promise.resolve(loader())
  } catch (error) {
    return Promise.reject(error)
  } finally {
    if (key) invokingKeys.delete(key)
  }

  // If the inner loader itself registered `inflightByKey` for this key, reuse it directly.
  if (key && inflightByKey.get(key) === (inner as Promise<{ default: Component }>)) {
    const shared = inner as Promise<{ default: Component }>
    inflightLoaders.set(loaderKey, shared)
    void shared.then(
      module => { resolvedModules.set(loaderKey, module) },
      () => {},
    ).finally(() => {
      if (inflightLoaders.get(loaderKey) === shared) inflightLoaders.delete(loaderKey)
    })
    return inner
  }

  const pending = inner
    .then(module => {
      resolvedModules.set(loaderKey, module)
      if (key) resolvedModulesByKey.set(key, module)
      return module
    })
    .finally(() => {
      if (inflightLoaders.get(loaderKey) === pending) inflightLoaders.delete(loaderKey)
      if (key && inflightByKey.get(key) === pending) inflightByKey.delete(key)
    })
  inflightLoaders.set(loaderKey, pending as Promise<{ default: Component }>)
  if (key) inflightByKey.set(key, pending as Promise<{ default: Component }>)
  return pending
}

/** Warm an async panel chunk in the background without throwing or blocking interaction. */
export function prefetchAsyncPanel(loader: AsyncPanelLoader, key?: string): void {
  if (!canPrewarmChunks() || peekModule(loader, key)) return
  if (inflightLoaders.has(loader) || (key && inflightByKey.has(key))) return
  void loadAsyncPanel(loader, key).catch(() => {})
}

/** Run lightweight prewarm tasks one-by-one during browser idle slices so they never compete with input or paint. */
export function scheduleIdlePrewarm(
  tasks: ReadonlyArray<() => void>,
  initialDelayMs = 260,
  stepDelayMs = 90,
  shouldYield?: () => boolean,
): () => void {
  if (typeof window === 'undefined' || !tasks.length || !connectionAllowsPrewarm()) return () => {}
  let index = 0
  let visible = false
  let cancelled = false
  let due = performance.now() + initialDelayMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let idleId: number | undefined
  let stopVisibility: (() => void) | undefined

  function clearPending() {
    if (timer !== undefined) clearTimeout(timer)
    if (idleId !== undefined) window.cancelIdleCallback(idleId)
    timer = idleId = undefined
  }
  function stop() {
    cancelled = true
    clearPending()
    stopVisibility?.()
    stopVisibility = undefined
  }
  function run() {
    idleId = undefined
    if (cancelled || !visible || document.hidden) return
    // An idle callback can arrive during a network wait or a composited
    // transition. Retry the same task next time instead of skipping it.
    if (!shouldYield?.()) {
      try { tasks[index++]?.() } catch { /* Prefetch errors stay silent until explicitly opened. */ }
    }
    if (index >= tasks.length) { stop(); return }
    due = performance.now() + stepDelayMs
    scheduleNext()
  }
  function scheduleNext() {
    if (cancelled || !visible) return
    timer = setTimeout(() => {
      timer = undefined
      if (cancelled || !visible || document.hidden) return
      if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
        idleId = window.requestIdleCallback(run, { timeout: 1200 })
      } else run()
    }, Math.max(0, due - performance.now()))
  }

  // WebView2 can stay document-visible in the tray. Pause both scheduling
  // stages; returning to the window resumes without replaying completed work.
  stopVisibility = observeWindowVisibility(shown => {
    visible = shown
    if (shown) scheduleNext()
    else clearPending()
  })
  return stop
}
