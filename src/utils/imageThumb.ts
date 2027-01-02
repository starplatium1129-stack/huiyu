export { thumbKey } from './storageKeys.ts'
import type { CardPreviewImage } from '../workers/imageWorkerProtocol.ts'

/** 作品册缩略图：从已解码图片或 Blob 降采样成 JPEG dataURL（KV 缓存用）。 */

/** Header-only preflight before browser codecs allocate pixels. */
export async function withinImageDecodeBudget(blob: Blob): Promise<boolean> {
  return Boolean(await imageSizeWithinDecodeBudget(blob))
}

/** Encoded dimensions before EXIF orientation; the browser owns orientation. */
async function imageSizeWithinDecodeBudget(blob: Blob): Promise<{ width: number; height: number } | null> {
  if (!blob.size || blob.size > 20 * 1024 * 1024) return null
  const WINDOW = 65536
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, WINDOW)).arrayBuffer())
  if (head.length < 12) return null
  const headView = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const ascii = (bytes: Uint8Array, at: number, n: number) => String.fromCharCode(...bytes.subarray(at, at + n))
  let width = 0, height = 0
  try {
    if (head.length >= 24 && head[0] === 0x89 && ascii(head, 1, 3) === 'PNG') {
      width = headView.getUint32(16); height = headView.getUint32(20)
      for (let at = 8; at + 12 <= blob.size;) {
        let size: number, type: string
        if (at + 8 <= head.length) {
          size = headView.getUint32(at)
          type = ascii(head, at + 4, 4)
        } else {
          const chunk = new Uint8Array(await blob.slice(at, at + 8).arrayBuffer())
          if (chunk.length < 8) return null
          size = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength).getUint32(0)
          type = ascii(chunk, 4, 4)
        }
        if (type === 'acTL') return null
        if (at + 12 + size > blob.size) return null
        // Per APNG spec, acTL must precede the first IDAT chunk; no need to read megabytes of pixel data.
        if (type === 'IDAT' || type === 'IEND') break
        at += 12 + size
      }
    } else if (head[0] === 0xff && head[1] === 0xd8) {
      let buf = head, bufView = headView, bufOffset = 0
      const ensure = async (pos: number, needed: number): Promise<boolean> => {
        if (pos + needed > blob.size) return false
        if (pos >= bufOffset && pos + needed <= bufOffset + buf.length) return true
        bufOffset = pos
        buf = new Uint8Array(await blob.slice(pos, Math.min(blob.size, pos + Math.max(WINDOW, needed))).arrayBuffer())
        bufView = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
        return buf.length >= needed
      }
      for (let at = 2; at + 2 <= blob.size;) {
        if (!await ensure(at, 2)) break
        if (buf[at - bufOffset] !== 0xff) { at++; continue }
        while (at + 1 < blob.size && await ensure(at + 1, 1) && buf[at + 1 - bufOffset] === 0xff) at++
        if (at + 2 > blob.size || !await ensure(at, 2)) break
        const marker = buf[at + 1 - bufOffset]
        if (marker === 0xd9 || marker === 0xda) break // EOI or SOS (image scan begins)
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue }
        if (!await ensure(at, 4)) break
        const size = bufView.getUint16(at + 2 - bufOffset)
        if (size < 2 || at + 2 + size > blob.size) return null
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          if (!await ensure(at, 9)) return null
          height = bufView.getUint16(at + 5 - bufOffset)
          width = bufView.getUint16(at + 7 - bufOffset)
          break
        }
        at += 2 + size
      }
    } else if (head.length >= 30 && ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') {
      const format = ascii(head, 12, 4)
      if (format === 'VP8X') {
        if (head[20] & 2) return null
        width = 1 + head[24] + (head[25] << 8) + (head[26] << 16)
        height = 1 + head[27] + (head[28] << 8) + (head[29] << 16)
      } else if (format === 'VP8 ') { width = headView.getUint16(26, true) & 16383; height = headView.getUint16(28, true) & 16383 }
      else if (format === 'VP8L') { const bits = headView.getUint32(21, true); width = (bits & 16383) + 1; height = ((bits >>> 14) & 16383) + 1 }
    }
  } catch { return null }
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 32 * 1024 * 1024
    ? { width, height } : null
}

/** Read dimensions without retaining decoded pixels or temporary object URLs. */
export async function measureImageBlob(blob: Blob): Promise<{ width: number | null; height: number | null }> {
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob)
      try { return { width: bitmap.width, height: bitmap.height } }
      finally { bitmap.close() }
    }
  } catch { /* Use the image element decoder when bitmap decoding is unavailable. */ }
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    const finish = (width: number | null, height: number | null) => {
      img.onload = img.onerror = null
      img.removeAttribute('src')
      URL.revokeObjectURL(url)
      resolve({ width, height })
    }
    img.onload = () => finish(img.naturalWidth || null, img.naturalHeight || null)
    img.onerror = () => finish(null, null)
    img.src = url
  })
}
let decoding = 0
let backfilling = 0

async function canvasThumb(
  source: CanvasImageSource,
  sourceW: number,
  sourceH: number,
  maxWidth: number,
  quality: number,
): Promise<string> {
  if (sourceW > 8192 || sourceH > 8192 || sourceW * sourceH > 32 * 1024 * 1024) return ''
  const scale = Math.min(1, maxWidth / sourceW)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(sourceW * scale))
  canvas.height = Math.max(1, Math.round(sourceH * scale))
  let blob: Blob | null
  try {
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return ''
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
  } finally {
    // Native encoding owns the pixels until its callback completes.
    canvas.width = canvas.height = 0
  }
  if (!blob) return ''
  return readThumbDataUrl(blob)
}

function readThumbDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>(resolve => {
    const reader = new FileReader()
    const finish = (value: string) => {
      reader.onload = reader.onerror = reader.onabort = null
      resolve(value)
    }
    reader.onload = () => finish(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = reader.onabort = () => finish('')
    try { reader.readAsDataURL(blob) } catch { finish('') }
  })
}

/** 从已解码的 <img> 异步出缩略图；回填繁忙时跳过，避免 load 突发堆积画布。 */
export async function jpegThumbDataUrl(img: HTMLImageElement, maxWidth = 560, quality = 0.82): Promise<string> {
  if (!img.naturalWidth || !img.naturalHeight || backfilling >= 2) return ''
  backfilling++
  try { return await canvasThumb(img, img.naturalWidth, img.naturalHeight, maxWidth, quality) }
  finally { backfilling-- }
}

/** 从 Blob 解码并出缩略图；失败返回 ''（调用方忽略即可）。 */
export async function blobThumbDataUrl(blob: Blob, maxWidth = 560, quality = 0.82, signal?: AbortSignal): Promise<string> {
  if (decoding >= 2) return ''
  decoding++
  try {
    if (!await withinImageDecodeBudget(blob)) return ''
    signal?.throwIfAborted()
    const thumbnail = await import('../workers/offscreenImages.ts').then(worker => worker.runOffscreenImage({
      kind:'thumbnail', blob, width:maxWidth, quality, format:'image/jpeg',
    }, signal)).catch(() => null)
    signal?.throwIfAborted()
    return thumbnail ? await readThumbDataUrl(thumbnail.blob) : await decodeThumb(blob, maxWidth, quality)
  } catch { return '' }
  finally { decoding-- }
}

async function decodeThumb(blob: Blob, maxWidth: number, quality: number): Promise<string> {
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob)
      let encoding: Promise<string>
      // Drawing happens before the first await; serialization no longer needs the source.
      try { encoding = canvasThumb(bitmap, bitmap.width, bitmap.height, maxWidth, quality) }
      finally { bitmap.close() }
      const out = await encoding
      if (out) return out
    }
  } catch { /* 落到 <img> 兜底 */ }
  return await new Promise(resolve => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    const cleanup = () => {
      img.onload = img.onerror = null
      img.removeAttribute('src')
      URL.revokeObjectURL(url)
    }
    img.onload = async () => {
      let encoding: Promise<string>
      try { encoding = canvasThumb(img, img.naturalWidth, img.naturalHeight, maxWidth, quality) }
      finally { cleanup() }
      try { resolve(await encoding) }
      catch { resolve('') }
    }
    img.onerror = () => { resolve(''); cleanup() }
    img.src = url
  })
}

let previewDecodes = 0
const waiting = new Set<() => void>()
function acquire(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (previewDecodes < 2) { previewDecodes++; return Promise.resolve() }
  return new Promise((resolve, reject) => {
    const cleanup = () => { waiting.delete(ready); signal.removeEventListener('abort', abort) }
    const ready = () => { if (previewDecodes < 2) { cleanup(); previewDecodes++; resolve() } }
    const abort = () => { cleanup(); reject(signal.reason) }
    waiting.add(ready); signal.addEventListener('abort', abort, { once: true })
  })
}

async function encode(source: CanvasImageSource, width: number, height: number, target: number, signal: AbortSignal): Promise<CardPreviewImage | null> {
  signal.throwIfAborted()
  const scale = Math.min(1, target / width), canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale)); canvas.height = Math.max(1, Math.round(height * scale))
  try {
    const context = canvas.getContext('2d')
    if (!context) return null
    context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high'
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', .95))
    signal.throwIfAborted()
    return blob ? { blob, width: canvas.width, height: canvas.height } : null
  }
  finally { canvas.width = canvas.height = 0 }
}

/** Alpha and full display resolution stay intact; only wall-sized pixels are retained. */
export async function cardPreviewImage(blob: Blob, width: number, signal: AbortSignal): Promise<CardPreviewImage | null> {
  await acquire(signal)
  try {
    const size = await imageSizeWithinDecodeBudget(blob)
    signal.throwIfAborted()
    if (!size) return null
    const workerPreview = await import('../workers/offscreenImages.ts').then(worker => worker.runOffscreenImage({
      kind:'thumbnail', blob, width, quality:.95, format:'image/webp', resizeDecode: Math.min(size.width, size.height) > width,
    }, signal)).catch(() => null)
    signal.throwIfAborted()
    if (workerPreview) return workerPreview
    try {
      let bitmap: ImageBitmap | undefined
      // Either header edge can become the displayed width after EXIF rotation.
      // Resize only when both exceed the target, so small originals never upscale.
      if (Math.min(size.width, size.height) > width) {
        try { bitmap = await createImageBitmap(blob, { resizeWidth: width, resizeQuality: 'high', imageOrientation: 'from-image' }) }
        catch { signal.throwIfAborted() }
        // A codec that resizes before rotating must not leave the card undersized.
        if (bitmap && bitmap.width < width) { bitmap.close(); bitmap = undefined }
      }
      bitmap ??= await createImageBitmap(blob)
      let encoding: Promise<CardPreviewImage | null>
      // encode draws before its first await; no source pixels are needed during serialization.
      try { encoding = encode(bitmap, bitmap.width, bitmap.height, width, signal) }
      finally { bitmap.close() }
      return await encoding
    } catch { signal.throwIfAborted() }
    const url = URL.createObjectURL(blob), image = new Image()
    const abort = () => image.removeAttribute('src')
    try {
      signal.addEventListener('abort', abort, { once: true }); image.decoding = 'async'; image.src = url
      await image.decode()
      return await encode(image, image.naturalWidth, image.naturalHeight, width, signal)
    } catch { signal.throwIfAborted(); return null }
    finally {
      signal.removeEventListener('abort', abort); image.removeAttribute('src'); URL.revokeObjectURL(url)
    }
  } finally {
    // Native encoding cannot be interrupted. Keep the slot until its callback
    // settles even after cancellation; the caller discards any late result.
    previewDecodes--; for (const ready of waiting) ready()
  }
}
