/**
 * Binary slot header & seqlock protocol shared with `desktop-tauri/src-tauri/src/webview_shm.rs`.
 * Pure TypeScript (no DOM or Tauri globals) so unit/contract tests can verify every memory boundary.
 */

export const SHM_MAGIC_LE = 0x4d535948 // ASCII "HYSM" in little-endian u32
export const SHM_PROTOCOL_VERSION = 1
export const SHM_HEADER_BYTES = 64
export const SHM_SLOT_COUNT = 2

export const SHM_CHANNEL_PREVIEW = 1
export const SHM_CHANNEL_CATALOG = 2

export const SHM_FORMAT_RGBA8 = 1
export const SHM_FORMAT_JPEG = 2
export const SHM_FORMAT_JSON_UTF8 = 3

export const SHM_FLAG_READ_ONLY_SNAPSHOT = 1 << 0
export const SHM_FLAG_HAS_TAG = 1 << 1
export const SHM_FLAG_FINAL_FRAME = 1 << 2

export type ShmChannelName = 'preview' | 'catalog'

export interface ShmSlotMeta {
  kind: 'aics-shm-slot'
  channel: ShmChannelName
  channelId: number
  generation: number
  slotIndex: number
  capacity: number
  headerBytes: number
}

export interface ShmAttachReply {
  supported: boolean
  channel: ShmChannelName
  channelId: number
  generation: number
  slotCount: number
  slotCapacity: number
  headerBytes: number
}

export interface ShmFrameReceipt {
  ok: boolean
  fallback: boolean
  channel: ShmChannelName
  generation: number
  slotIndex: number
  frameVersion: number
  seq: number
  payloadFormat: number
  payloadLength: number
  width: number
  height: number
  stride: number
  etag?: string | null
  version?: string | null
}

export interface ShmDecodedHeader {
  protocolVersion: number
  channelId: number
  slotIndex: number
  seqBegin: bigint
  seqEnd: bigint
  frameVersion: bigint
  payloadFormat: number
  payloadLength: number
  width: number
  height: number
  stride: number
  flags: number
  contentTagLo: bigint
}

export type ShmReadResult<T> =
  | { ok: true; value: T; header: ShmDecodedHeader }
  | { ok: false; reason: 'invalid-header' | 'seq-mismatch' | 'bounds' | 'torn-frame' }

export function channelIdFor(name: ShmChannelName): number {
  return name === 'preview' ? SHM_CHANNEL_PREVIEW : SHM_CHANNEL_CATALOG
}

export function decodeShmHeader(buffer: ArrayBuffer): ShmDecodedHeader | null {
  if (buffer.byteLength < SHM_HEADER_BYTES) return null
  const view = new DataView(buffer, 0, SHM_HEADER_BYTES)
  if (view.getUint32(0x00, true) !== SHM_MAGIC_LE) return null
  const protocolVersion = view.getUint16(0x04, true)
  if (protocolVersion !== SHM_PROTOCOL_VERSION) return null
  const channelId = view.getUint8(0x06)
  const slotIndex = view.getUint8(0x07)
  if (slotIndex >= SHM_SLOT_COUNT) return null
  const seqBegin = view.getBigUint64(0x08, true)
  const frameVersion = view.getBigUint64(0x10, true)
  const payloadFormat = view.getUint32(0x18, true)
  const payloadLength = view.getUint32(0x1c, true)
  const width = view.getUint32(0x20, true)
  const height = view.getUint32(0x24, true)
  const stride = view.getUint32(0x28, true)
  const flags = view.getUint32(0x2c, true)
  const contentTagLo = view.getBigUint64(0x30, true)
  const seqEnd = view.getBigUint64(0x38, true)
  if (payloadLength > buffer.byteLength - SHM_HEADER_BYTES) return null
  return {
    protocolVersion,
    channelId,
    slotIndex,
    seqBegin,
    seqEnd,
    frameVersion,
    payloadFormat,
    payloadLength,
    width,
    height,
    stride,
    flags,
    contentTagLo,
  }
}

function validatePreRead(
  buffer: ArrayBuffer,
  expectedChannelId: number,
  expectedSlotIndex: number,
  expectedSeq: number,
  expectedFrameVersion: number,
  expectedPayloadLength: number,
): ShmDecodedHeader | 'invalid-header' | 'seq-mismatch' | 'bounds' {
  const header = decodeShmHeader(buffer)
  if (!header) return 'invalid-header'
  if (header.channelId !== expectedChannelId || header.slotIndex !== expectedSlotIndex) {
    return 'invalid-header'
  }
  const wantSeq = BigInt(expectedSeq)
  const wantFrame = BigInt(expectedFrameVersion)
  if (
    (header.seqBegin & 1n) !== 0n
    || header.seqBegin !== header.seqEnd
    || header.seqBegin !== wantSeq
    || header.frameVersion !== wantFrame
  ) {
    return 'seq-mismatch'
  }
  if (
    header.payloadLength === 0
    || header.payloadLength !== expectedPayloadLength
    || header.payloadLength > buffer.byteLength - SHM_HEADER_BYTES
  ) {
    return 'bounds'
  }
  return header
}

function verifySeqlockUnchanged(buffer: ArrayBuffer, expectedSeq: bigint): boolean {
  if (buffer.byteLength < SHM_HEADER_BYTES) return false
  const view = new DataView(buffer, 0, SHM_HEADER_BYTES)
  return view.getBigUint64(0x08, true) === expectedSeq && view.getBigUint64(0x38, true) === expectedSeq
}

/**
 * Zero-copy synchronous reader: exposes a `Uint8Array` view directly over the
 * mapped WebView2 `ArrayBuffer` and verifies seqlock stability before and after consumption.
 */
export function readShmPayloadZeroCopy<T>(
  buffer: ArrayBuffer,
  expectedChannelId: number,
  expectedSlotIndex: number,
  expectedSeq: number,
  expectedFrameVersion: number,
  expectedPayloadLength: number,
  consume: (payload: Uint8Array, header: ShmDecodedHeader) => T,
): ShmReadResult<T> {
  const checked = validatePreRead(
    buffer,
    expectedChannelId,
    expectedSlotIndex,
    expectedSeq,
    expectedFrameVersion,
    expectedPayloadLength,
  )
  if (typeof checked === 'string') return { ok: false, reason: checked }
  const payload = new Uint8Array(buffer, SHM_HEADER_BYTES, checked.payloadLength)
  const value = consume(payload, checked)
  if (!verifySeqlockUnchanged(buffer, checked.seqBegin)) {
    return { ok: false, reason: 'torn-frame' }
  }
  return { ok: true, value, header: checked }
}

/**
 * Zero-copy asynchronous reader for WebCodecs `ImageDecoder` / WebGPU texture upload.
 * Checks seqlock both before creating the view and after the async consumer finishes.
 */
export async function readShmPayloadZeroCopyAsync<T>(
  buffer: ArrayBuffer,
  expectedChannelId: number,
  expectedSlotIndex: number,
  expectedSeq: number,
  expectedFrameVersion: number,
  expectedPayloadLength: number,
  consume: (payload: Uint8Array, header: ShmDecodedHeader) => Promise<T> | T,
): Promise<ShmReadResult<T>> {
  const checked = validatePreRead(
    buffer,
    expectedChannelId,
    expectedSlotIndex,
    expectedSeq,
    expectedFrameVersion,
    expectedPayloadLength,
  )
  if (typeof checked === 'string') return { ok: false, reason: checked }
  const payload = new Uint8Array(buffer, SHM_HEADER_BYTES, checked.payloadLength)
  const value = await consume(payload, checked)
  if (!verifySeqlockUnchanged(buffer, checked.seqBegin)) {
    return { ok: false, reason: 'torn-frame' }
  }
  return { ok: true, value, header: checked }
}

export function parseShmSlotMeta(raw: unknown): ShmSlotMeta | null {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object') return null
  const record = obj as Record<string, unknown>
  if (record.kind !== 'aics-shm-slot') return null
  if (record.channel !== 'preview' && record.channel !== 'catalog') return null
  if (
    typeof record.channelId !== 'number'
    || typeof record.generation !== 'number'
    || typeof record.slotIndex !== 'number'
    || typeof record.capacity !== 'number'
    || typeof record.headerBytes !== 'number'
  ) {
    return null
  }
  if (
    !Number.isSafeInteger(record.generation) || record.generation <= 0
    || !Number.isInteger(record.slotIndex) || record.slotIndex < 0 || record.slotIndex >= SHM_SLOT_COUNT
    || record.headerBytes !== SHM_HEADER_BYTES
    || record.capacity < SHM_HEADER_BYTES
  ) {
    return null
  }
  return {
    kind: 'aics-shm-slot',
    channel: record.channel,
    channelId: record.channelId,
    generation: record.generation,
    slotIndex: record.slotIndex,
    capacity: record.capacity,
    headerBytes: record.headerBytes,
  }
}

export const SHM_PREVIEW_TOKEN_PREFIX = 'shm-preview:'

export function formatShmPreviewToken(generation: number, slotIndex: number, seq: number, version: string): string {
  return `${SHM_PREVIEW_TOKEN_PREFIX}${generation}:${slotIndex}:${seq}:${version}`
}

export function isShmPreviewToken(value: string): boolean {
  return value.startsWith(SHM_PREVIEW_TOKEN_PREFIX)
}
