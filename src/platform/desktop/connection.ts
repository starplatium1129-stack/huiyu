import type { DesktopBootstrap } from '../../../types/desktop-bootstrap.ts'

export type DesktopConnectionState = { connection: 'starting' | 'ready' | 'unavailable'; bootstrap: DesktopBootstrap | null }
export let state: DesktopConnectionState = { connection: 'starting', bootstrap: null }
const listeners = new Set<(state: DesktopConnectionState) => void>()
export function getDesktopRuntime(): DesktopConnectionState { return state }
export function desktopRuntimeIdentity(bootstrap = state.bootstrap): string {
  const runtime = bootstrap?.runtime, workspace = runtime?.workspace
  return JSON.stringify([bootstrap?.sourceProfileId, runtime?.origin, runtime?.runtimeEpoch,
    workspace?.workspaceId, workspace?.principalId, workspace?.runtimeEpoch, workspace?.generation])
}
export function onDesktopRuntime(listener: (value: DesktopConnectionState) => void): () => void {
  listeners.add(listener); listener(state)
  return () => listeners.delete(listener)
}
export function publish(next: DesktopConnectionState) { state = next; for (const listener of listeners) listener(state) }

export function clearRuntimeListeners() { listeners.clear() }

/** Includes the current session immediately, then every connection transition. */
export type SubscribeRuntimeChange = (listener: () => void) => () => void
export const onRuntimeChange: SubscribeRuntimeChange = onDesktopRuntime
