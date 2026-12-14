import { ApiClientError } from './client.ts'
import type { VideoBatch } from './videoApi'

export const CONCAT_READ_TIMEOUT_MS = 12 * 60_000
export const CONCAT_READ_INTERVAL_MS = 5_000

export function concatNeedsReadback(error: unknown): boolean {
  return error instanceof ApiClientError
    && (error.kind === 'timeout' || error.kind === 'network'
      || error.code === 'TASK_ACTION_UNKNOWN' || error.code === 'TASK_ACTION_BUSY')
}

export async function readPendingConcat(
  read: (signal: AbortSignal) => Promise<VideoBatch>,
  signal: AbortSignal,
  // Bound observation, not the encoder: the runtime can queue behind other work.
  timeoutMs = CONCAT_READ_TIMEOUT_MS,
  intervalMs = CONCAT_READ_INTERVAL_MS,
): Promise<VideoBatch | null> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const observation = AbortSignal.any([signal, deadline])
  try {
    for (;;) {
      observation.throwIfAborted()
      let batch: VideoBatch | undefined
      try { batch = await read(observation) }
      catch (error) { if (!concatNeedsReadback(error)) throw error }
      observation.throwIfAborted()
      if (batch?.concatAvailable || batch?.resultDiscarded) return batch
      // A durable idle checkpoint with no result is not a successful export.
      if (batch?.concatStage === 'none' || batch?.status === 'cancelled') return null
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(observation.reason) }
        const timer = setTimeout(() => { observation.removeEventListener('abort', stop); resolve() }, intervalMs)
        observation.addEventListener('abort', stop, { once: true })
      })
    }
  } catch (error) {
    signal.throwIfAborted()
    if (deadline.aborted) return null
    throw error
  }
}
