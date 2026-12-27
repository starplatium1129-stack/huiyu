import { tAnime25d } from '../i18n/anime25d'
import { uiLocale } from '../i18n/runtime'
import type { IkiBuildResult } from './types'

async function fallbackMainThreadBananaRig(files: readonly File[], signal?: AbortSignal): Promise<IkiBuildResult> {
  const { importBananaRigFolder } = await import('./bananaRigImport')
  return importBananaRigFolder(files, signal)
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

/**
 * Offloads BananaRig folder validation, PNG decoding, mesh/atlas generation, and encoding
 * to a dedicated Web Worker without statically pulling `@ikijs/editor` or `@ikijs/format`
 * into the main-thread chunk graph.
 */
export function importBananaRigFolderAsync(files: readonly File[], signal?: AbortSignal): Promise<IkiBuildResult> {
  if (signal?.aborted) return Promise.reject(abortError())
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
    return fallbackMainThreadBananaRig(files, signal)
  }
  return new Promise<IkiBuildResult>((resolve, reject) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./bananaRig.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      void fallbackMainThreadBananaRig(files, signal).then(resolve, reject)
      return
    }
    let settled = false
    const cleanup = () => {
      settled = true
      signal?.removeEventListener('abort', onAbort)
      worker.onmessage = null
      worker.onerror = null
      worker.terminate()
    }
    const onAbort = () => {
      if (settled) return
      cleanup()
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.onmessage = (event: MessageEvent<{ ok: true; result: IkiBuildResult } | { ok: false; message: string }>) => {
      if (settled) return
      cleanup()
      const data = event.data
      if (data?.ok) resolve(data.result)
      else reject(new Error(data?.message || tAnime25d('bananaAtlasEncodeFailed')))
    }
    worker.onerror = (event: ErrorEvent) => {
      if (settled) return
      cleanup()
      reject(new Error(event.message || tAnime25d('bananaAtlasEncodeFailed')))
    }
    try {
      const entries = files.map(file => ({ path: file.webkitRelativePath, file }))
      worker.postMessage({ entries, locale: uiLocale.value })
    } catch {
      cleanup()
      void fallbackMainThreadBananaRig(files, signal).then(resolve, reject)
    }
  })
}
