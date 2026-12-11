import { createImageWorkerPool } from './imageWorkerPool.ts'
import type { ImageOperation } from './imageWorkerProtocol.ts'

let pool: ReturnType<typeof createImageWorkerPool> | undefined
function visibility() { pool?.setPaused(document.hidden) }
function release() {
  document.removeEventListener('visibilitychange', visibility)
  pool?.stop(); pool = undefined
}

/** Lazy, same-origin worker. Callers keep their existing DOM fallback. */
export async function runOffscreenImage(operation: ImageOperation, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' || typeof document === 'undefined') return null
  if (!pool) {
    pool = createImageWorkerPool(() => new Worker(new URL('./imageProcessing.worker.ts', import.meta.url), { type: 'module' }))
    document.addEventListener('visibilitychange', visibility)
    addEventListener('pagehide', release, { once: true })
    visibility()
  }
  return pool.run(operation, signal)
}
