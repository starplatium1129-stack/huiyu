/**
 * Slice-by-4 IEEE 802.3 CRC32 (4x fewer loop iterations than byte-at-a-time lookup).
 * Shared by PNG chunk encoding and Store-mode ZIP assembly.
 */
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

export function crc32(bytes: Uint8Array): number {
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
