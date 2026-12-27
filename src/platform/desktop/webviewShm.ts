/**
 * Desktop WebView2 SharedBuffer zero-copy channel client.
 *
 * Manages `window.chrome.webview` `sharedbufferreceived` / `releaseBuffer`
 * bindings, lazy double-buffer attachment for `preview` and `catalog` channels,
 * zero-copy `ArrayBuffer` reads with seqlock verification, seamless HTTP
 * fallback, and strict handle cleanup on route change or document unload.
 */

import { hostApi, invokeHost } from './hostApi.ts'
import {
  channelIdFor,
  formatShmPreviewToken,
  isShmPreviewToken,
  parseShmSlotMeta,
  readShmPayloadZeroCopy,
  readShmPayloadZeroCopyAsync,
  SHM_SLOT_COUNT,
  type ShmAttachReply,
  type ShmChannelName,
  type ShmDecodedHeader,
  type ShmFrameReceipt,
} from '../../utils/webviewShmProtocol.ts'

interface WebView2SharedBufferReceivedEvent extends Event {
  readonly additionalData: unknown
  getBuffer(): ArrayBuffer
}

interface WebView2Bridge {
  addEventListener(type: 'sharedbufferreceived', listener: (event: WebView2SharedBufferReceivedEvent) => void): void
  removeEventListener(type: 'sharedbufferreceived', listener: (event: WebView2SharedBufferReceivedEvent) => void): void
  releaseBuffer(buffer: ArrayBuffer): void
}

interface ChannelSlots {
  generation: number
  buffers: Array<ArrayBuffer | null>
  waiters: Array<() => void>
}

export interface ShmPreviewFrameDescriptor {
  token: string
  generation: number
  slotIndex: number
  seq: number
  frameVersion: number
  payloadFormat: number
  payloadLength: number
  width: number
  height: number
  stride: number
  version: string
}

const ATTACH_SLOT_TIMEOUT_MS = 1500
const CATALOG_IDLE_RELEASE_MS = 6000
const SHM_FORMAT_BATCH_JSON_UTF8 = 5
const MAX_CATALOG_BATCH_NAMES = 24

interface ShmBatchCatalogItem {
  name: string
  ok: boolean
  fallback: boolean
  offset: number
  length: number
  etag?: string | null
  version?: string | null
}

interface ShmBatchCatalogReceipt {
  ok: boolean
  fallback: boolean
  channel: ShmChannelName
  generation: number
  slotIndex: number
  frameVersion: number
  seq: number
  payloadFormat: number
  payloadLength: number
  items: ShmBatchCatalogItem[]
}

interface PendingCatalogRequest {
  name: string
  signal?: AbortSignal
  resolve: (value: { text: string; status: number } | null) => void
  settled: boolean
  cleanup?: () => void
}

const PROJECTED_CATALOG_FILES = new Set([
  'popular-directory.json',
  'character-archive.json',
  'character-chat.json',
  'character-chat-directory.json',
  'character-drawing.json',
  'scene-titles.json',
  'characters.json',
  'popular-characters.json',
  'scene-blueprints.json',
  'curation.json',
  'tags.json',
  'tags-dictionary.json',
  'loras.json',
  'scenes.json',
  'scenes-nene.json',
  'scenes-natsume.json',
  'scenes-shared.json',
  'scenes-core.json',
  'scenes-index.json',
])

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
const channelStates = new Map<ShmChannelName, ChannelSlots>()
const pendingAttaches = new Map<ShmChannelName, Promise<ChannelSlots | null>>()
const activePreviewFrames = new Map<string, ShmPreviewFrameDescriptor>()

let listenerInstalled = false
let runtimeUnsupported = false
let catalogInflight = 0
let catalogIdleTimer: ReturnType<typeof setTimeout> | undefined
let pendingCatalogRelease = false
let pendingCatalogBatch: PendingCatalogRequest[] = []
let catalogBatchScheduled = false

function webViewBridge(): WebView2Bridge | null {
  if (typeof window === 'undefined') return null
  const chrome = (window as Window & { chrome?: { webview?: WebView2Bridge } }).chrome
  const bridge = chrome?.webview
  if (!bridge || typeof bridge.addEventListener !== 'function' || typeof bridge.releaseBuffer !== 'function') {
    return null
  }
  return bridge
}

export function isWebViewShmSupported(): boolean {
  return !runtimeUnsupported && Boolean(hostApi()) && webViewBridge() !== null
}

function safeReleaseBuffer(bridge: WebView2Bridge | null, buffer: ArrayBuffer | null | undefined): void {
  if (!bridge || !buffer) return
  try {
    bridge.releaseBuffer(buffer)
  } catch {
    // Buffer may already be detached or released during document teardown.
  }
}

function releaseLocalChannel(channel: ShmChannelName): void {
  const bridge = webViewBridge()
  const existing = channelStates.get(channel)
  if (existing) {
    channelStates.delete(channel)
    for (let i = 0; i < existing.buffers.length; i++) {
      safeReleaseBuffer(bridge, existing.buffers[i])
      existing.buffers[i] = null
    }
    const waiters = existing.waiters.splice(0)
    for (const wake of waiters) wake()
  }
  if (channel === 'preview') {
    activePreviewFrames.clear()
  }
}

function onSharedBufferReceived(event: WebView2SharedBufferReceivedEvent): void {
  const meta = parseShmSlotMeta(event.additionalData)
  const bridge = webViewBridge()
  let buffer: ArrayBuffer
  try {
    buffer = event.getBuffer()
  } catch {
    return
  }
  if (!meta) {
    safeReleaseBuffer(bridge, buffer)
    return
  }
  let state = channelStates.get(meta.channel)
  if (state && state.generation > meta.generation) {
    // Discard late buffer from a superseded generation immediately.
    safeReleaseBuffer(bridge, buffer)
    return
  }
  if (!state || state.generation < meta.generation) {
    if (state) releaseLocalChannel(meta.channel)
    state = {
      generation: meta.generation,
      buffers: new Array<ArrayBuffer | null>(SHM_SLOT_COUNT).fill(null),
      waiters: [],
    }
    channelStates.set(meta.channel, state)
  }
  const previous = state.buffers[meta.slotIndex]
  if (previous && previous !== buffer) {
    safeReleaseBuffer(bridge, previous)
  }
  state.buffers[meta.slotIndex] = buffer
  if (state.buffers.every(Boolean)) {
    const waiters = state.waiters.splice(0)
    for (const wake of waiters) wake()
  }
}

function installWebViewShmListeners(): void {
  if (listenerInstalled) return
  const bridge = webViewBridge()
  if (!bridge) return
  listenerInstalled = true
  bridge.addEventListener('sharedbufferreceived', onSharedBufferReceived)
  const onUnload = () => {
    clearTimeout(catalogIdleTimer)
    catalogIdleTimer = undefined
    releaseLocalChannel('preview')
    releaseLocalChannel('catalog')
  }
  window.addEventListener('pagehide', onUnload)
  window.addEventListener('beforeunload', onUnload)
}

function waitForSlotsReady(channel: ShmChannelName, generation: number): Promise<ChannelSlots | null> {
  const current = channelStates.get(channel)
  if (current && current.generation === generation && current.buffers.every(Boolean)) {
    return Promise.resolve(current)
  }
  const state: ChannelSlots = current && current.generation === generation
    ? current
    : {
        generation,
        buffers: new Array<ArrayBuffer | null>(SHM_SLOT_COUNT).fill(null),
        waiters: [],
      }
  if (!current || current.generation < generation) {
    if (current) releaseLocalChannel(channel)
    channelStates.set(channel, state)
  }
  return new Promise<ChannelSlots | null>(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const latest = channelStates.get(channel)
      resolve(latest && latest.generation === generation && latest.buffers.every(Boolean) ? latest : null)
    }
    const timer = setTimeout(finish, ATTACH_SLOT_TIMEOUT_MS)
    state.waiters.push(finish)
  })
}

async function ensureChannel(channel: ShmChannelName): Promise<ChannelSlots | null> {
  if (!isWebViewShmSupported()) return null
  installWebViewShmListeners()
  const existing = channelStates.get(channel)
  if (existing && existing.buffers.every(Boolean)) return existing
  const pending = pendingAttaches.get(channel)
  if (pending) return pending

  let promise: Promise<ChannelSlots | null> | undefined
  promise = (async (): Promise<ChannelSlots | null> => {
    try {
      const reply = await invokeHost<ShmAttachReply>('webview_shm_attach', { channel })
      if (!reply || !reply.supported || reply.generation <= 0) {
        runtimeUnsupported = true
        releaseLocalChannel(channel)
        return null
      }
      const ready = await waitForSlotsReady(channel, reply.generation)
      if (!ready) {
        await releaseShmChannel(channel)
        return null
      }
      return ready
    } catch {
      return null
    } finally {
      if (pendingAttaches.get(channel) === promise) {
        pendingAttaches.delete(channel)
      }
    }
  })()
  pendingAttaches.set(channel, promise)
  return promise
}

export async function releaseShmChannel(channel?: ShmChannelName): Promise<void> {
  if (channel) {
    if (channel === 'catalog') {
      clearTimeout(catalogIdleTimer)
      catalogIdleTimer = undefined
      pendingCatalogRelease = false
    }
    releaseLocalChannel(channel)
  } else {
    clearTimeout(catalogIdleTimer)
    catalogIdleTimer = undefined
    pendingCatalogRelease = false
    releaseLocalChannel('preview')
    releaseLocalChannel('catalog')
  }
  if (!hostApi()) return
  try {
    await invokeHost<void>('webview_shm_release', channel ? { channel } : {})
  } catch {
    // Host window may already be closing; local buffers are already released.
  }
}

export function releaseShmOnRouteLeave(): void {
  if (!isWebViewShmSupported() && channelStates.size === 0) return
  if (channelStates.has('preview') || activePreviewFrames.size > 0) {
    void releaseShmChannel('preview')
  }
  if (channelStates.has('catalog')) {
    if (catalogInflight > 0) {
      pendingCatalogRelease = true
    } else {
      void releaseShmChannel('catalog')
    }
  }
}

function scheduleCatalogIdleRelease(): void {
  clearTimeout(catalogIdleTimer)
  catalogIdleTimer = setTimeout(() => {
    catalogIdleTimer = undefined
    if (catalogInflight === 0 && channelStates.has('catalog')) {
      void releaseShmChannel('catalog')
    }
  }, CATALOG_IDLE_RELEASE_MS)
}

function extractProjectedCatalogName(url: string): string | null {
  const path = url.split(/[?#]/, 1)[0] || ''
  if (!path.startsWith('/data/')) return null
  const name = path.slice('/data/'.length)
  return PROJECTED_CATALOG_FILES.has(name) ? name : null
}

function finishCatalogRequest(
  req: PendingCatalogRequest,
  value: { text: string; status: number } | null,
): void {
  if (req.settled) return
  req.settled = true
  req.cleanup?.()
  req.cleanup = undefined
  req.resolve(value)
  catalogInflight = Math.max(0, catalogInflight - 1)
  if (catalogInflight === 0) {
    if (pendingCatalogRelease) {
      pendingCatalogRelease = false
      void releaseShmChannel('catalog')
    } else if (channelStates.has('catalog')) {
      scheduleCatalogIdleRelease()
    }
  }
}

async function executeCatalogChunk(requests: PendingCatalogRequest[]): Promise<void> {
  const active = requests.filter(req => !req.settled && !req.signal?.aborted)
  for (const req of requests) {
    if (!req.settled && req.signal?.aborted) {
      finishCatalogRequest(req, null)
    }
  }
  if (active.length === 0) return

  const byName = new Map<string, PendingCatalogRequest[]>()
  for (const req of active) {
    const group = byName.get(req.name)
    if (group) {
      group.push(req)
    } else {
      byName.set(req.name, [req])
    }
  }
  const uniqueNames = Array.from(byName.keys())

  const failAll = () => {
    for (const req of active) finishCatalogRequest(req, null)
  }

  try {
    const channel = await ensureChannel('catalog')
    if (!channel) {
      failAll()
      return
    }

    if (uniqueNames.length === 1) {
      const name = uniqueNames[0]!
      const receipt = await invokeHost<ShmFrameReceipt>('webview_shm_read_catalog', { name })
      if (!receipt || !receipt.ok || receipt.fallback) {
        failAll()
        return
      }
      const current = channelStates.get('catalog')
      if (!current || current.generation !== receipt.generation) {
        failAll()
        return
      }
      const buffer = current.buffers[receipt.slotIndex]
      if (!buffer) {
        failAll()
        return
      }
      const decoded = readShmPayloadZeroCopy(
        buffer,
        channelIdFor('catalog'),
        receipt.slotIndex,
        receipt.seq,
        receipt.frameVersion,
        receipt.payloadLength,
        view => utf8Decoder.decode(view),
      )
      if (!decoded.ok) {
        failAll()
        return
      }
      for (const req of active) {
        finishCatalogRequest(req, req.signal?.aborted ? null : { text: decoded.value, status: 200 })
      }
      return
    }

    const receipt = await invokeHost<ShmBatchCatalogReceipt>('webview_shm_read_catalog_batch', {
      names: uniqueNames,
    })
    if (
      !receipt
      || !receipt.ok
      || receipt.fallback
      || receipt.payloadFormat !== SHM_FORMAT_BATCH_JSON_UTF8
      || !Array.isArray(receipt.items)
    ) {
      failAll()
      return
    }
    const current = channelStates.get('catalog')
    if (!current || current.generation !== receipt.generation) {
      failAll()
      return
    }
    const buffer = current.buffers[receipt.slotIndex]
    if (!buffer) {
      failAll()
      return
    }
    const decoded = readShmPayloadZeroCopy(
      buffer,
      channelIdFor('catalog'),
      receipt.slotIndex,
      receipt.seq,
      receipt.frameVersion,
      receipt.payloadLength,
      view => {
        const texts = new Map<string, string>()
        for (const item of receipt.items) {
          if (
            !item
            || !item.ok
            || item.fallback
            || item.length <= 0
            || item.offset < 0
            || item.offset + item.length > view.byteLength
          ) {
            continue
          }
          texts.set(item.name, utf8Decoder.decode(view.subarray(item.offset, item.offset + item.length)))
        }
        return texts
      },
    )
    if (!decoded.ok) {
      failAll()
      return
    }
    for (const req of active) {
      if (req.signal?.aborted) {
        finishCatalogRequest(req, null)
        continue
      }
      const text = decoded.value.get(req.name)
      finishCatalogRequest(req, text !== undefined ? { text, status: 200 } : null)
    }
  } catch {
    failAll()
  }
}

function flushCatalogBatch(): void {
  catalogBatchScheduled = false
  const drained = pendingCatalogBatch
  pendingCatalogBatch = []
  if (drained.length === 0) return

  // Partition into batches of at most MAX_CATALOG_BATCH_NAMES unique catalog files.
  const chunks: PendingCatalogRequest[][] = []
  let currentChunk: PendingCatalogRequest[] = []
  let currentUnique = new Set<string>()
  for (const req of drained) {
    if (!currentUnique.has(req.name) && currentUnique.size >= MAX_CATALOG_BATCH_NAMES) {
      chunks.push(currentChunk)
      currentChunk = []
      currentUnique = new Set<string>()
    }
    currentChunk.push(req)
    currentUnique.add(req.name)
  }
  if (currentChunk.length > 0) chunks.push(currentChunk)

  for (const chunk of chunks) {
    void executeCatalogChunk(chunk)
  }
}

/**
 * Attempts to read a projected read-only catalog JSON (`/data/<name>.json`) from
 * the WebView2 SharedBuffer channel populated directly from `catalog-derived-v1/*.rkyv`.
 * Coalesces concurrent requests arriving in the same microtask into a single
 * `webview_shm_read_catalog_batch` IPC call. Returns `null` on any fallback
 * condition so callers seamlessly use HTTP.
 */
export function readDesktopCatalogSlice(
  url: string,
  signal?: AbortSignal,
): Promise<{ text: string; status: number } | null> {
  if (signal?.aborted || !isWebViewShmSupported()) return Promise.resolve(null)
  const name = extractProjectedCatalogName(url)
  if (!name) return Promise.resolve(null)
  clearTimeout(catalogIdleTimer)
  catalogIdleTimer = undefined
  catalogInflight += 1

  return new Promise<{ text: string; status: number } | null>(resolve => {
    const req: PendingCatalogRequest = {
      name,
      signal,
      resolve,
      settled: false,
    }
    if (signal) {
      const onAbort = () => finishCatalogRequest(req, null)
      signal.addEventListener('abort', onAbort, { once: true })
      req.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    pendingCatalogBatch.push(req)
    if (!catalogBatchScheduled) {
      catalogBatchScheduled = true
      queueMicrotask(flushCatalogBatch)
    }
  })
}

/**
 * Fetches one versioned sampler preview frame into the double-buffered WebView2
 * SharedBuffer and returns a lightweight token (`shm-preview:...`) with zero
 * JS-side payload copy or Blob URL allocation.
 */
export async function readDesktopPreviewFrame(
  path: string,
  version: string,
  sessionToken?: string,
  signal?: AbortSignal,
): Promise<ShmPreviewFrameDescriptor | null> {
  if (signal?.aborted || !isWebViewShmSupported()) return null
  const channel = await ensureChannel('preview')
  if (!channel || signal?.aborted) return null
  try {
    const receipt = await invokeHost<ShmFrameReceipt>('webview_shm_read_preview', {
      path,
      version,
      sessionToken: sessionToken ?? null,
    })
    if (signal?.aborted || !receipt || !receipt.ok || receipt.fallback) return null
    const current = channelStates.get('preview')
    if (!current || current.generation !== receipt.generation || !current.buffers[receipt.slotIndex]) {
      return null
    }
    const token = formatShmPreviewToken(receipt.generation, receipt.slotIndex, receipt.seq, version)
    const descriptor: ShmPreviewFrameDescriptor = {
      token,
      generation: receipt.generation,
      slotIndex: receipt.slotIndex,
      seq: receipt.seq,
      frameVersion: receipt.frameVersion,
      payloadFormat: receipt.payloadFormat,
      payloadLength: receipt.payloadLength,
      width: receipt.width,
      height: receipt.height,
      stride: receipt.stride,
      version,
    }
    activePreviewFrames.set(token, descriptor)
    return descriptor
  } catch {
    return null
  }
}

export function isLiveShmPreviewToken(url: string): boolean {
  const frame = isShmPreviewToken(url) ? activePreviewFrames.get(url) : null
  if (!frame) return false
  const channel = channelStates.get('preview')
  const buffer = channel?.buffers[frame.slotIndex]
  // Another task may already own this double-buffer slot. Returning the same
  // token for an unchanged version would otherwise strand a resumed canvas.
  return Boolean(buffer && channel?.generation === frame.generation
    && readShmPayloadZeroCopy(buffer, channelIdFor('preview'), frame.slotIndex, frame.seq,
      frame.frameVersion, frame.payloadLength, () => true).ok)
}

export function dropShmPreviewToken(token: string): void {
  activePreviewFrames.delete(token)
}

/**
 * Zero-copy consumer for `<SamplerPreviewCanvas>`: passes a `Uint8Array` view
 * backed directly by the WebView2 `ArrayBuffer` and verifies seqlock stability.
 */
export async function consumeShmPreviewFrame<T>(
  token: string,
  consume: (payload: Uint8Array, header: ShmDecodedHeader, descriptor: ShmPreviewFrameDescriptor) => Promise<T> | T,
): Promise<{ ok: true; value: T; header: ShmDecodedHeader } | { ok: false }> {
  const descriptor = activePreviewFrames.get(token)
  if (!descriptor) return { ok: false }
  const current = channelStates.get('preview')
  if (!current || current.generation !== descriptor.generation) return { ok: false }
  const buffer = current.buffers[descriptor.slotIndex]
  if (!buffer) return { ok: false }
  const result = await readShmPayloadZeroCopyAsync(
    buffer,
    channelIdFor('preview'),
    descriptor.slotIndex,
    descriptor.seq,
    descriptor.frameVersion,
    descriptor.payloadLength,
    (view, header) => consume(view, header, descriptor),
  )
  return result.ok ? result : { ok: false }
}
