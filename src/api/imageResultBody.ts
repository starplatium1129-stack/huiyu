// The native PNG and Muse relay result limit. Only the memory-backed retry
// uses this budget; successful browser-managed downloads keep their old limits.
import { tApiRuntime } from '../i18n/apiRuntime'
export const IMAGE_RESULT_RETRY_BYTES = 32 * 1024 * 1024

async function readResultChunks(response: Response, signal: AbortSignal): Promise<Blob> {
  const encoded = response.headers.get('content-encoding')
  const declared = response.headers.get('content-length')
  const expected = (!encoded || encoded === 'identity') && declared !== null ? Number(declared) : null
  const tooLarge = () => new Error(tApiRuntime('resultOver32M'))
  if (expected !== null && expected > IMAGE_RESULT_RETRY_BYTES) throw tooLarge()
  const reader = response.body?.getReader()
  if (!reader) throw new Error(tApiRuntime('resultTempUnreadable'))
  const chunks: BlobPart[] = []
  let bytes = 0, complete = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) { complete = true; break }
      bytes += value.byteLength
      if (bytes > IMAGE_RESULT_RETRY_BYTES) throw tooLarge()
      chunks.push(value)
    }
    signal.throwIfAborted()
    if (expected !== null && expected !== bytes) throw new Error(tApiRuntime('resultIncomplete'))
    return new Blob(chunks, { type: response.headers.get('content-type') ?? '' })
  } finally {
    if (!complete) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Retry only a failed browser Blob read, once and through the caller's receipt gate. */
export async function readImageResultBody(
  response: Response,
  signal: AbortSignal,
  retry: (previous: Headers) => Promise<Response>,
): Promise<Blob> {
  try {
    return await response.blob()
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
    signal.throwIfAborted()
    // Some browser environments reject large Response.blob() reads even
    // though the same response is readable as bytes.
    return readResultChunks(await retry(response.headers), signal)
  }
}
