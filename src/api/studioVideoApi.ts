import { gpuQueue, type GpuQueue } from './gpuQueue'
import { isRecord as object } from '../utils/dataRecords.ts'
import { apiClient } from './client'
import { tApiVideo } from '../i18n/apiVideo'
import {
  hasRuntimeTasks, desktopRuntimeFetch, getDesktopRuntime,
} from '../platform/desktop/runtime'
import { trackMaintenanceWrite } from '@/platform/maintenanceParticipants'

export const videoModes = {
  get 'first-last'() { return tApiVideo('modeFirstLast') },
  get first() { return tApiVideo('modeFirst') },
  get dialogue() { return tApiVideo('modeDialogue') },
} as const
export const videoCameras = {
  get fixed() { return tApiVideo('camFixed') },
  get push() { return tApiVideo('camPush') },
  get pull() { return tApiVideo('camPull') },
  get pan() { return tApiVideo('camPan') },
  get track() { return tApiVideo('camTrack') },
} as const
export const videoMotions = {
  get low() { return tApiVideo('motionLow') },
  get medium() { return tApiVideo('motionMedium') },
  get high() { return tApiVideo('motionHigh') },
} as const
export const videoQualities = {
  get fast() { return tApiVideo('qualityFast') },
  get standard() { return tApiVideo('qualityStandard') },
  get quality() { return tApiVideo('qualityHigh') },
} as const
export const runStatuses = {
  get queued() { return tApiVideo('runQueued') },
  get running() { return tApiVideo('runRunning') },
  get succeeded() { return tApiVideo('runSucceeded') },
  get failed() { return tApiVideo('runFailed') },
  get cancelled() { return tApiVideo('runCancelled') },
  get interrupted() { return tApiVideo('runInterrupted') },
} as const
export interface StudioFramePlan {
  modelId: 'flux-kontext-dev' | 'minimax-h3-image-q4'
  referenceVersionIds: string[]
  canvas?: 'landscape' | 'portrait' | 'square'
  firstPrompt?: string
  lastPrompt?: string
}
export interface StudioVideoSettings {
  mode: keyof typeof videoModes
  camera: keyof typeof videoCameras
  motion: keyof typeof videoMotions
  quality: keyof typeof videoQualities
  resolution: 480 | 720
  seconds: 2 | 3 | 5
  seed: number | null
  prompt?: string
}
export interface StudioVideoInput extends StudioVideoSettings {
  shotId: string
  expectedRevision: number
  templateId?: string
  framePlan?: StudioFramePlan
}
export interface StudioVideoBatch {
  id: string
  shots: StudioVideoInput[]
}
export interface StudioVideoTemplate {
  id: string
  version: number
  label: string
  mode: StudioVideoSettings['mode']
  steps?: Record<StudioVideoSettings['quality'], 1 | 4 | 8>
}
export interface StudioVideoRun {
  id: string
  batchId: string
  projectId: string
  shotId: string
  shotTitle: string
  shotRevision?: number
  templateId: string
  templateVersion: number
  settings: StudioVideoSettings
  firstVersionId: string | null
  lastVersionId: string | null
  audioVersionId?: string | null
  status: keyof typeof runStatuses
  taskId: string | null
  clipVersionId: string | null
  createdAt: number
  error?: string | null
  cancelRequested?: boolean
  statusLabel?: string
  awaitingCheck?: boolean
  preparation?: {
    state?: string
    modelId?: string
    referenceVersionIds?: string[]
    tasks?: {
      slot: 'first' | 'last'
      status: keyof typeof runStatuses
      prompt?: string
      error?: string
      awaitingCheck?: boolean
    }[]
  } | null
  liveProgress?: {
    value?: number | null
    message?: string | null
    previewUrl?: string | null
    previewDataUrl?: string | null
  } | null
  gpuRetry?: { attempt: number; reason: string; width: number; height: number; cause?: string | null } | null
}
export interface StudioExportOptions {
  preferNvenc?: boolean
  upscale: boolean
  interpolate: boolean
  useShotAudio: boolean
}
export interface StudioExportInput {
  id: string
  shots: Array<{ shotId: string; expectedRevision: number; clipVersionId: string }>
  options: StudioExportOptions
}
export interface StudioExportRecord {
  metadata?: { videoMode?: string; videoEncoder?: string; exportSeconds?: number } | null
  id: string
  projectId: string
  status: StudioVideoRun['status']
  progress: number | null
  message: string
  clipVersionId: string | null
  error?: string | null
  cancelRequested?: boolean
  createdAt: number
  shots: Array<{ shotId: string; shotTitle?: string; clipVersionId: string; audioVersionId?: string | null }>
  options: StudioExportOptions
}
export interface StudioVideoBoard {
  templates: StudioVideoTemplate[]
  runs: StudioVideoRun[]
  unavailable?: string
  modelIssues?: Partial<Record<StudioVideoSettings['mode'], string>>
  templateWarnings?: string[]
  exports?: StudioExportRecord[]
}
export { gpuQueue, type GpuQueue } from './gpuQueue'
export interface StudioVideoPort {
  kind: 'desktop' | 'browser'
  journalKey: string
  list(signal: AbortSignal): Promise<StudioVideoBoard>
  submit(batch: StudioVideoBatch, signal: AbortSignal): Promise<StudioVideoBoard>
  cancel(id: string, signal: AbortSignal): Promise<StudioVideoBoard>
  selectCurrent(
    shotId: string,
    runId: string,
    expectedRevision: number,
    signal: AbortSignal
  ): Promise<StudioVideoBoard>
  submitExport?(input: StudioExportInput, signal: AbortSignal): Promise<StudioVideoBoard>
  cancelExport?(id: string, signal: AbortSignal): Promise<StudioVideoBoard>
  queue(signal: AbortSignal, paused?: boolean): Promise<GpuQueue>
  preview(run: StudioVideoRun, signal: AbortSignal): Promise<Blob>
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value
const integer = (value: unknown, min: number) => Number.isSafeInteger(value) && Number(value) >= min
const member = (items: object, value: unknown) => typeof value === 'string' && Object.hasOwn(items, value)

export function validVideoBatch(value: unknown): value is StudioVideoBatch {
  return (
    object(value) &&
    text(value.id) &&
    !('options' in value) &&
    Array.isArray(value.shots) &&
    value.shots.length > 0 &&
    value.shots.length <= 64 &&
    value.shots.every(
      (shot) => object(shot) && text(shot.shotId) && integer(shot.expectedRevision, 1) && member(videoModes, shot.mode)
    )
  )
}
export function validStudioExportInput(value: unknown): value is StudioExportInput {
  return (
    object(value) &&
    text(value.id) &&
    object(value.options) &&
    Array.isArray(value.shots) &&
    value.shots.length > 0 &&
    value.shots.length <= 64 &&
    value.shots.every(
      (shot) => object(shot) && text(shot.shotId) && text(shot.clipVersionId) && integer(shot.expectedRevision, 1)
    )
  )
}
export function decodeStudioVideoBoard(value: unknown, projectId: string): StudioVideoBoard {
  if (
    !object(value) ||
    !Array.isArray(value.templates) ||
    !Array.isArray(value.runs) ||
    !value.runs.every((run) => object(run) && run.projectId === projectId) ||
    (value.exports !== undefined &&
      !(Array.isArray(value.exports) && value.exports.every((item) => object(item) && item.projectId === projectId)))
  )
    throw new Error(tApiVideo('boardProjectMismatch'))
  return value as unknown as StudioVideoBoard
}

export function captureStudioVideoApi(projectId: string): StudioVideoPort | null {
  const state = getDesktopRuntime(),
    workspace = state.bootstrap?.runtime?.workspace
  if (!hasRuntimeTasks() || !workspace || state.connection !== 'ready') return null
  const projectPath = '/api/tasks/v1/studio-video/projects/' + encodeURIComponent(projectId)
  const runPath = (id: string) => projectPath + '/runs/' + encodeURIComponent(id)
  async function projectRequest(path: string, signal: AbortSignal, method = 'GET', body?: unknown) {
    signal.throwIfAborted()
    const response = await apiClient.request<{ ok: true; result: unknown }>(path, {
      method,
      body,
      signal,
      cache: 'no-store',
      cachePolicy: 'bypass',
      timeoutMs: 45_000,
    })
    signal.throwIfAborted()
    if (response.ok !== true) throw new Error(tApiVideo('boardRuntimeMismatch'))
    return decodeStudioVideoBoard(response.result, projectId)
  }
  async function queue(signal: AbortSignal, paused?: boolean) {
    signal.throwIfAborted()
    return gpuQueue(signal, paused)
  }
  async function preview(run: StudioVideoRun, signal: AbortSignal) {
    signal.throwIfAborted()
    const path = runPath(run.id) + '/preview'
    if (run.projectId !== projectId || run.liveProgress?.previewUrl?.split('?')[0] !== path)
      throw new Error(tApiVideo('previewUrlMismatch'))
    const response = await desktopRuntimeFetch(run.liveProgress.previewUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      cache: 'no-store',
      redirect: 'error',
    })
    if (!response.ok) throw new Error(tApiVideo('previewNotReady'))
    const blob = await response.blob()
    signal.throwIfAborted()
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type) || !blob.size)
      throw new Error(tApiVideo('previewInvalidFormat'))
    return blob
  }
  return {
    kind: 'desktop',
    journalKey: `aics-model-draft-studio-video-${workspace.workspaceId}-${workspace.principalId}-${state.bootstrap?.windowId}-${projectId}`,
    list: (signal: AbortSignal) => projectRequest(projectPath, signal),
    submit: (batch: StudioVideoBatch, signal: AbortSignal) =>
      trackMaintenanceWrite(() =>
        projectRequest(projectPath + '/batches/' + encodeURIComponent(batch.id), signal, 'POST', {
          shots: batch.shots,
        })
      ),
    cancel: (id: string, signal: AbortSignal) => projectRequest(runPath(id) + '/cancel', signal, 'POST', {}),
    selectCurrent: (shotId, runId, expectedRevision, signal) =>
      trackMaintenanceWrite(() =>
        projectRequest(projectPath + '/shots/' + encodeURIComponent(shotId) + '/current', signal, 'POST', {
          runId,
          expectedRevision,
        })
      ),
    submitExport: (input, signal) =>
      trackMaintenanceWrite(() =>
        projectRequest(projectPath + '/exports/' + encodeURIComponent(input.id), signal, 'POST', {
          shots: input.shots,
          options: input.options,
        })
      ),
    cancelExport: (id, signal) =>
      projectRequest(projectPath + '/exports/' + encodeURIComponent(id) + '/cancel', signal, 'POST', {}),
    queue,
    preview,
  }
}
