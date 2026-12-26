import { tAnime25d } from '../i18n/anime25d'
import { uiLocale } from '../i18n/runtime'
import type { IkiBuildResult } from './types'

async function fallbackMainThreadPsd(buffer: ArrayBuffer): Promise<IkiBuildResult> {
  const { buildIkiFromPsd } = await import('./ikiLoader')
  return buildIkiFromPsd(buffer)
}

/**
 * Offloads heavy PSD parsing, pixel compositing, and atlas encoding to a dedicated Web Worker
 * without statically pulling `ag-psd` or `@ikijs/editor` into the main-thread chunk graph.
 */
export function buildIkiFromPsdAsync(buffer: ArrayBuffer): Promise<IkiBuildResult> {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return fallbackMainThreadPsd(buffer)
  }
  return new Promise<IkiBuildResult>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./psdIki.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      void fallbackMainThreadPsd(buffer).then(resolve, reject)
      return
    }
    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }
    worker.onmessage = (event: MessageEvent<{ ok: true; result: IkiBuildResult } | { ok: false; message: string }>) => {
      cleanup()
      const data = event.data
      if (data?.ok) resolve(data.result)
      else reject(new Error(data?.message || tAnime25d('psdCanvasFailed')))
    }
    worker.onerror = (event: ErrorEvent) => {
      cleanup()
      reject(new Error(event.message || tAnime25d('psdCanvasFailed')))
    }
    worker.postMessage({ buffer, locale: uiLocale.value }, [buffer])
  })
}
