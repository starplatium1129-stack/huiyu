import { apiClient } from './client'
import { assertWorkspaceMediaAuthority, workspaceMediaSource } from '@/platform/desktop/workspaceMediaSource'

export async function uploadAnimaImage(blob: Blob, signal: AbortSignal, failure: string, rawMask = false): Promise<string> {
  signal.throwIfAborted()
  const source = rawMask ? undefined : workspaceMediaSource(blob)
  const result = await apiClient.request<{ ok: boolean; name: string; error?: string }>(
    source ? '/api/workspace/anima-images' : '/api/anima/images/raw', {
      method: 'POST', signal, timeoutMs: 30_000,
      ...(source
        ? { body: { source: 'workspace', alias: source.alias, sha256: source.sha256, bytes: source.bytes } }
        : { headers: { 'Content-Type': 'application/octet-stream' }, body: blob }),
    })
  signal.throwIfAborted()
  if (source) assertWorkspaceMediaAuthority(source.authority)
  if (!result.ok || typeof result.name !== 'string' || !result.name) throw new Error(result.error || failure)
  return result.name
}
