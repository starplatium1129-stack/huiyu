/**
 * Zero-dependency Store-mode ZIP archive builder (UTF-8 filenames + CRC32).
 * Images (PNG/JPEG/WebP) are already compressed, so Store mode avoids CPU overhead
 * while keeping standard ZIP compatibility across Windows/macOS/Linux.
 */

import { crc32 } from './crc32.ts'

export interface ZipStoreEntry {
  name: string
  data: Uint8Array
  mtime?: Date
}

export interface ZipBlobEntry {
  name: string
  blob: Blob
  mtime?: Date
}

function dosTimeDate(date: Date): { time: number; date: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()))
  const time = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((date.getSeconds() >> 1) & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f)
  return { time, date: dosDate }
}

function sanitizeZipEntryName(raw: string): string {
  const leaf = raw.split(/[\\/]/).pop()?.trim() || 'artwork.png'
  const cleaned = leaf.replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_').replace(/^\.+|\.+$/g, '')
  return cleaned || 'artwork.png'
}

function uniqueEntryName(raw: string, used: Set<string>): string {
  const base = sanitizeZipEntryName(raw)
  const lower = base.toLowerCase()
  if (!used.has(lower)) {
    used.add(lower)
    return base
  }
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`
    const key = candidate.toLowerCase()
    if (!used.has(key)) {
      used.add(key)
      return candidate
    }
  }
  return `${stem}-${Date.now()}${ext}`
}

function buildZipEntryHeaders(
  nameBytes: Uint8Array,
  checksum: number,
  byteLength: number,
  offset: number,
  mtime?: Date,
): { local: Uint8Array<ArrayBuffer>; central: Uint8Array<ArrayBuffer> } {
  const { time, date } = dosTimeDate(mtime ?? new Date())

  const local = new Uint8Array(30 + nameBytes.length)
  const lv = new DataView(local.buffer)
  lv.setUint32(0, 0x04034b50, true)
  lv.setUint16(4, 20, true) // version needed: 2.0
  lv.setUint16(6, 0x0800, true) // UTF-8 filename flag
  lv.setUint16(8, 0, true) // method: store
  lv.setUint16(10, time, true)
  lv.setUint16(12, date, true)
  lv.setUint32(14, checksum, true)
  lv.setUint32(18, byteLength, true)
  lv.setUint32(22, byteLength, true)
  lv.setUint16(26, nameBytes.length, true)
  lv.setUint16(28, 0, true)
  local.set(nameBytes, 30)

  const central = new Uint8Array(46 + nameBytes.length)
  const cv = new DataView(central.buffer)
  cv.setUint32(0, 0x02014b50, true)
  cv.setUint16(4, 20, true)
  cv.setUint16(6, 20, true)
  cv.setUint16(8, 0x0800, true)
  cv.setUint16(10, 0, true)
  cv.setUint16(12, time, true)
  cv.setUint16(14, date, true)
  cv.setUint32(16, checksum, true)
  cv.setUint32(20, byteLength, true)
  cv.setUint32(24, byteLength, true)
  cv.setUint16(28, nameBytes.length, true)
  cv.setUint16(30, 0, true)
  cv.setUint16(32, 0, true)
  cv.setUint16(34, 0, true)
  cv.setUint16(36, 0, true)
  cv.setUint32(38, 0, true)
  cv.setUint32(42, offset, true)
  central.set(nameBytes, 46)

  return { local, central }
}

function finalizeStoreZip(parts: BlobPart[], centralRecords: readonly Uint8Array<ArrayBuffer>[], offset: number): Blob {
  let centralSize = 0
  for (const record of centralRecords) {
    parts.push(record)
    centralSize += record.byteLength
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, centralRecords.length, true)
  ev.setUint16(10, centralRecords.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)
  parts.push(eocd)

  return new Blob(parts, { type: 'application/zip' })
}

export function buildStoreZip(entries: readonly ZipStoreEntry[]): Blob {
  const encoder = new TextEncoder()
  const usedNames = new Set<string>()
  const parts: BlobPart[] = []
  const centralRecords: Uint8Array<ArrayBuffer>[] = []
  let offset = 0

  for (const entry of entries) {
    const name = uniqueEntryName(entry.name, usedNames)
    const nameBytes = encoder.encode(name)
    const data = entry.data
    const checksum = crc32(data)
    const { local, central } = buildZipEntryHeaders(nameBytes, checksum, data.byteLength, offset, entry.mtime)

    parts.push(local, data as Uint8Array<ArrayBuffer>)
    centralRecords.push(central)
    offset += local.byteLength + data.byteLength
  }

  return finalizeStoreZip(parts, centralRecords, offset)
}

/**
 * Stream-friendly Store-mode ZIP assembly from Blobs: reads one entry at a time
 * for CRC32 and retains Blob references instead of pinning all image bytes in RAM.
 */
export async function buildStoreZipFromBlobs(entries: readonly ZipBlobEntry[]): Promise<Blob> {
  const encoder = new TextEncoder()
  const usedNames = new Set<string>()
  const parts: BlobPart[] = []
  const centralRecords: Uint8Array<ArrayBuffer>[] = []
  let offset = 0

  for (const entry of entries) {
    const name = uniqueEntryName(entry.name, usedNames)
    const nameBytes = encoder.encode(name)
    const bytes = new Uint8Array(await entry.blob.arrayBuffer())
    const checksum = crc32(bytes)
    const { local, central } = buildZipEntryHeaders(nameBytes, checksum, bytes.byteLength, offset, entry.mtime)

    parts.push(local, bytes.byteLength === entry.blob.size ? entry.blob : bytes)
    centralRecords.push(central)
    offset += local.byteLength + bytes.byteLength
  }

  return finalizeStoreZip(parts, centralRecords, offset)
}
