import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SHM_CHANNEL_CATALOG,
  SHM_CHANNEL_PREVIEW,
  SHM_FLAG_FINAL_FRAME,
  SHM_FLAG_HAS_TAG,
  SHM_FLAG_READ_ONLY_SNAPSHOT,
  SHM_FORMAT_JSON_UTF8,
  SHM_FORMAT_RGBA8,
  SHM_HEADER_BYTES,
  SHM_MAGIC_LE,
  SHM_PROTOCOL_VERSION,
  decodeShmHeader,
  parseShmSlotMeta,
  readShmPayloadZeroCopy,
  readShmPayloadZeroCopyAsync,
} from '../../src/utils/webviewShmProtocol.ts'
import {
  apiClient,
  configureApiTransport,
  configureCatalogSliceReader,
  readOptionalCatalogJson,
} from '../../src/api/client.ts'

function writeSlot(
  buffer: ArrayBuffer,
  opts: {
    channelId: number
    slotIndex: number
    seqBegin: bigint
    seqEnd: bigint
    frameVersion: bigint
    format: number
    payload: Uint8Array
    width?: number
    height?: number
    stride?: number
    flags?: number
  },
) {
  const view = new DataView(buffer)
  view.setUint32(0x00, SHM_MAGIC_LE, true)
  view.setUint16(0x04, SHM_PROTOCOL_VERSION, true)
  view.setUint8(0x06, opts.channelId)
  view.setUint8(0x07, opts.slotIndex)
  view.setBigUint64(0x08, opts.seqBegin, true)
  view.setBigUint64(0x10, opts.frameVersion, true)
  view.setUint32(0x18, opts.format, true)
  view.setUint32(0x1c, opts.payload.byteLength, true)
  view.setUint32(0x20, opts.width ?? 0, true)
  view.setUint32(0x24, opts.height ?? 0, true)
  view.setUint32(0x28, opts.stride ?? 0, true)
  view.setUint32(0x2c, opts.flags ?? SHM_FLAG_READ_ONLY_SNAPSHOT, true)
  view.setBigUint64(0x30, 0x1122334455667788n, true)
  view.setBigUint64(0x38, opts.seqEnd, true)
  new Uint8Array(buffer, SHM_HEADER_BYTES, opts.payload.byteLength).set(opts.payload)
}

test('WebView2 SHM protocol validates header, zero-copy view, and seqlock tearing', async () => {
  const buf = new ArrayBuffer(1024)
  const textBytes = new TextEncoder().encode('{"ok":true,"count":42}')
  writeSlot(buf, {
    channelId: SHM_CHANNEL_CATALOG,
    slotIndex: 1,
    seqBegin: 4n,
    seqEnd: 4n,
    frameVersion: 2n,
    format: SHM_FORMAT_JSON_UTF8,
    payload: textBytes,
  })

  const header = decodeShmHeader(buf)
  assert.ok(header)
  assert.equal(header.channelId, SHM_CHANNEL_CATALOG)
  assert.equal(header.slotIndex, 1)
  assert.equal(header.payloadLength, textBytes.byteLength)

  const read = readShmPayloadZeroCopy(buf, SHM_CHANNEL_CATALOG, 1, 4, 2, textBytes.byteLength, (view) => {
    // Must be a zero-copy view directly over the backing ArrayBuffer at offset 64.
    assert.equal(view.buffer, buf)
    assert.equal(view.byteOffset, SHM_HEADER_BYTES)
    return new TextDecoder().decode(view)
  })
  assert.equal(read.ok, true)
  if (read.ok) assert.equal(read.value, '{"ok":true,"count":42}')

  // Odd seq (writer in progress) must be rejected.
  writeSlot(buf, {
    channelId: SHM_CHANNEL_CATALOG,
    slotIndex: 1,
    seqBegin: 5n,
    seqEnd: 4n,
    frameVersion: 3n,
    format: SHM_FORMAT_JSON_UTF8,
    payload: textBytes,
  })
  const inProgress = readShmPayloadZeroCopy(buf, SHM_CHANNEL_CATALOG, 1, 5, 3, textBytes.byteLength, () => true)
  assert.equal(inProgress.ok, false)

  // Mid-read writer overwrite (torn frame) must be detected on async preview read.
  const rgba = new Uint8Array(16).fill(200)
  writeSlot(buf, {
    channelId: SHM_CHANNEL_PREVIEW,
    slotIndex: 0,
    seqBegin: 6n,
    seqEnd: 6n,
    frameVersion: 3n,
    format: SHM_FORMAT_RGBA8,
    payload: rgba,
    width: 2,
    height: 2,
    stride: 8,
    flags: SHM_FLAG_READ_ONLY_SNAPSHOT | SHM_FLAG_HAS_TAG | SHM_FLAG_FINAL_FRAME,
  })
  const rgbaHeader = decodeShmHeader(buf)
  assert.ok(rgbaHeader)
  assert.equal(rgbaHeader.payloadFormat, SHM_FORMAT_RGBA8)
  assert.equal(rgbaHeader.width, 2)
  assert.equal(rgbaHeader.height, 2)
  assert.equal(rgbaHeader.stride, 8)
  assert.notEqual(rgbaHeader.flags & SHM_FLAG_FINAL_FRAME, 0)
  const torn = await readShmPayloadZeroCopyAsync(buf, SHM_CHANNEL_PREVIEW, 0, 6, 3, rgba.byteLength, async () => {
    new DataView(buf).setBigUint64(0x08, 7n, true)
    return 'decoded'
  })
  assert.deepEqual(torn, { ok: false, reason: 'torn-frame' })

  // Slot metadata parser validates bounds and channel identity.
  assert.ok(parseShmSlotMeta({
    kind: 'aics-shm-slot',
    channel: 'preview',
    channelId: 1,
    generation: 1,
    slotIndex: 0,
    capacity: 2 * 1024 * 1024,
    headerBytes: 64,
  }))
  assert.equal(parseShmSlotMeta({ kind: 'aics-shm-slot', channel: 'preview', channelId: 1, generation: 1, slotIndex: 2, capacity: 1024, headerBytes: 64 }), null)
})

test('apiClient catalog slice reader uses SHM when available and falls back to HTTP cleanly', async () => {
  let httpCalls = 0
  configureApiTransport(async () => {
    httpCalls += 1
    return new Response(JSON.stringify({ ok: true, source: 'http' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  try {
    configureCatalogSliceReader(async (url) => {
      if (url.startsWith('/data/curation.json')) {
        return { text: JSON.stringify({ ok: true, source: 'shm' }), status: 200 }
      }
      return null
    })

    const viaShm = await apiClient.request<{ ok: true; source: string }>('/data/curation.json?v=1', {
      cachePolicy: 'bypass',
      readOnly: true,
    })
    assert.equal(viaShm.source, 'shm')
    assert.equal(httpCalls, 0)

    const fallback = await apiClient.request<{ ok: true; source: string }>('/data/other.json', {
      cachePolicy: 'bypass',
    })
    assert.equal(fallback.source, 'http')
    assert.equal(httpCalls, 1)

    const optional = await readOptionalCatalogJson<{ ok: true; source: string }>('/data/curation.json?v=1')
    assert.equal(optional?.source, 'shm')
    assert.equal(await readOptionalCatalogJson('/data/other.json'), null)
  } finally {
    configureCatalogSliceReader(null)
    configureApiTransport()
  }
})
