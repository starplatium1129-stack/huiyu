import type { ArtworkDerivativeLease } from '../../application/artwork/artworkRepository.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import { IMAGE_RESULT_RETRY_BYTES, readImageResultBody } from '../../api/imageResultBody'
import { desktopRuntimeFetch, desktopRuntimeIdentity } from './runtime.ts'
import { assertWorkspaceMediaAuthority, rememberWorkspaceMedia, workspaceMediaAuthority } from './workspaceMediaSource.ts'

// Count keys and strings conservatively as UTF-16, retaining only recent pages.
const THUMBNAIL_CACHE_LIMIT = 96
const THUMBNAIL_CACHE_BYTES = 8 * 1024 * 1024

interface SharedRead<T> {
  controller: AbortController
  promise: Promise<T>
  readers: number
}

interface Derivative {
  blob: Blob
  url: string
  readers: number
}

function readShared<T>(reads: Map<string, SharedRead<T>>, key: string,
  read: (signal: AbortSignal, refreshDeadline: () => void) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  let entry = reads.get(key)
  if (!entry) {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refreshDeadline = () => {
      clearTimeout(timer)
      if (!controller.signal.aborted) timer = setTimeout(() => controller.abort(new DOMException(tPlatformRuntime('mediaReadTimeout'), 'TimeoutError')), 35_000)
    }
    refreshDeadline()
    const cleanup = () => {
      clearTimeout(timer)
      if (reads.get(key)?.controller === controller) reads.delete(key)
    }
    controller.signal.addEventListener('abort', cleanup, { once: true })
    entry = { controller, readers: 0, promise: read(controller.signal, refreshDeadline).finally(() => {
      cleanup()
      controller.signal.removeEventListener('abort', cleanup)
    }) }
    reads.set(key, entry)
  }
  const pending = entry
  pending.readers++
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const release = () => {
      if (settled) return false
      settled = true
      signal?.removeEventListener('abort', abort)
      pending.controller.signal.removeEventListener('abort', cancelled)
      if (--pending.readers === 0 && reads.get(key) === pending) pending.controller.abort()
      return true
    }
    const abort = () => { if (release()) reject(signal?.reason) }
    const cancelled = () => { if (release()) reject(pending.controller.signal.reason) }
    signal?.addEventListener('abort', abort, { once: true })
    pending.controller.signal.addEventListener('abort', cancelled, { once: true })
    pending.promise.then(value => { if (release()) resolve(value) }, error => { if (release()) reject(error) })
  })
}

/** Desktop thumbnails are derived in the workspace, so cold gallery visits never
 * download originals just to create previews. Original reads only share in-flight
 * work: resolved large blobs remain owned and released by their callers. */
export function createDesktopArtworkMedia(requireAuthority: () => void, readThumbnail: (id: string) => Promise<string | null>) {
  const images = new Map<string, SharedRead<Blob | null>>()
  const derivativeReads = new Map<string, SharedRead<Derivative | null>>()
  const derivatives = new Map<string, Derivative>()
  const pendingThumbnails = new Map<string, Promise<string | null>>()
  const renderingThumbnails = new Map<string, object>()
  const thumbnails = new Map<string, string>()
  let thumbnailBytes = 0
  let mediaAuthority = desktopRuntimeIdentity()
  function key(id: string) {
    requireAuthority()
    const authority = desktopRuntimeIdentity()
    if (authority !== mediaAuthority) {
      mediaAuthority = authority
      clearImageDerivatives()
      thumbnails.clear()
      thumbnailBytes = 0
      pendingThumbnails.clear()
      renderingThumbnails.clear()
      for (const pending of images.values()) pending.controller.abort()
    }
    return JSON.stringify([authority, id])
  }
  function forget(identity: string) {
    const previous = thumbnails.get(identity)
    if (previous !== undefined) { thumbnailBytes -= (identity.length + previous.length) * 2; thumbnails.delete(identity) }
  }
  function remember(identity: string, value: string) {
    forget(identity)
    const bytes = (identity.length + value.length) * 2
    if (!value || bytes > THUMBNAIL_CACHE_BYTES) return
    thumbnails.set(identity, value); thumbnailBytes += bytes
    while (thumbnails.size > THUMBNAIL_CACHE_LIMIT || thumbnailBytes > THUMBNAIL_CACHE_BYTES) {
      forget(thumbnails.keys().next().value!)
    }
  }
  function forgetThumbnail(id: string) {
    const identity = key(id)
    forget(identity)
    pendingThumbnails.delete(identity)
    renderingThumbnails.delete(identity)
    const prefix = identity + '/'
    for (const key of derivatives.keys()) if (key.startsWith(prefix)) derivatives.delete(key)
    for (const [key, pending] of derivativeReads) if (key.startsWith(prefix)) pending.controller.abort()
  }
  function clearImageDerivatives() {
    derivatives.clear()
    for (const pending of derivativeReads.values()) pending.controller.abort()
  }
  function trimDerivatives() {
    let bytes = 0
    for (const entry of derivatives.values()) bytes += entry.blob.size
    for (const [identity, entry] of derivatives) {
      if (derivatives.size <= THUMBNAIL_CACHE_LIMIT && bytes <= THUMBNAIL_CACHE_BYTES) break
      if (entry.readers > 0) continue
      derivatives.delete(identity)
      bytes -= entry.blob.size
    }
  }

  async function getImageDerivative(id: string, width?: number, signal?: AbortSignal): Promise<ArtworkDerivativeLease | null> {
    if (width !== undefined && (!Number.isSafeInteger(width) || width < 1 || width > 8192)) throw new Error(tPlatformRuntime('mediaPreviewWidthInvalid'))
    const variant = width === undefined ? 0 : [560, 1120, 1680, 2240, 3360, 4480, 8192].find(bucket => bucket >= width) ?? 8192
    return readImageDerivative(id, variant ? `?width=${variant}` : '', signal)
  }
  async function getImageThumbnail(id: string, tier: 256 | 560, signal?: AbortSignal): Promise<ArtworkDerivativeLease | null> {
    return readImageDerivative(id, `?tier=${tier}`, signal)
  }
  async function readImageDerivative(id: string, query: string, signal?: AbortSignal): Promise<ArtworkDerivativeLease | null> {
    signal?.throwIfAborted()
    const authority = key(id)
    const identity = authority + '/' + query
    const entry = derivatives.get(identity) ?? await readShared(derivativeReads, identity, async readSignal => {
      const path = '/api/workspace/media/' + encodeURIComponent(id) + '/derivative'
      const response = await desktopRuntimeFetch(path + query, { signal: readSignal, cache: 'no-cache' })
      try {
        if (response.status === 404) return null
        if (!response.ok) throw new Error(tPlatformRuntime('mediaPreviewIncomplete'))
        const mime = response.headers.get('content-type')
        if (mime !== 'image/jpeg' && mime !== 'image/webp') throw new Error(tPlatformRuntime('mediaPreviewFormatInvalid'))
        const blob = await response.blob()
        readSignal.throwIfAborted()
        if (blob.type !== mime || !blob.size) throw new Error(tPlatformRuntime('mediaPreviewPartial'))
        const value = { blob, url: '', readers: 0 }
        derivatives.set(identity, value)
        return value
      } finally {
        if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
      }
    }, signal)
    signal?.throwIfAborted()
    if (key(id) !== authority) throw new Error(tPlatformRuntime('mediaConnChanged'))
    if (!entry || derivatives.get(identity) !== entry) return null
    const current = entry
    derivatives.delete(identity)
    derivatives.set(identity, current)
    current.url ||= URL.createObjectURL(current.blob)
    current.readers++
    trimDerivatives()
    let released = false
    return {
      url: current.url,
      bytes: current.blob.size,
      invalidate() {
        // A late decode failure must not evict a newer copy or another size.
        if (!released && derivatives.get(identity) === current) derivatives.delete(identity)
      },
      release() {
        if (released) return
        released = true
        if (--current.readers > 0) return
        URL.revokeObjectURL(current.url)
        current.url = ''
        trimDerivatives()
      },
    }
  }
  async function fetchImage(id: string, signal: AbortSignal, refreshDeadline: () => void): Promise<Blob | null> {
    signal.throwIfAborted()
    const authority = workspaceMediaAuthority()
    const path = `/api/workspace/media/${encodeURIComponent(id)}/content`
    let response: Response | undefined
    const read = async () => {
      signal.throwIfAborted()
      assertWorkspaceMediaAuthority(authority)
      response = await desktopRuntimeFetch(path, { signal })
      if (!response.ok) throw new Error(tPlatformRuntime('mediaOriginalIncomplete'))
      return response
    }
    const receipt = (result: Response) => {
      const totalHeader = result.headers.get('X-Workspace-Media-Total-Bytes')
      const bytes = Number(totalHeader)
      const mime = result.headers.get('X-Workspace-Media-Mime')
      const sha256 = result.headers.get('X-Workspace-Media-Sha256')
      if (!totalHeader || !Number.isSafeInteger(bytes) || bytes < 0 || !mime || !sha256
        || result.headers.get('X-Workspace-Media-Offset') !== '0') throw new Error(tPlatformRuntime('mediaOriginalInfoIncomplete'))
      return { alias: id, sha256, bytes, mime }
    }
    try {
      const initial = await read()
      const media = receipt(initial)
      if (media.mime.startsWith('video/') && initial.body) {
        // A long original can take longer than the initial read deadline without stalling.
        refreshDeadline()
      }
      const videoBody = media.mime.startsWith('video/') && initial.body
        ? initial.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, output) {
            if (chunk.byteLength) refreshDeadline()
            output.enqueue(chunk)
          },
        }), { signal })
        : undefined
      const blob = videoBody
        ? await new Response(videoBody, { headers: { 'Content-Type': media.mime } }).blob()
        : media.mime.startsWith('image/') && media.bytes <= IMAGE_RESULT_RETRY_BYTES
        ? await readImageResultBody(initial, signal, async () => {
            const result = await read()
            const next = receipt(result)
            if (next.sha256 !== media.sha256 || next.bytes !== media.bytes || next.mime !== media.mime) {
              throw new Error(tPlatformRuntime('mediaOriginalMismatch'))
            }
            return result
          })
        : await initial.blob()
      signal.throwIfAborted()
      if (blob.size !== media.bytes) throw new Error(tPlatformRuntime('mediaOriginalIncomplete'))
      const original = blob.type === media.mime ? blob : new Blob([blob], { type: media.mime })
      rememberWorkspaceMedia(original, media, authority)
      return original
    } catch (error) {
      signal.throwIfAborted()
      if (response?.status === 404) return null
      throw error
    } finally {
      // An early rejection must release the full stream before its timer and
      // shared-reader entry retire, even when no caller reads the response body.
      if (response && !response.bodyUsed) await response.body?.cancel().catch(() => {})
    }
  }

  async function getImage(id: string, signal?: AbortSignal): Promise<Blob | null> {
    signal?.throwIfAborted()
    const identity = key(id)
    const value = await readShared(images, identity, (readSignal, refreshDeadline) => fetchImage(id, readSignal, refreshDeadline), signal)
    signal?.throwIfAborted()
    if (key(id) !== identity) throw new Error(tPlatformRuntime('mediaConnChanged'))
    return value
  }
  async function getThumbnail(id: string): Promise<string | null> {
    const identity = key(id)
    const cached = thumbnails.get(identity)
    if (cached) { remember(identity, cached); return cached }
    let pending = pendingThumbnails.get(identity)
    if (!pending) {
      pending = readThumbnail(id)
      pendingThumbnails.set(identity, pending)
    }
    try {
      const value = await pending
      if (key(id) !== identity) throw new Error(tPlatformRuntime('mediaConnChanged'))
      // Explicit publication wins over an earlier read; a released read cannot
      // repopulate memory after deleteImage has removed it from the pending map.
      const latest = thumbnails.get(identity)
      if (latest !== undefined) return latest
      if (value && pendingThumbnails.get(identity) === pending) remember(identity, value)
      return value
    } finally { if (pendingThumbnails.get(identity) === pending) pendingThumbnails.delete(identity) }
  }
  async function setThumbnail(id: string, value: string) {
    const identity = key(id)
    renderingThumbnails.delete(identity)
    remember(identity, value)
  }
  async function cacheThumbnail(id: string, blob: Blob) {
    const identity = key(id)
    const rendering = {}
    renderingThumbnails.set(identity, rendering)
    try {
      const { blobThumbDataUrl } = await import('../../utils/imageThumb.ts')
      const value = await blobThumbDataUrl(blob)
      // Deletion, explicit publication or a newer render supersedes this work.
      if (value && renderingThumbnails.get(identity) === rendering && key(id) === identity) remember(identity, value)
    } finally { if (renderingThumbnails.get(identity) === rendering) renderingThumbnails.delete(identity) }
  }
  return { getImage, getImageDerivative, getImageThumbnail, clearImageDerivatives, getThumbnail, setThumbnail, cacheThumbnail, forgetThumbnail }
}
