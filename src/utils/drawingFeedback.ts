export const DRAWING_HOVER_GRACE_MS = 200
export const DRAWING_IMPACT_MS = 32

export function nextDrawingProgress(previous: number | null, reported: unknown): number | null {
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return previous
  const value = Math.max(0, Math.min(0.99, reported))
  // A zero before the first confirmed step has the same meaning as indeterminate.
  return value > 0 ? Math.max(previous ?? 0, value) : previous
}

export function drawingPreviewUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 128 * 1024 + 23) return null
  return /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null
}

// Keep one decode in flight. Later polls replace the waiting frame, and a new
// task or a terminal frame invalidates any decode started by the old task.
export function createDrawingPreviewQueue(decode: (url: string) => Promise<void>, publish: (url: string) => void) {
  let epoch = 0, decoding = false
  let requested: { url: string; epoch: number } | undefined
  let last = ''
  async function drain() {
    decoding = true
    try {
      while (requested) {
        const frame = requested
        requested = undefined
        try { await decode(frame.url) } catch { continue }
        if (frame.epoch === epoch && !requested) publish(frame.url)
      }
    } finally { decoding = false }
  }
  return {
    update(url: string) {
      if (url === last) return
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
