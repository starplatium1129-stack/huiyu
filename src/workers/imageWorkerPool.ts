import type { CardPreviewImage, ImageJob, ImageOperation, ImageReply } from './imageWorkerProtocol.ts'

export interface ImageWorker {
  onmessage: ((event: MessageEvent<ImageReply>) => void) | null
  onmessageerror: ((event: MessageEvent) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(job: ImageJob): void
  terminate(): void
}
interface Request {
  job: ImageJob
  resolve(value: CardPreviewImage | null): void
  reject(reason: unknown): void
  signal?: AbortSignal
  cancel(): void
}
interface Slot {
  worker: ImageWorker
  request?: Request
  timer?: ReturnType<typeof setTimeout>
}

/** Two reusable codecs at most; a canceled owner never publishes a ready frame. */
export function createImageWorkerPool(createWorker: () => ImageWorker, limit = 2, idleMs = 1200, timeoutMs = 30_000) {
  const slots = new Set<Slot>()
  const queued: Request[] = []
  let sequence = 0, paused = false, unavailable = false

  function retire(slot: Slot) {
    clearTimeout(slot.timer)
    slots.delete(slot)
    slot.worker.onmessage = slot.worker.onerror = slot.worker.onmessageerror = null
    slot.worker.terminate()
  }
  function settle(request: Request, result: CardPreviewImage | null) {
    request.signal?.removeEventListener('abort', request.cancel)
    request.resolve(result)
  }
  function failSlot(slot: Slot) {
    if (!slots.has(slot)) return
    const request = slot.request
    retire(slot)
    if (request) settle(request, null)
    pump()
  }
  function openSlot(): Slot | undefined {
    try {
      const worker = createWorker()
      const slot: Slot = { worker }
      slots.add(slot)
      worker.onmessage = ({ data }) => {
        const request = slot.request
        if (!slots.has(slot) || !request || data.id !== request.job.id) return
        slot.request = undefined
        clearTimeout(slot.timer)
        slot.timer = setTimeout(() => retire(slot), idleMs)
        settle(request, data.result)
        pump()
      }
      worker.onerror = () => failSlot(slot)
      worker.onmessageerror = () => failSlot(slot)
      return slot
    } catch {
      unavailable = true
      return undefined
    }
  }
  function pump() {
    if (paused) return
    while (queued.length) {
      if (unavailable) {
        for (const request of queued.splice(0)) settle(request, null)
        return
      }
      const slot = [...slots].find(entry => !entry.request) ?? (slots.size < limit ? openSlot() : undefined)
      if (!slot) {
        if (unavailable) continue
        return
      }
      const request = queued.shift()!
      slot.request = request
      clearTimeout(slot.timer)
      slot.timer = setTimeout(() => failSlot(slot), timeoutMs)
      try { slot.worker.postMessage(request.job) }
      catch { failSlot(slot) }
    }
  }
  return {
    run(operation: ImageOperation, signal?: AbortSignal): Promise<CardPreviewImage | null> {
      if (signal?.aborted) return Promise.reject(signal.reason)
      if (unavailable) return Promise.resolve(null)
      return new Promise((resolve, reject) => {
        const request: Request = { job: { id: ++sequence, operation }, resolve, reject, signal, cancel() {
          const index = queued.indexOf(request)
          if (index >= 0) queued.splice(index, 1)
          for (const slot of slots) if (slot.request === request) { retire(slot); break }
          signal?.removeEventListener('abort', request.cancel)
          reject(signal?.reason)
          pump()
        } }
        queued.push(request)
        signal?.addEventListener('abort', request.cancel, { once: true })
        pump()
      })
    },
    setPaused(value: boolean) {
      if (paused === value) return
      paused = value
      if (value) for (const slot of slots) {
        if (slot.request) queued.unshift(slot.request)
        retire(slot)
      }
      else pump()
    },
    stop() {
      for (const slot of slots) {
        if (slot.request) settle(slot.request, null)
        retire(slot)
      }
      for (const request of queued.splice(0)) settle(request, null)
    },
  }
}
