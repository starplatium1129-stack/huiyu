import { isImageUploadReply, type ImageUploadReply } from '../../types/runtime-http.generated'
import { apiClient } from './client'
import { tApiRuntime } from '../i18n/apiRuntime'
import type { DirectImageModelStatus, MossMemoryMode, MossMemoryTierId, MossRuntimeStatus, MossTierSnapshot } from '@/config/directImageModels'
import { readMossModels } from '../application/engines/mossStatus'
import { readQwenModels } from '../application/engines/qwenStatus'
import { desktopRuntimeFetch, assertRuntimeTaskSession, hasRuntimeTasks } from '@/platform/desktop/runtime'
import { imageMediaSession } from '@/platform/imageMediaSession'
import type { TaskRecord } from '../../types/tasks'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

function parseMossTier(raw: unknown): MossTierSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!['resident', 'staged', 'compact', 'disk'].includes(String(r.tier))) return null
  if (typeof r.budgetGiB !== 'number' || !Number.isFinite(r.budgetGiB)) return null
  return { tier: r.tier as MossMemoryTierId, budgetGiB: r.budgetGiB, adaKernels: r.adaKernels === true }
}

function parseMossTierMap(raw: unknown): Record<MossMemoryMode, MossTierSnapshot> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const auto = parseMossTier(r.auto), max = parseMossTier(r.max), eco = parseMossTier(r.eco)
  return auto && max && eco ? { auto, max, eco } : null
}

function parseMossRuntime(raw: unknown): MossRuntimeStatus | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const tiers = parseMossTierMap(r.tiers), largeTiers = parseMossTierMap(r.largeTiers)
  if (!tiers || !largeTiers) return null
  return {
    totalVramMiB: typeof r.totalVramMiB === 'number' && Number.isFinite(r.totalVramMiB) ? r.totalVramMiB : null,
    freeVramMiB: typeof r.freeVramMiB === 'number' && Number.isFinite(r.freeVramMiB) ? r.freeVramMiB : null,
    effectiveFreeVramMiB: typeof r.effectiveFreeVramMiB === 'number' && Number.isFinite(r.effectiveFreeVramMiB) ? r.effectiveFreeVramMiB : null,
    gpuBusy: r.gpuBusy === true,
    mossWarm: r.mossWarm === true,
    memoryPolicy: typeof r.memoryPolicy === 'string' ? r.memoryPolicy : 'offload',
    voiceActive: r.voiceActive === true,
    tiers,
    mediumTiers: parseMossTierMap(r.mediumTiers),
    largeTiers,
    activeTier: parseMossTier(r.activeTier),
  }
}

export async function mossStatusWithRuntime(signal: AbortSignal): Promise<{ models: DirectImageModelStatus[]; runtime: MossRuntimeStatus | null }> {
  const value = await apiClient.request<Record<string, unknown>>('/api/moss/status', { signal, timeoutMs: 15_000, cachePolicy: 'bypass' })
  if (value.ok !== true || value.provider !== 'native' || !Array.isArray(value.models)) throw new Error(tApiRuntime('prepareMoss'))
  return { models: readMossModels(value.models), runtime: parseMossRuntime(value.mossRuntime) }
}

export async function mossStatus(signal: AbortSignal): Promise<DirectImageModelStatus[]> {
  return (await mossStatusWithRuntime(signal)).models
}

export async function releaseVoiceForMoss(signal?: AbortSignal): Promise<MossRuntimeStatus | null> {
  const value = await apiClient.request<Record<string, unknown>>('/api/moss/release-voice', {
    method: 'POST', signal, timeoutMs: 20_000, cachePolicy: 'bypass',
    validate: v => v.ok === true,
  })
  return parseMossRuntime(value.mossRuntime)
}

export async function qwenStatus(signal: AbortSignal): Promise<DirectImageModelStatus[]> {
  const value = await apiClient.request<Record<string, unknown>>('/api/qwen/status', { signal, timeoutMs: 15_000, cachePolicy: 'bypass' })
  if (value.ok !== true || value.provider !== 'native' || !Array.isArray(value.models)) throw new Error(tApiRuntime('enableNativeForQwen'))
  return readQwenModels(value.models)
}

export async function uploadQwenImage(blob: Blob, signal: AbortSignal): Promise<string> {
  const value = await apiClient.request<ImageUploadReply>('/api/qwen/images/raw', {
    method: 'POST', body: blob, signal, headers: { 'Content-Type': 'application/octet-stream' }, timeoutMs: 60_000,
    validate: v => isImageUploadReply(v) && !!v.name,
  })
  return value.name
}

export async function readQwenTaskInput(task: TaskRecord, index: number, signal: AbortSignal): Promise<Blob> {
  if (!hasRuntimeTasks() || task.kind !== 'qwen' || task.provider !== 'native' || task.input.family !== 'qwen-image'
    || !Number.isInteger(index) || index < 0 || index > 3) throw new Error(tApiRuntime('qwenInputInvalid'))
  assertRuntimeTaskSession(task)
  const owner = imageMediaSession(), requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  const response = await desktopRuntimeFetch(`/api/tasks/v1/${encodeURIComponent(task.taskId)}/inputs/${index}`, { signal: requestSignal, cache: 'no-store' })
  try {
    if (!response.ok) throw new Error(tApiRuntime('taskInputUnavailable'))
    const mime = response.headers.get('X-Workspace-Media-Mime'), bytes = Number(response.headers.get('X-Workspace-Media-Total-Bytes'))
    if (!mime || !['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 16 * 1024 * 1024
      || response.headers.get('X-Workspace-Media-Offset') !== '0') throw new Error(tApiRuntime('taskInputInvalid'))
    const blob = await response.blob()
    requestSignal.throwIfAborted()
    if (owner !== imageMediaSession() || blob.size !== bytes || blob.type.split(';')[0] !== mime) throw new Error(tApiRuntime('taskInputChanged'))
    return blob
  } finally { if (!response.bodyUsed) await response.body?.cancel().catch(() => {}) }
}

export interface KeyframeModel {
  id: string
  label: string
  available: boolean
  reason?: string
  maxReferences: number
  minSize: number
  maxSize: number
  alignment: number
  defaultSteps?: number
}

export async function listKeyframeModels(signal?: AbortSignal): Promise<KeyframeModel[]> {
  const status = await apiClient.request<Record<string, unknown>>('/api/keyframe/status', { signal, timeoutMs: 30_000, cachePolicy: 'bypass' })
  if (status.ok !== true || status.provider !== 'native' || !Array.isArray(status.models)) throw new Error(tApiRuntime('keyframeStatusUnavailable'))
  return status.models.map(model => {
    const limits = model?.capabilities
    if (model?.family !== 'keyframe' || typeof model.id !== 'string' || typeof model.label !== 'string' || typeof model.available !== 'boolean'
      || ![limits?.maxReferenceImages, limits?.minSize, limits?.maxSize, limits?.alignment].every(v => Number.isSafeInteger(v) && v > 0)) throw new Error(tApiRuntime('keyframeListInvalid'))
    return { id: model.id, label: model.label, available: model.available, reason: model.unavailableReason || undefined,
      maxReferences: limits.maxReferenceImages, minSize: limits.minSize, maxSize: limits.maxSize, alignment: limits.alignment,
      defaultSteps: Number.isSafeInteger(model.defaults?.steps) ? model.defaults.steps : undefined }
  })
}

interface KeyframeRequest {
  modelId: string
  prompt: string
  seed: number
  width: number
  height: number
  steps?: number
  images: Blob[]
  requestKey: string
  resume?: boolean
  beforeSubmit?: () => Promise<void>
}

export async function generateKeyframe(request: KeyframeRequest, signal: AbortSignal, onProgress?: (message: string) => void): Promise<{ blob: Blob; taskId: string }> {
  const session = imageMediaSession(), desktop = hasRuntimeTasks()
  const checkSession = () => {
    signal.throwIfAborted()
    if (session !== imageMediaSession()) throw new Error(tApiRuntime('workspaceChangedReturn'))
  }
  const { requestKey, modelId, seed, width, height, prompt } = request
  const input: Record<string, unknown> = { modelId, seed, width, height, prompt }
  if (request.steps !== undefined) input.steps = request.steps
  checkSession()
  if (!request.resume) {
    if (request.images.length < 1 || request.images.length > 4) throw new Error(tApiRuntime('refCountRange'))
    const names: string[] = []
    for (const blob of request.images) {
      if (!blob.size || blob.size > 16 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) throw new Error(tApiRuntime('refImageLimit'))
      onProgress?.(tApiRuntime('preparingRef', { current: names.length + 1, total: request.images.length }))
      const upload = await apiClient.request<ImageUploadReply>('/api/keyframe/images/raw', {
        method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' }, signal, timeoutMs: 60_000,
        validate: value => isImageUploadReply(value) && !!value.name,
      })
      checkSession()
      names.push(upload.name)
    }
    input.initImage = names[0]
    input.referenceImages = names.slice(1)
    await request.beforeSubmit?.()
    checkSession()
  }
  const timeoutMs = 40 * 60_000
  if (desktop) {
    const { getRuntimeTaskByKey, submitRuntimeTask, waitForRuntimeTask, taskMessage, fetchRuntimeResult, runtimeResultPath } = await import('./runtimeTasks')
    checkSession()
    const accepted = request.resume ? await getRuntimeTaskByKey(requestKey, signal) : await submitRuntimeTask('keyframe', input, requestKey, {}, { signal })
    checkSession()
    if (!accepted) throw new Error(tApiRuntime('receiptNotFoundYet'))
    if (accepted.kind !== 'keyframe' || accepted.provider !== 'native' || accepted.input.modelId !== modelId || accepted.input.seed !== seed) throw new Error(tApiRuntime('keyframeJobMismatch'))
    const finished = await waitForRuntimeTask(accepted.taskId, signal, task => onProgress?.(task.liveProgress?.message || taskMessage(task)), { timeoutMs })
    checkSession()
    const blob = await fetchRuntimeResult(runtimeResultPath(finished), signal, finished)
    checkSession()
    return { blob, taskId: finished.taskId }
  }
  const { acceptDirectImageRequest, waitForDirectImageJob, fetchResultImage, jobPath } = await import('./directImageApi')
  checkSession()
  const accepted = await acceptDirectImageRequest('keyframe', input, requestKey, { signal, resume: request.resume })
  checkSession()
  const job = await waitForDirectImageJob('keyframe', accepted.id, signal, { timeoutMs, immediate: true, update: job => onProgress?.(job.progressText || tApiRuntime('generatingKeyframe')) })
  checkSession()
  if (job.seed !== seed || job.provider !== 'native') throw new Error(tApiRuntime('keyframeSourceMismatch'))
  const blob = await fetchResultImage(`${jobPath('keyframe', job.id)}/result`, signal)
  checkSession()
  return { blob, taskId: job.id }
}

export async function cancelKeyframe(requestKey: string, signal?: AbortSignal): Promise<void> {
  const session = imageMediaSession(), owner = runtimeResourceIdentity()
  const job = hasRuntimeTasks()
    ? await import('./runtimeTasks').then(({ cancelRuntimeTaskKey }) => {
      signal?.throwIfAborted()
      if (session !== imageMediaSession()) throw new Error(tApiRuntime('workspaceChangedReturn'))
      return cancelRuntimeTaskKey(requestKey, signal)
    })
    : await import('./directImageApi').then(({ cancelDirectImageRequest }) =>
      cancelDirectImageRequest('keyframe', requestKey, owner, undefined, signal))
  if (!job) return // The persisted cancellation intent covers even a late submission.
  if (job.status === 'succeeded') throw new Error(tApiRuntime('candidateReady'))
  if (job.upstreamSettled !== true || !['cancelled', 'failed'].includes(job.status)) throw new Error(tApiRuntime('cancelRequestedCheck'))
}
