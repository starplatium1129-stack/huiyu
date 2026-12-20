// Deliberately no import() or modulepreload here: even Vite's CSS preload helper
// installs live stylesheets. Low priority GETs only fill the ordinary HTTP cache.
import { yieldToBrowser } from './taskScheduler'

type RouteBytes = Record<string, string[]>
type Pending<T> = { signal: AbortSignal; result: Promise<T> }
let index: RouteBytes | undefined, reading: Pending<RouteBytes | undefined> | undefined
const cached = new Set<string>(), transfers = new Map<string, Pending<void>>()
const lowPriority = { cache: 'force-cache', credentials: 'same-origin', mode: 'same-origin', priority: 'low' } as const

async function readIndex(signal: AbortSignal) {
  if (index || signal.aborted) return index
  if (reading && !reading.signal.aborted) return reading.result
  // There are no production chunks on a Vite development server.
  const source = document.querySelector<HTMLMetaElement>('meta[name="huiyu-route-bytes"]')?.content
  if (!source) return
  const url = new URL(source, document.baseURI)
  if (url.origin !== location.origin) return
  const result = fetch(url, { ...lowPriority, signal }).then(async response => {
    if (!response.ok) return
    const parsed = await response.json() as RouteBytes
    if (!signal.aborted) index = parsed
    return index
  })
  reading = { signal, result }
  try { return await result } finally { if (reading?.result === result) reading = undefined }
}

async function cacheFile(path: string, signal: AbortSignal) {
  if (signal.aborted || !/^_app\/[\w.~@+-]+\.(?:js|css)$/.test(path) || cached.has(path)) return
  const active = transfers.get(path)
  if (active && !active.signal.aborted) return active.result
  const url = new URL(import.meta.env.BASE_URL + path, document.baseURI)
  const result = fetch(url, { ...lowPriority, signal }).then(async response => {
    if (!response.ok) return
    await response.blob() // Drain the transfer off the JS heap; never parse its contents.
    if (!signal.aborted) cached.add(path)
  })
  transfers.set(path, { signal, result })
  try { await result } finally { if (transfers.get(path)?.result === result) transfers.delete(path) }
}

/** At most one resource in flight per route; five deliberate menu hints may
 * progress in parallel. Shared chunks and the metadata read are deduplicated.
 * Abort stops further work and permits a future admission to resume the route. */
export async function prefetchRouteBytes(path: string, signal: AbortSignal) {
  if (signal.aborted) return
  try {
    const manifest = await readIndex(signal)
    const files = manifest?.[path]
    if (!Array.isArray(files)) return
    for (const file of files) {
      if (signal.aborted) return
      if (cached.has(file)) continue
      await cacheFile(file, signal)
      if (!signal.aborted) await yieldToBrowser()
    }
  } catch { /* Optional hint. Real navigation owns error reporting and retries. */ }
}
