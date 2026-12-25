import { getDesktopRuntime } from './runtime.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'

interface MediaIdentity { alias: string; sha256: string; bytes: number; mime: string }
export interface MediaSource extends MediaIdentity { authority: string }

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
