import { getDesktopRuntime } from './runtime.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'

interface MediaIdentity { alias: string; sha256: string; bytes: number; mime: string }
export interface MediaSource extends MediaIdentity { authority: string }
const sources = new WeakMap<Blob, Readonly<MediaSource>>()

export function workspaceMediaAuthority(): string {
  const state = getDesktopRuntime(), runtime = state.bootstrap?.runtime, workspace = runtime?.workspace
  if (state.connection !== 'ready' || !runtime?.origin || !workspace?.workspaceId || !workspace.principalId) {
    throw new Error(tPlatformCore('mediaWorkspaceDisconnected'))
  }
  return JSON.stringify([runtime.origin, runtime.runtimeEpoch, workspace.workspaceId,
    workspace.principalId, workspace.runtimeEpoch, workspace.generation])
}

export function assertWorkspaceMediaAuthority(authority: string): void {
  if (workspaceMediaAuthority() !== authority) throw new Error(tPlatformCore('mediaWorkspaceChanged'))
}

/** Register only a completed read or committed upload whose bytes are proven.
 * Blob identity is immutable; a history id, URL or matching size is not proof. */
export function rememberWorkspaceMedia(blob: Blob, media: MediaIdentity, authority: string): void {
  assertWorkspaceMediaAuthority(authority)
  if (!media.alias || !/^[a-f0-9]{64}$/.test(media.sha256) || !Number.isSafeInteger(media.bytes)
    || media.bytes <= 0 || blob.size !== media.bytes || blob.type !== media.mime) {
    throw new Error(tPlatformCore('mediaSourceIncomplete'))
  }
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(media.mime)) return
  sources.set(blob, { ...media, authority })
}

export function workspaceMediaSource(blob: Blob): Readonly<MediaSource> | undefined {
  const source = sources.get(blob)
  if (!source) return undefined
  assertWorkspaceMediaAuthority(source.authority)
  return { ...source }
}
