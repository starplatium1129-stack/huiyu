import type { MigrationCandidateSelection } from '../../../types/migration'
import type { DesktopBootstrap, DesktopWorkspaceSession } from '../../../types/desktop-bootstrap.ts'
import { invokeHost as invoke, isNativeDesktopOrigin } from './hostApi.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'

function decodeDesktopBootstrap(value: unknown): DesktopBootstrap {
  if (!value || typeof value !== 'object') throw new Error(tPlatformCore('bootRespInvalid'))
  const dto = value as Record<string, unknown>
  if (dto.protocolVersion !== 1) throw new Error(tPlatformCore('bootProtoIncompatible'))
  if (dto.windowRole !== 'atelier' && dto.windowRole !== 'companion' && dto.windowRole !== 'companion-chat') {
    throw new Error(tPlatformCore('bootWindowUnauth'))
  }
  if (dto.windowId !== dto.windowRole || typeof dto.sourceProfileId !== 'string' || !/^profile-[a-f0-9]{64}$/.test(dto.sourceProfileId)
    || typeof dto.sourceOrigin !== 'string' || dto.sourceOrigin !== window.location.origin) throw new Error(tPlatformCore('bootOriginInvalid'))
  if (typeof dto.bundledUiAvailable !== 'boolean') throw new Error(tPlatformCore('bootPublishInvalid'))
  const identity = { windowId: dto.windowId as string, sourceProfileId: dto.sourceProfileId, sourceOrigin: dto.sourceOrigin, bundledUiAvailable: dto.bundledUiAvailable }
  if (dto.connection === 'unavailable' && dto.runtime === null) {
    return { protocolVersion: 1, ...identity, windowRole: dto.windowRole, connection: 'unavailable', runtime: null }
  }
  if (dto.connection !== 'ready' || !dto.runtime || typeof dto.runtime !== 'object') {
    throw new Error(tPlatformCore('bootConnInvalid'))
  }
  const runtime = dto.runtime as Record<string, unknown>
  if (runtime.protocolVersion !== 1 || (runtime.ownership !== 'managed' && runtime.ownership !== 'attached')) {
    throw new Error(tPlatformCore('bootRuntimeProto'))
  }
  const nativeOrigin = isNativeDesktopOrigin(window.location.origin)
  if (typeof runtime.origin !== 'string' || (!nativeOrigin && runtime.origin !== window.location.origin)) {
    throw new Error(tPlatformCore('bootRuntimeOriginMismatch'))
  }
  const origin = new URL(runtime.origin)
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.origin !== runtime.origin) {
    throw new Error(tPlatformCore('bootRuntimeOriginInvalid'))
  }
  if (typeof runtime.runtimeEpoch !== 'string' || !runtime.runtimeEpoch) throw new Error(tPlatformCore('bootRuntimeEpochInvalid'))
  let workspace: DesktopWorkspaceSession | null = null
  if (runtime.workspace !== null) {
    if (!runtime.workspace || typeof runtime.workspace !== 'object') throw new Error(tPlatformCore('bootSessionInvalid'))
    const session = runtime.workspace as Record<string, unknown>
    if (typeof session.workspaceId !== 'string' || typeof session.runtimeEpoch !== 'string'
      || typeof session.principalId !== 'string' || typeof session.token !== 'string' || !/^[\w-]{43}$/.test(session.token)
      || typeof session.expiresAt !== 'number' || session.expiresAt <= Date.now() || !Array.isArray(session.domains)
      || session.domains.some(domain => !['artwork', 'settings', 'chat', 'draft'].includes(String(domain)))
      || !Number.isSafeInteger(session.generation) || typeof session.bundledUi !== 'boolean') throw new Error(tPlatformCore('bootSessionInvalid'))
    if (session.activeMigrationId !== undefined && session.activeMigrationId !== null
      && (typeof session.activeMigrationId !== 'string' || !/^[a-f0-9-]{36}$/.test(session.activeMigrationId))) throw new Error(tPlatformCore('bootActivationInvalid'))
    workspace = session as unknown as NonNullable<typeof workspace>
  }
  return {
    protocolVersion: 1, ...identity, windowRole: dto.windowRole, connection: 'ready',
    runtime: { origin: runtime.origin, protocolVersion: 1, ownership: runtime.ownership, runtimeEpoch: runtime.runtimeEpoch, workspace },
  }
}

export async function prepareDesktopWorkspace(candidate: MigrationCandidateSelection): Promise<DesktopBootstrap> {
  try { return decodeDesktopBootstrap(await invoke('desktop_workspace_prepare', { candidate })) }
  catch (error) { throw error instanceof Error ? error : new Error(typeof error === 'string' ? error : tPlatformCore('bootCandidateFailed')) }
}
export async function activateDesktopWorkspace(migrationId: string, bundledUi = false): Promise<DesktopBootstrap> {
  return decodeDesktopBootstrap(await invoke('desktop_workspace_activate', { migrationId, bundledUi }))
}
export async function enableDesktopBundledUi(): Promise<DesktopBootstrap> {
  return decodeDesktopBootstrap(await invoke('desktop_workspace_enable_bundled'))
}

export async function readDesktopBootstrap(): Promise<DesktopBootstrap> {
  return decodeDesktopBootstrap(await invoke('desktop_bootstrap'))
}

function decodeZoom(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < .75 || value > 2) {
    throw new Error(tPlatformCore('bootZoomInvalid'))
  }
  return value
}

export const desktopWindowZoom = {
  async getWindowZoom() { return decodeZoom(await invoke('window_zoom_get')) },
  async setWindowZoom(value: number) { return decodeZoom(await invoke('window_zoom_set', { value })) },
}
