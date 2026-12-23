import type { StoredImageRecord } from '@/platform/web/imageStore'
import { createBackup, normalizeBackup, summarizeBackup } from './backupCore'
import { withImageMime } from './imageMedia'
import { getBackupSizeMessage, MAX_BACKUP_BYTES } from './storageKeys'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

export interface BackupExportProgress { completed: number; total: number }

function checkSize(bytes: number, limit: number) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) throw new Error(tUtilsChatCompanion('backupOversizeAborted', { base: getBackupSizeMessage() }))
}
function checkAbort(signal?: AbortSignal) {
  // i18n-ignore: internal AbortError reason
  if (signal?.aborted) throw new DOMException('已取消备份', 'AbortError')
}

function readImageDataUrl(blob: Blob, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    checkAbort(signal)
    const reader = new FileReader()
    const cleanup = () => { signal?.removeEventListener('abort', abort); reader.onload = reader.onerror = reader.onabort = null }
    // i18n-ignore: internal AbortError reason
    const abort = () => { reader.abort(); cleanup(); reject(new DOMException('已取消备份', 'AbortError')) }
    reader.onload = () => { const result = String(reader.result || ''); cleanup(); resolve(result) }
    reader.onerror = () => { const error = reader.error ?? new Error(tUtilsChatCompanion('backupReadImageFailed')); cleanup(); reject(error) }
    // i18n-ignore: internal AbortError reason
    reader.onabort = () => { cleanup(); reject(new DOMException('已取消备份', 'AbortError')) }
    signal?.addEventListener('abort', abort, { once: true })
    try { reader.readAsDataURL(blob) } catch (error) { cleanup(); reject(error) }
  })
}

/** Serialize one image at a time into Blob parts, not an all-images base64 array
 * plus one huge JSON string. Output stays schema v2 and is validated by the same
 * importer. This bounds the encoding working set, not total browser memory.
 */
export async function buildBackupBlob(
  payload: Omit<Parameters<typeof createBackup>[0], 'images'>,
  images: StoredImageRecord[],
  options: {
    signal?: AbortSignal
    onProgress?: (progress: BackupExportProgress) => void
    read?: typeof readImageDataUrl
    maxBytes?: number
  } = {},
) {
  const limit = options.maxBytes ?? MAX_BACKUP_BYTES
  checkSize(limit, MAX_BACKUP_BYTES)
  checkAbort(options.signal)
  const preparedImages: StoredImageRecord[] = []
  for (const record of images) {
    checkAbort(options.signal)
    if (!(record.blob instanceof Blob) || !record.blob.size) throw new Error(tUtilsChatCompanion('backupImageUnreadable', { id: record.id }))
    let blob: Blob
    try { blob = await withImageMime(record.blob) }
    catch {
      checkAbort(options.signal)
      throw new Error(tUtilsChatCompanion('backupImageUnrecognized', { name: record.name || record.id, id: record.id, type: record.blob.type || tUtilsChatCompanion('backupUnknownMimeType') }))
    }
    if (!/^image\/(?:png|jpeg|webp|gif|bmp|avif)$/i.test(blob.type)) {
      throw new Error(tUtilsChatCompanion('backupUnsupportedImageFormat', { name: record.name || record.id, id: record.id, type: blob.type }))
    }
    preparedImages.push(blob === record.blob ? record : { ...record, blob, type: blob.type })
  }
  checkAbort(options.signal)
  images = preparedImages
  const prefixes = images.map(record => `data:${record.blob.type};base64,`)
  // Small placeholders let the existing importer check metadata/IDs/MIME before
  // any expensive file reading. Actual payloads are checked again below.
  const backup = createBackup({ ...payload, images: images.map((record, index) => ({
    id: record.id, name: record.name, type: record.type, size: record.blob.size,
    created_at: record.created_at, dataUrl: `${prefixes[index]}YQ==`,
  })) })
  const { images: metadata, ...header } = backup
  const prefix = `${JSON.stringify(header).slice(0, -1)},"images":[`
  const suffix = ']}'
  const parts: Blob[] = [new Blob([prefix])]
  let bytes = parts[0].size + new Blob([suffix]).size
  const estimated = metadata.reduce((sum, record, index) => sum
    + new Blob([JSON.stringify({ ...record, dataUrl: '' })]).size
    + prefixes[index].length + 4 * Math.ceil(images[index].blob.size / 3)
    + (index ? 1 : 0), bytes)
  checkSize(estimated, limit)
  options.onProgress?.({ completed: 0, total: images.length })
  for (let index = 0; index < images.length; index++) {
    checkAbort(options.signal)
    const dataUrl = await (options.read ?? readImageDataUrl)(images[index].blob, options.signal)
    checkAbort(options.signal)
    const record = normalizeBackup({ images: [{ ...metadata[index], dataUrl }] }).images[0]
    const part = new Blob([index ? ',' : '', JSON.stringify(record)])
    bytes += part.size
    checkSize(bytes, limit)
    parts.push(part)
    options.onProgress?.({ completed: index + 1, total: images.length })
  }
  checkAbort(options.signal)
  parts.push(new Blob([suffix]))
  const blob = new Blob(parts, { type: 'application/json;charset=utf-8' })
  checkSize(blob.size, limit)
  return { blob, summary: summarizeBackup(backup) }
}
