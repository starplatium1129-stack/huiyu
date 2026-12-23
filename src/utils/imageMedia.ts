import { resolveRuntimeUrl, runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { abortableTask } from './abortableTask'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export function imageFormat(buffer: ArrayBuffer): { ext: string; mime: string } {
  if (isPng(buffer)) return { ext: 'png', mime: 'image/png' }
  const bytes = new Uint8Array(buffer)
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { ext: 'jpg', mime: 'image/jpeg' }
  const text = new TextDecoder().decode(bytes.subarray(0, 12))
  if (text.startsWith('RIFF') && text.slice(8) === 'WEBP') return { ext: 'webp', mime: 'image/webp' }
  if (/^GIF8[79]a/.test(text)) return { ext: 'gif', mime: 'image/gif' }
  if (text.startsWith('BM')) return { ext: 'bmp', mime: 'image/bmp' }
  if (text.slice(4, 8) === 'ftyp' && /^avi[fs]$/.test(text.slice(8, 12))) return { ext: 'avif', mime: 'image/avif' }
  throw new Error(tUtilsDrawing('imgMediaFormatUnknown'))
}

/** Apply a detected MIME, or repair absent metadata, without changing image bytes. */
export async function withImageMime(blob: Blob, mime = blob.type): Promise<Blob> {
  const type = mime && mime !== 'application/octet-stream' ? mime : imageFormat(await blob.slice(0, 12).arrayBuffer()).mime
  if (blob.type === type) return blob
  if (blob instanceof File) return new File([blob], blob.name, { type, lastModified: blob.lastModified })
  return blob.slice(0, blob.size, type)
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

/** 检查 ArrayBuffer 是否为有效 PNG */
export function isPng(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 8) return false
  const head = new Uint8Array(buffer, 0, 8)
  for (let i = 0; i < 8; i++) {
    if (head[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

// Blob bytes are immutable. Cache only their digest, never a full image buffer;
// each observer still owns its independent source/session validity checks.
const digests = new WeakMap<Blob, Promise<string>>()
export async function imageBlobDigest(blob: Blob, check: () => void) {
  check()
  let digest = digests.get(blob)
  if (!digest) {
    digest = blob.arrayBuffer().then(bytes => crypto.subtle.digest('SHA-256', bytes))
      .then(bytes => [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join(''))
    digests.set(blob, digest)
    void digest.catch(() => { if (digests.get(blob) === digest) digests.delete(blob) })
  }
  const sha256 = await digest
  check()
  return { sha256 }
}

interface ImageDimensions {
  readonly width: number
  readonly height: number
}

const dimensions = new Map<string, ImageDimensions>()
let identity: string | undefined
function imageKey(src: string | null | undefined): string {
  const current = runtimeResourceIdentity()
  if (identity !== current) { identity = current; dimensions.clear() }
  const url = resolveRuntimeUrl(src)
  // Inline image bytes must not become a cache key; only numeric geometry is retained.
  return url.startsWith('data:') ? '' : url
}

export function cachedImageDimensions(src: string | null | undefined): ImageDimensions | undefined {
  const key = imageKey(src), entry = dimensions.get(key)
  if (entry) { dimensions.delete(key); dimensions.set(key, entry) }
  return entry
}

export function rememberImageDimensions(src: string | null | undefined, width: number, height: number): ImageDimensions | undefined {
  const key = imageKey(src)
  if (!key || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
  const entry = Object.freeze({ width, height })
  dimensions.delete(key); dimensions.set(key, entry)
  while (dimensions.size > 512) dimensions.delete(dimensions.keys().next().value!)
  return entry
}

interface ImageRead {
  controller: AbortController
  current(): boolean
  read(): Promise<void>
  finish(error?: unknown): void
}

/** One actual image read; cancelling its observer admits only the latest queued read
 * after the underlying storage/bridge work has really settled. No media is owned here. */
export function createImageReadSlot() {
  let active: ImageRead | null = null, queued: ImageRead | null = null, reading = false
  function stop() {
    const previous = active
    active = null; queued = null
    previous?.controller.abort()
    previous?.finish()
  }
  async function pump() {
    if (reading || !queued) return
    const request = queued
    queued = null
    if (!request.current()) { request.finish(); if (active === request) active = null; return }
    reading = true
    try { await request.read() }
    catch (error) { request.finish(error) }
    finally {
      request.finish()
      if (active === request) active = null
      reading = false
      void pump()
    }
  }
  function read<T>(operation: (signal: AbortSignal) => Promise<T>, owner: {
    signal: AbortSignal; current(): boolean
  }): Promise<T | undefined> {
    stop()
    if (owner.signal.aborted || !owner.current()) return Promise.resolve(undefined)
    const controller = new AbortController()
    const abort = () => controller.abort(owner.signal.reason)
    owner.signal.addEventListener('abort', abort, { once: true })
    let settled = false, result: T | undefined
    const completion = new Promise<T | undefined>((resolve, reject) => {
      const request: ImageRead = {
        controller,
        current: () => active === request && !controller.signal.aborted && owner.current(),
        read: async () => { const value = await operation(controller.signal); if (request.current()) result = value },
        finish: error => {
          if (settled) return
          settled = true
          owner.signal.removeEventListener('abort', abort)
          if (error && request.current()) reject(error)
          else resolve(result)
        },
      }
      active = request; queued = request
    })
    // Stop the caller's wait without releasing the actual read's occupied slot.
    const observed = abortableTask(() => completion, controller.signal).catch(error => {
      if (!controller.signal.aborted) throw error
      return undefined
    })
    void pump()
    return observed
  }
  return { read, stop }
}
