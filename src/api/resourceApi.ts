import { isRecord as object } from '../utils/dataRecords.ts'
import { apiClient, type ApiResponseObject } from './client'
import type { ResourceAction, ResourceStatus, ResourceTaskResult } from '../../types/resources'

interface ResourceApi {
  status(fresh?: boolean, signal?: AbortSignal): Promise<ResourceStatus>
  start(action: ResourceAction, releaseId?: string, signal?: AbortSignal): Promise<ResourceTaskResult>
  cancel(taskId: string, signal?: AbortSignal): Promise<ResourceTaskResult>
}
const actions = ['import', 'download', 'recover', 'rollback']
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const issue = (value: unknown) => value === null || (object(value) && typeof value.code === 'string' && typeof value.message === 'string')
function result(value: unknown): boolean {
  return value === undefined || value === null || (object(value)
    && ['installed', 'already-installed', 'recovered', 'rolled-back', 'nothing-to-recover', 'downloaded', 'already-downloaded'].includes(String(value.action))
    && issue(value.warning))
}
function task(value: unknown): boolean {
  return object(value) && typeof value.id === 'string' && /^[a-f\d-]{36}$/.test(value.id)
    && actions.includes(String(value.action)) && (value.releaseId === null || typeof value.releaseId === 'string')
    && [null, 'download', 'import'].includes(value.resumeAction as null | string)
    && ['running', 'cancelling', 'completed', 'failed', 'cancelled', 'interrupted'].includes(String(value.state))
    && typeof value.phase === 'string' && count(value.bytes) && count(value.total)
    && count(value.startedAt) && count(value.finishedAt) && issue(value.error) && result(value.result)
}
function status(value: ApiResponseObject): boolean {
  return value.ok === true && ['configured', 'managementEnabled', 'busy', 'mounted', 'canRollback', 'recoveryRequired']
    .every(key => typeof value[key] === 'boolean')
    && (value.directoryRoot === undefined || typeof value.directoryRoot === 'string')
    && (value.current === null || (object(value.current) && /^[a-f\d]{64}$/.test(String(value.current.identity))
      && typeof value.current.releaseId === 'string' && count(value.current.files)))
    && issue(value.issue) && (value.task === null || task(value.task))
    && Array.isArray(value.releases) && value.releases.every(item => object(item)
      && typeof item.id === 'string' && /^[\w-]{1,64}$/.test(item.id) && typeof item.label === 'string'
      && ['full', 'delta'].includes(String(item.kind)) && ['offline', 'http'].includes(String(item.source))
      && /^[a-f\d]{64}$/.test(String(item.identity)) && typeof item.downloaded === 'boolean')
}
const resourceOptions = { cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 30_000 } as const
export const resourceApi: ResourceApi = {
  status(fresh = false, signal) {
    return apiClient.request<ResourceStatus>('/api/resources/status' + (fresh ? '?refresh=1' : ''), { ...resourceOptions, signal, validate: status })
  },
  start(action, releaseId, signal) {
    return apiClient.request<ResourceTaskResult>('/api/resources/tasks', { ...resourceOptions, method: 'POST', signal,
      body: { action, ...(['import', 'download'].includes(action) ? { releaseId } : {}) },
      validate: value => value.ok === true && task(value.task) })
  },
  cancel(taskId, signal) {
    return apiClient.request<ResourceTaskResult>(`/api/resources/tasks/${encodeURIComponent(taskId)}/cancel`, {
      ...resourceOptions, method: 'POST', body: {}, signal, validate: value => value.ok === true && task(value.task),
    })
  },
}

export type MediaPackId = 'portraits' | 'showcase'

interface MediaPackRemote {
  available: boolean
  version: string | null
  label: string
  description: string
  bytes: number
  downloadBytes?: number
  isDeltaUpdate?: boolean
  deltaPatchCount?: number
  fileCount: number
  updateAvailable: boolean
}

export interface MediaPackItem {
  id: MediaPackId
  label: string
  description: string
  installed: boolean
  source: 'bundled' | 'downloaded' | 'offline' | 'local' | 'none'
  canUninstall: boolean
  installedVersion: string | null
  installedFiles: number
  installedBytes: number
  partialBytes: number
  remote: MediaPackRemote
}

export interface MediaPacksTask {
  id: string
  state: 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled'
  packId: MediaPackId | null
  queue: MediaPackId[]
  completedPacks: MediaPackId[]
  phase: 'fetching-index' | 'downloading' | 'verifying' | 'extracting' | 'switching' | string
  bytes: number
  total: number
  filesDone: number
  filesTotal: number
  speedBps: number
  mirrorLabel: string
  message: string
  error: string | null
  startedAt: number
  finishedAt: number
}

interface MediaPacksSettings {
  mirrorOrigin: string
  manifestUrl: string
  defaultManifestUrl: string
  onboardingDismissed: boolean
  autoUpdate?: boolean
}

export interface MediaPacksStatus {
  ok: true
  busy: boolean
  storageRoot: string
  remoteReady: boolean
  remoteUpdatedAt: string | null
  remoteError: string | null
  settings: MediaPacksSettings
  onboarding: {
    shouldPrompt: boolean
    dismissed: boolean
    missingPortraits: boolean
    missingShowcase: boolean
  }
  packs: MediaPackItem[]
  task: MediaPacksTask | null
}

const common = { cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 25_000 } as const

function mediaPackAction<T extends object>(action: string, body: object, signal?: AbortSignal): Promise<T> {
  return apiClient.request<T>('/api/media-packs/' + action, { ...common, method: 'POST', body, signal })
}

export const mediaPacksApi = {
  status(refresh = false, signal?: AbortSignal) {
    return apiClient.request<MediaPacksStatus>('/api/media-packs/status' + (refresh ? '?refresh=1' : ''), { ...common, signal })
  },
  install(packs: MediaPackId[], signal?: AbortSignal) {
    return mediaPackAction<{ ok: true; task: MediaPacksTask }>('install', { packs }, signal)
  },
  cancel(signal?: AbortSignal) {
    return mediaPackAction<{ ok: true; task: MediaPacksTask | null }>('cancel', {}, signal)
  },
  uninstall(packId: MediaPackId, signal?: AbortSignal) {
    return mediaPackAction<{ ok: true }>('uninstall', { packId }, signal)
  },
  updateSettings(patch: { mirrorOrigin?: string; manifestUrl?: string; onboardingDismissed?: boolean; autoUpdate?: boolean }, signal?: AbortSignal) {
    return mediaPackAction<{ ok: true; settings: MediaPacksSettings }>('settings', patch, signal)
  },
}
