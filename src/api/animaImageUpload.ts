import { isImageUploadReply, type ImageUploadReply } from '../../types/runtime-http.generated'
import { apiClient } from './client'

export async function uploadAnimaImage(blob: Blob, signal: AbortSignal, failure: string, _rawMask = false): Promise<string> {
  signal.throwIfAborted()
  const result = await apiClient.request<ImageUploadReply & { error?: string }>('/api/anima/images/raw', {
    method: 'POST', signal, timeoutMs: 30_000,
    headers: { 'Content-Type': 'application/octet-stream' }, body: blob,
  })
  signal.throwIfAborted()
  if (!isImageUploadReply(result) || !result.name) throw new Error(result.error || failure)
  return result.name
}
