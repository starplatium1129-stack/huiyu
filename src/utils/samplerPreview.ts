// Only accept Blob URLs issued by a live observer, never URLs supplied by a server.
const owned = new Set<string>()
export const isSamplerPreview = (url: string) => owned.has(url)

export function samplerPreview(path: string, fetchFrame: (url: string, init: RequestInit) => Promise<Response>) {
  let current = '', version = ''
  let pending: AbortController | undefined
  function release() {
    if (current) {
      owned.delete(current)
      URL.revokeObjectURL(current)
      current = version = ''
    }
  }
  return {
    async read(progress: { previewVersion?: string; previewDataUrl?: string | null }, signal: AbortSignal) {
      const next = progress.previewVersion
      if (!next || !/^[a-f0-9]{32}$/.test(next)) return
      if (next === version) { progress.previewDataUrl = current; return }
      pending?.abort()
      const request = pending = new AbortController()
      const abort = () => request.abort()
      if (signal.aborted) return
      signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(abort, 1500)
      try {
        const response = await fetchFrame(path + '?previewFrame=' + next, {
          signal: request.signal, cache: 'no-store', headers: { Accept: 'image/jpeg' },
        })
        if (!response.ok || response.headers.get('content-type') !== 'image/jpeg') {
          await response.body?.cancel()
          return
        }
        const blob = await response.blob()
        if (request.signal.aborted || !blob.size || blob.size > 512 * 1024) return
        const url = URL.createObjectURL(blob)
        release()
        owned.add(url)
        current = progress.previewDataUrl = url
        version = next
      } catch {
        // A newer frame may have replaced this one. Progress remains authoritative.
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (pending === request) pending = undefined
      }
    },
    close() { pending?.abort(); release() },
  }
}
