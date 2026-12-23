import { isSamplerPreview } from './samplerPreview.ts'
import { tDrawingFeedback, type DrawingFeedbackMessageKey } from '../i18n/drawingFeedback.ts'
export const DRAWING_HOVER_GRACE_MS = 200
export const DRAWING_PREVIEW_DECODE_TIMEOUT_MS = 1200
export const DRAWING_RESULT_WAIT_DELAY_MS = 120

const STAGE_RANK: Record<string, number> = {
  queued: 1,
  preparing: 1,
  loading: 2,
  encoding: 3,
  sampling: 4,
  decoding: 5,
  saving: 6,
  presenting: 7,
}

const STATUS_RANK: Record<string, number> = {
  queued: 1,
  running: 2,
  cancelling: 3,
  cancelled: 4,
  succeeded: 4,
  failed: 4,
}

const STAGE_LABEL_KEY: Record<string, DrawingFeedbackMessageKey> = {
  queued: 'stageQueued',
  preparing: 'stagePreparing',
  loading: 'stageLoading',
  encoding: 'stageEncoding',
  sampling: 'stageSampling',
  decoding: 'stageDecoding',
  saving: 'stageSaving',
  presenting: 'stagePresenting',
}

export function drawingStageRank(node: string | null | undefined): number {
  return typeof node === 'string' ? (STAGE_RANK[node] ?? 0) : 0
}

export function drawingStatusRank(status: string | null | undefined): number {
  return typeof status === 'string' ? (STATUS_RANK[status] ?? 0) : 0
}

/** Monotonic stage progression (linearizability); unknown or empty stages vacuously preserve valid state. */
export function nextDrawingStage(previous: string | null, reported: unknown): string | null {
  if (typeof reported !== 'string' || !reported.trim()) return previous
  const prevRank = drawingStageRank(previous)
  const nextRank = drawingStageRank(reported)
  if (prevRank > 0 && nextRank > 0 && nextRank < prevRank) return previous
  return reported
}

/**
 * Returns true if an incoming snapshot regresses behind already-observed status,
 * pipeline stage, or same-stage progress (out-of-order SSE/poll linearizability guard).
 * When no prior state exists, any valid update is vacuously non-stale (false).
 */
export function isStaleDrawingUpdate(
  previous: { status?: string | null; currentNode?: string | null; progress?: number | null },
  reported: { status?: string | null; currentNode?: string | null; progress?: unknown },
): boolean {
  const prevStatusRank = drawingStatusRank(previous.status)
  const nextStatusRank = drawingStatusRank(reported.status)
  if (prevStatusRank > 0 && nextStatusRank > 0 && nextStatusRank < prevStatusRank) return true

  const prevStageRank = drawingStageRank(previous.currentNode)
  const nextStageRank = drawingStageRank(reported.currentNode)
  if (prevStageRank > 0 && nextStageRank > 0 && nextStageRank < prevStageRank) return true

  const sameStage = !reported.currentNode || reported.currentNode === previous.currentNode
    || (prevStageRank > 0 && nextStageRank === prevStageRank)
  if (sameStage && typeof reported.progress === 'number' && Number.isFinite(reported.progress)
    && previous.progress !== null && previous.progress !== undefined && reported.progress < previous.progress) {
    return true
  }
  return false
}

/** Crisp stage-specific information scent when backend progressText is omitted. */
export function drawingStageLabel(currentNode: string | null | undefined, status?: string | null): string {
  if (status === 'cancelling') return tDrawingFeedback('stageCancelling')
  if (typeof currentNode === 'string' && STAGE_LABEL_KEY[currentNode]) return tDrawingFeedback(STAGE_LABEL_KEY[currentNode])
  return status === 'queued' ? tDrawingFeedback('stageQueued') : tDrawingFeedback('stageSampling')
}

export function nextDrawingProgress(previous: number | null, reported: unknown): number | null {
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return previous
  const value = Math.max(0, Math.min(0.99, reported))
  // A zero before the first confirmed step has the same meaning as indeterminate.
  return value > 0 ? Math.max(previous ?? 0, value) : previous
}

export function drawingPreviewUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 128 * 1024 + 23) return null
  if (isSamplerPreview(value)) return value
  return /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null
}

function withBoundedTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return promise
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('preview decode timeout'))
    }, timeoutMs)
    promise.then(
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve() } },
      err => { if (!settled) { settled = true; clearTimeout(timer); reject(err) } },
    )
  })
}

// Keep one awaited decode and one latest waiting frame. Show completed frames
// even if the next is already waiting; otherwise a preview burst can stay blank
// until the producer stops. A reset still invalidates old and timed-out decodes.
export function createDrawingPreviewQueue(
  decode: (url: string) => Promise<void>,
  publish: (url: string) => void,
  options: { timeoutMs?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? DRAWING_PREVIEW_DECODE_TIMEOUT_MS
  let epoch = 0, decoding = false
  let requested: { url: string; epoch: number } | undefined
  let last = ''
  async function drain() {
    decoding = true
    try {
      while (requested) {
        const frame = requested
        requested = undefined
        try { await withBoundedTimeout(decode(frame.url), timeoutMs) } catch { continue }
        if (frame.epoch === epoch) publish(frame.url)
      }
    } finally { decoding = false }
  }
  return {
    update(url: string) {
      if (!url || !url.trim() || url === last) return
      last = url
      requested = { url, epoch }
      if (!decoding) void drain()
    },
    reset() { epoch++; requested = undefined; last = '' },
  }
}

export function suppressAccidentalStop(clickCount: number, elapsedMs: number): boolean {
  return clickCount > 1 && elapsedMs >= 0 && elapsedMs < DRAWING_HOVER_GRACE_MS
}
