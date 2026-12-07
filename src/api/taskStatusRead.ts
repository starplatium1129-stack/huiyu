import { ApiClientError } from './client.ts'

/** Retry a transient observation once. Submit and stop commands keep their own receipts. */
export async function readTaskStatus<T>(read: () => Promise<T>, signal?: AbortSignal, assertCurrent?: () => void): Promise<T> {
  signal?.throwIfAborted()
  try { return await read() }
  catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof ApiClientError) || !(error.kind === 'network' || error.kind === 'timeout'
      || error.kind === 'http' && [502, 503, 504].includes(error.status))) throw error
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, 350)
    function stop() { clearTimeout(timer); reject(signal?.reason) }
    signal?.addEventListener('abort', stop, { once: true })
  })
  signal?.throwIfAborted()
  assertCurrent?.()
  return read()
}
