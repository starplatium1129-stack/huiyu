import { uiLocale } from '../i18n/runtime.ts'
import type { PopularCharacter, SceneBlueprint } from './popularContent.ts'
import type { CatalogWorkerRequest, CatalogWorkerResponse } from '../workers/catalogParse.worker.ts'

/** Threshold (characters) above which synchronous JSON.parse should offload to the catalog worker. */
export const CATALOG_WORKER_PARSE_THRESHOLD = 256_000

const WORKER_IDLE_TIMEOUT_MS = 30_000

interface PendingTask {
  resolve: (value: CatalogWorkerResponse) => void
  reject: (reason?: unknown) => void
  cleanup?: () => void
}

let workerInstance: Worker | null = null
let workerDisabled = false
let nextTaskId = 1
let idleTimer: ReturnType<typeof setTimeout> | null = null
const pending = new Map<number, PendingTask>()

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleTerminate() {
  clearIdleTimer()
  if (pending.size > 0 || !workerInstance) return
  idleTimer = setTimeout(() => {
    idleTimer = null
    if (pending.size === 0 && workerInstance) {
      workerInstance.terminate()
      workerInstance = null
    }
  }, WORKER_IDLE_TIMEOUT_MS)
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function failAllPending(reason: unknown) {
  for (const [id, task] of pending) {
    pending.delete(id)
    task.cleanup?.()
    task.reject(reason)
  }
}

function ensureWorker(): Worker | null {
  if (workerDisabled || typeof Worker === 'undefined') return null
  if (workerInstance) {
    clearIdleTimer()
    return workerInstance
  }
  try {
    const worker = new Worker(new URL('../workers/catalogParse.worker.ts', import.meta.url), {
      type: 'module',
      name: 'huiyu-catalog-parse',
    })
    worker.onmessage = (event: MessageEvent<CatalogWorkerResponse>) => {
      const response = event.data
      if (!response) return
      const task = pending.get(response.id)
      if (!task) return
      pending.delete(response.id)
      task.cleanup?.()
      task.resolve(response)
      scheduleIdleTerminate()
    }
    worker.onerror = (event: ErrorEvent) => {
      const error = new Error(event.message || 'Catalog worker failed')
      worker.terminate()
      if (workerInstance === worker) workerInstance = null
      clearIdleTimer()
      failAllPending(error)
    }
    workerInstance = worker
    return worker
  } catch {
    workerDisabled = true
    return null
  }
}

export function canUseCatalogWorker(): boolean {
  return !workerDisabled && typeof Worker !== 'undefined'
}

function resolveWorkerUrl(url: string): string {
  if (typeof globalThis.location?.href === 'string') {
    return new URL(url, globalThis.location.href).href
  }
  return url
}

function dispatch(
  buildRequest: (id: number) => CatalogWorkerRequest,
  signal?: AbortSignal,
): Promise<CatalogWorkerResponse> {
  if (signal?.aborted) return Promise.reject(abortError())
  const worker = ensureWorker()
  if (!worker) return Promise.reject(new Error('Catalog worker unavailable'))
  const id = nextTaskId++
  return new Promise<CatalogWorkerResponse>((resolve, reject) => {
    const onAbort = () => {
      const task = pending.get(id)
      if (!task) return
      pending.delete(id)
      task.cleanup?.()
      try { worker.postMessage({ id, op: 'abort' } satisfies CatalogWorkerRequest) } catch { /* ignore */ }
      scheduleIdleTerminate()
      reject(abortError())
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    pending.set(id, { resolve, reject, cleanup })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      worker.postMessage(buildRequest(id))
    } catch (error) {
      pending.delete(id)
      cleanup()
      scheduleIdleTerminate()
      reject(error)
    }
  })
}

export async function parseJsonInWorker<T>(text: string, signal?: AbortSignal): Promise<T> {
  const response = await dispatch(id => ({ id, op: 'parse-text', text }), signal)
  if (!response.ok) {
    if (response.aborted) throw abortError()
    throw new Error(response.message)
  }
  return response.data as T
}

type WorkerFetchOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; status: number }

export async function fetchJsonInWorker<T>(
  url: string,
  options: { signal?: AbortSignal; cache?: RequestCache; priority?: 'high' | 'low' | 'auto' } = {},
): Promise<WorkerFetchOutcome<T>> {
  const resolved = resolveWorkerUrl(url)
  const response = await dispatch(
    id => ({ id, op: 'fetch-json', url: resolved, cache: options.cache, priority: options.priority }),
    options.signal,
  )
  if (!response.ok) {
    if (response.aborted) throw abortError()
    if (typeof response.status === 'number') return { ok: false, status: response.status }
    throw new Error(response.message)
  }
  return { ok: true, data: response.data as T }
}

export async function fetchAndGroupBlueprintsInWorker(
  url: string,
  options: { signal?: AbortSignal; cache?: RequestCache } = {},
): Promise<WorkerFetchOutcome<Map<string, SceneBlueprint[]>>> {
  const resolved = resolveWorkerUrl(url)
  const locale = uiLocale.value
  const response = await dispatch(
    id => ({ id, op: 'fetch-blueprints-grouped', url: resolved, cache: options.cache, locale }),
    options.signal,
  )
  if (!response.ok) {
    if (response.aborted) throw abortError()
    if (typeof response.status === 'number') return { ok: false, status: response.status }
    throw new Error(response.message)
  }
  return { ok: true, data: response.data as Map<string, SceneBlueprint[]> }
}

export async function groupBlueprintsInWorker(
  input: { raw?: unknown; text?: string },
  signal?: AbortSignal,
): Promise<Map<string, SceneBlueprint[]>> {
  const locale = uiLocale.value
  const response = await dispatch(
    id => ({ id, op: 'group-blueprints', raw: input.raw, text: input.text, locale }),
    signal,
  )
  if (!response.ok) {
    if (response.aborted) throw abortError()
    throw new Error(response.message)
  }
  return response.data as Map<string, SceneBlueprint[]>
}

export async function fetchPopularCharactersInWorker(
  url: string,
  options: { signal?: AbortSignal; priority?: 'high' | 'low' | 'auto' } = {},
): Promise<WorkerFetchOutcome<PopularCharacter[]>> {
  const resolved = resolveWorkerUrl(url)
  const locale = uiLocale.value
  const response = await dispatch(
    id => ({ id, op: 'fetch-popular-characters', url: resolved, priority: options.priority, locale }),
    options.signal,
  )
  if (!response.ok) {
    if (response.aborted) throw abortError()
    if (typeof response.status === 'number') return { ok: false, status: response.status }
    throw new Error(response.message)
  }
  return { ok: true, data: response.data as PopularCharacter[] }
}

export async function parsePopularCharactersInWorker(
  input: { raw?: unknown; text?: string },
  signal?: AbortSignal,
): Promise<PopularCharacter[]> {
  const locale = uiLocale.value
  const response = await dispatch(
    id => ({ id, op: 'parse-popular-characters', raw: input.raw, text: input.text, locale }),
    signal,
  )
  if (!response.ok) {
    if (response.aborted) throw abortError()
    throw new Error(response.message)
  }
  return response.data as PopularCharacter[]
}
