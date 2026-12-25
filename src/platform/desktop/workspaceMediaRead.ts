import { desktopRuntimeFetch } from './runtime'
import { tPlatformRuntime } from '../../i18n/platformRuntime'
import type { MediaSource } from './workspaceMediaSource'

/** Resolve an explicit repository alias without downloading its original bytes. */
export async function readWorkspaceMediaSource(alias: string, authority: string, signal: AbortSignal): Promise<Readonly<MediaSource>> {
  const response = await desktopRuntimeFetch(`/api/workspace/media/${encodeURIComponent(alias)}/content`, {
    method: 'HEAD', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
  })
  signal.throwIfAborted()
  if (!response.ok) throw new Error(tPlatformRuntime('mrReadFailed'))
  const sha256 = response.headers.get('X-Workspace-Media-Sha256') || ''
  const bytes = Number(response.headers.get('X-Workspace-Media-Total-Bytes'))
  const mime = response.headers.get('X-Workspace-Media-Mime') || ''
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(tPlatformRuntime('mrSourceIncomplete'))
  if (bytes > 20 * 1024 * 1024) throw new Error(tPlatformRuntime('mrTooLarge'))
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error(tPlatformRuntime('mrUnsupportedFormat'))
  return Object.freeze({ alias, sha256, bytes, mime, authority })
}
