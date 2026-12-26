/**
 * Zero-dependency Store-mode ZIP archive builder (UTF-8 filenames + CRC32).
 * Images (PNG/JPEG/WebP) are already compressed, so Store mode avoids CPU overhead
 * while keeping standard ZIP compatibility across Windows/macOS/Linux.
 */

export interface ZipStoreEntry {
  name: string
  data: Uint8Array
  mtime?: Date
}

// Slice-by-4 IEEE 802.3 CRC32 tables: 4x fewer loop iterations than byte-at-a-time lookup.
const [CRC_T0, CRC_T1, CRC_T2, CRC_T3] = (() => {
  const t0 = new Uint32Array(256)
  const t1 = new Uint32Array(256)
  const t2 = new Uint32Array(256)
  const t3 = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    t0[i] = c >>> 0
  }
  for (let i = 0; i < 256; i++) {
    t1[i] = (t0[t0[i]! & 0xff]! ^ (t0[i]! >>> 8)) >>> 0
    t2[i] = (t0[t1[i]! & 0xff]! ^ (t1[i]! >>> 8)) >>> 0
    t3[i] = (t0[t2[i]! & 0xff]! ^ (t2[i]! >>> 8)) >>> 0
  }
  return [t0, t1, t2, t3] as const
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  let i = 0
  const len = bytes.length
  const limit = len - 3
  while (i < limit) {
    crc ^= (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24))
    crc = CRC_T3[crc & 0xff]!
      ^ CRC_T2[(crc >>> 8) & 0xff]!
      ^ CRC_T1[(crc >>> 16) & 0xff]!
      ^ CRC_T0[(crc >>> 24) & 0xff]!
    i += 4
  }
  while (i < len) {
    crc = CRC_T0[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
    i++
  }
  return (crc ^ 0xffffffff) >>> 0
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
    const { time, date } = dosTimeDate(entry.mtime ?? new Date())

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, 0x0800, true) // UTF-8 filename flag
    lv.setUint16(8, 0, true) // method: store
    lv.setUint16(10, time, true)
    lv.setUint16(12, date, true)
    lv.setUint32(14, checksum, true)
    lv.setUint32(18, data.byteLength, true)
    lv.setUint32(22, data.byteLength, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)

    parts.push(local, data as Uint8Array<ArrayBuffer>)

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
    cv.setUint32(20, data.byteLength, true)
    cv.setUint32(24, data.byteLength, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralRecords.push(central)

    offset += local.byteLength + data.byteLength
  }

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
