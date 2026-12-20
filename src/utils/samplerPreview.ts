import { isShmPreviewToken } from './webviewShmProtocol.ts'

export interface SamplerPreviewShmPort {
  isSupported(): boolean
  readFrame(path: string, version: string, sessionToken: string | undefined, signal: AbortSignal): Promise<{ token: string } | null>
  isLiveToken(url: string): boolean
  dropToken(token: string): void
  releaseChannel(): Promise<void>
}

let shmPort: SamplerPreviewShmPort | null = null
const channelUsers = new Set<symbol>()
export const supportsBinarySamplerPolling = () => Boolean(shmPort?.isSupported())

export function configureSamplerPreviewShmPort(port: SamplerPreviewShmPort | null): void {
  shmPort = port
}

// Only accept Blob URLs or live WebView2 SHM tokens issued by an active observer,
// never URLs supplied by a server.
const owned = new Set<string>()
export const isSamplerPreview = (url: string) => owned.has(url) || Boolean(shmPort?.isLiveToken(url))

export interface SamplerPreviewOptions {
  sessionToken?: () => string | undefined
}

export function samplerPreview(
  path: string,
  fetchFrame: (url: string, init: RequestInit) => Promise<Response>,
  options: SamplerPreviewOptions = {},
) {
  let current = '', version = ''
  const owner = Symbol()
  let usedPort: SamplerPreviewShmPort | null = null
  let pending: AbortController | undefined
  function release() {
    if (current) {
      if (isShmPreviewToken(current)) {
        shmPort?.dropToken(current)
      } else {
        owned.delete(current)
        URL.revokeObjectURL(current)
      }
      current = version = ''
    }
  }
  return {
    async read(progress: { previewVersion?: string; previewDataUrl?: string | null }, signal: AbortSignal) {
      const next = progress.previewVersion
      if (!next || !/^[a-f0-9]{32}$/.test(next)) return
      if (next === version && (!isShmPreviewToken(current) || shmPort?.isLiveToken(current))) { progress.previewDataUrl = current; return }
      if (signal.aborted) return
      pending?.abort()
      const request = pending = new AbortController()
      const abort = () => request.abort()
      signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(abort, 1500)
      try {
        const activeShm = shmPort
        if (activeShm?.isSupported()) {
          channelUsers.add(owner)
          usedPort = activeShm
          // The native invoke itself may outlive an AbortSignal. Give it a
          // bounded share of the preview budget and reserve time for HTTP.
          const attempt = new AbortController()
          const stop = () => attempt.abort()
          request.signal.addEventListener('abort', stop, { once: true })
          const limit = setTimeout(stop, 750)
          const aborted = new Promise<null>(resolve => attempt.signal.addEventListener('abort', () => resolve(null), { once: true }))
          const shmFrame = await Promise.race([
            activeShm.readFrame(path, next, options.sessionToken?.(), attempt.signal).catch(() => null), aborted,
          ]).finally(() => {
            clearTimeout(limit)
            request.signal.removeEventListener('abort', stop)
            stop()
          })
          if (shmFrame && !request.signal.aborted) {
            release()
            current = progress.previewDataUrl = shmFrame.token
            version = next
            return
          }
          if (request.signal.aborted) return
        }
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
    close() {
      pending?.abort()
      release()
      if (channelUsers.delete(owner) && !channelUsers.size) void usedPort?.releaseChannel()
      usedPort = null
    },
  }
}
