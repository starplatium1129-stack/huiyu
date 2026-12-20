import type { Component } from 'vue'
import { isWindowVisible } from '@/platform/windowVisibility'
import { scheduleBackgroundSteps } from './taskScheduler'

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

/** Existing panel owners can use the same quiet admission boundary; only byte
 * hints opt into abort-and-retry, never an already-running module evaluation. */
export function scheduleIdlePrewarm(
  tasks: ReadonlyArray<(signal: AbortSignal) => void | Promise<unknown>>,
  initialDelayMs = 0,
  stepDelayMs = 750,
  shouldYield?: () => boolean,
  kind: 'panel' | 'route-bytes' = 'panel',
): () => void {
  if (!connectionAllowsPrewarm()) return () => {}
  return scheduleBackgroundSteps(tasks, {
    delay: initialDelayMs, spacing: stepDelayMs, retryOnInterrupt: kind === 'route-bytes',
    blocked: () => !connectionAllowsPrewarm() || document.documentElement.dataset.overlayOpen === 'true' || !!shouldYield?.(),
  })
}
