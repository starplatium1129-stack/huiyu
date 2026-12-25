import type { VideoRetryRequest } from '../../types/runtime-http.generated'
import { REFERENCE_VIDEO_MODEL, isReferenceSteps } from '../application/studio/videoModels'
export { isVideoDuration } from '../application/studio/videoModels'
import { isRecord } from '../utils/dataRecords.ts'
import type {
  VideoBatch, VideoBatchShot, VideoDefaults, VideoJob,
  VideoShotSize, VideoStoryboard, CreateVideoBatchInput, VideoQuality,
} from './videoApi'
import { ApiClientError } from './client'
import { tApiVideo } from '../i18n/apiVideo'
import type { TaskRecord, TaskSummary } from '../../types/tasks'
import {
  getRuntimeTask, getRuntimeTaskSummary, runtimeResultPath, taskMessage, hasRuntimeTasks,
  getRuntimeTaskByKey, submitRuntimeTask, cancelRuntimeTaskKey,
} from './runtimeTasks'
import { assertRuntimeTaskSession } from '../platform/desktop/runtime'
import { acceptDirectGenerationRequest, cancelDirectGenerationRequest } from './directImageApi'
import { assertRequestOwner } from '@/storage/requestDraft'
import type { TaskRequestDraft } from '@/storage/taskRequestDraft'

function isText(value: unknown): value is string {
  return typeof value === 'string'
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
function isNonEmptyText(value: unknown): value is string {
  return isText(value) && value.trim().length > 0
}

export function isVideoShotSize(value: unknown): value is VideoShotSize {
  return value === 'wide' || value === 'medium' || value === 'closeup'
}
export function isVideoCamera(value: unknown): value is VideoDefaults['camera'] {
  return value === 'still' || value === 'push' || value === 'pull' || value === 'pan' || value === 'orbit'
}
export function isVideoMotion(value: unknown): value is VideoDefaults['motion'] {
  return value === 'subtle' || value === 'natural' || value === 'expressive'
}

function isVideoJob(value: unknown): value is VideoJob & { metadata?: unknown } {
  return isRecord(value) && isNonEmptyText(value.id) && isNonEmptyText(value.status)
}

export function isVideoStatusEnvelope(value: unknown): boolean {
  return isRecord(value)
    && value.ok === true
    && typeof value.online === 'boolean'
    && Array.isArray(value.models)
    && Array.isArray(value.qualities)
    && isRecord(value.defaults)
    && isRecord(value.t8)
}

const attentionBackends = { sdpa: 'SDPA', get slicedSdpa() { return tApiVideo('attnSlicedSdpa') }, flash2: 'FlashAttention 2', sage: 'SageAttention',
  'h3-sol': 'Sol-Attn', 'h3-sla': 'Turbo-SLA', get 'h3-fused'() { return tApiVideo('attnH3Fused') } } as const

function videoJobExecution(provider: string, status: string, metadata: unknown): VideoJob['execution'] {
  if (provider !== 'native' || status !== 'succeeded' || !isRecord(metadata) || !isRecord(metadata.nativeRuntime)) return
  const observed = metadata.nativeRuntime.videoAcceleration
  if (!isRecord(observed) || !isRecord(observed.calls)) return
  const { device, encoder, calls } = observed
  if (device !== 'cuda' && device !== 'rocm' && device !== 'xpu') return
  if (encoder !== 'h264_nvenc' && encoder !== 'h264_amf' && encoder !== 'h264_qsv' && encoder !== 'libx264') return
  const attention = []
  for (const [key, label] of Object.entries(attentionBackends)) {
    const count = calls[key]
    if (key.startsWith('h3-') && count === undefined) continue
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return
    if (count > 0) attention.push(label)
  }
  const runtime = metadata.nativeRuntime
  const dwd = runtime.h3Decoder === 'dwd' && runtime.h3Sampler === 'pi-flow-v2' && runtime.h3Steps === 2
  const decoder = dwd ? tApiVideo('decoderDwd2Step') : runtime.h3Decoder === 'lightvae-lite-fp16' ? 'LightVAE'
    : runtime.h3Decoder === 'original' ? tApiVideo('decoderOriginal') : undefined
  return { device: { cuda: 'CUDA', rocm: 'ROCm', xpu: 'XPU' }[device], attention, encoder, decoder,
    ...(dwd && isFiniteNumber(runtime.h3DwdDecodeMs) && runtime.h3DwdDecodeMs >= 0 ? { dwdDecodeMs: runtime.h3DwdDecodeMs } : {}) }
}
export function videoJobResponse(value: unknown, expectedId?: string): { ok: true; job: VideoJob } {
  if (!isRecord(value) || value.ok !== true || !isVideoJob(value.job)) throw new ApiClientError(tApiVideo('videoJobInvalid'), { kind: 'invalid-response' })
  const job = value.job
  if (expectedId && job.id !== expectedId) throw new ApiClientError(tApiVideo('videoJobIdMismatch'), { kind: 'invalid-response' })
  const upstreamSettled = job.upstreamSettled === true, unknown = job.unknown !== false
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(job.status)
  return { ok: true, job: { ...job, upstreamSettled, unknown,
    execution: videoJobExecution(job.provider, job.status, job.metadata),
    needsReview: job.needsReview === true || unknown || terminal && !upstreamSettled || job.status === 'succeeded' && !job.resultAvailable } }
}

// Match the native runner and checkpoint limits. An empty batch cannot finish.
function isShotList(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 30
}

export function isVideoStoryboard(value: unknown): value is VideoStoryboard {
  return isRecord(value) && isNonEmptyText(value.title) && Array.isArray(value.beats) && isShotList(value.shots)
}

function isVideoBatch(value: unknown): value is VideoBatch {
  return isRecord(value) && isNonEmptyText(value.id) && isNonEmptyText(value.status)
    && isRecord(value.progress) && isShotList(value.shots)
}

export function videoBatchResponse(value: unknown, expectedId?: string): { ok: true; batch: VideoBatch } {
  if (!isRecord(value) || value.ok !== true || !isVideoBatch(value.batch)) throw new ApiClientError(tApiVideo('videoBatchInvalid'), { kind: 'invalid-response' })
  const batch = value.batch
  if (expectedId && batch.id !== expectedId) throw new ApiClientError(tApiVideo('videoBatchIdMismatch'), { kind: 'invalid-response' })
  const upstreamSettled = batch.upstreamSettled === true, unknown = batch.unknown !== false
  return { ok: true, batch: { ...batch, shots: batch.shots.map(shot => ({ ...shot,
    execution: videoJobExecution('native', shot.status, shot) })), progress: { ...batch.progress },
    ...(batch.retrySource ? { retrySource: { batchId: batch.retrySource.batchId, stepIndices: [...batch.retrySource.stepIndices] } } : {}), upstreamSettled, unknown,
    needsReview: batch.needsReview === true || unknown || batch.status !== 'running' && !upstreamSettled } }
}

let lastBatch: { id: string; stamp: string; batch: VideoBatch } | undefined
function taskProjectionStamp(task: TaskSummary): string {
  // Ownership can change the read-only recovery projection without a durable
  // revision. All other persisted fields belong to the task revision.
  return JSON.stringify([task.taskId, task.workspaceId, task.principalId, task.runtimeEpoch,
    task.revision, task.recoveryState, task.errorCode, task.upstreamSettled, task.resultState, task.deliveryState])
}
export async function readRuntimeVideoBatch(id: string, signal?: AbortSignal): Promise<VideoBatch> {
  const previous = lastBatch
  if (previous?.id === id) {
    const summary = await getRuntimeTaskSummary(id, signal)
    signal?.throwIfAborted()
    if (taskProjectionStamp(summary) === previous.stamp) return structuredClone(previous.batch)
  }
  const task = await getRuntimeTask(id, signal)
  signal?.throwIfAborted()
  const batch = taskVideoBatch(task)
  // Retain only one small display projection, never the input/checkpoint tree.
  // An overlapping read must not replace a cache another read has published.
  if (lastBatch === previous) lastBatch = { id, stamp: taskProjectionStamp(task), batch }
  return structuredClone(batch)
}

/** Observe only an already-bound, adopted batch while the runtime still has
 * a normal running receipt. Anything else returns to the original key. */
export async function observeAcceptedRuntimeVideoBatch(draft: TaskRequestDraft, signal: AbortSignal): Promise<VideoBatch | null> {
  const id = draft.taskId
  if (draft.transport !== 'runtime' || draft.kind !== 'batch' || !id || draft.details?.adopted !== true || draft.details.retrySource) return null
  assertVideoRequest(draft)
  const running = (task: TaskSummary) => task.taskId === id && task.requestKey === draft.key && task.kind === 'batch'
    && task.status === 'running' && task.cancelRequestedAt === null && task.recoveryState === 'normal' && !task.upstreamSettled
  const previous = lastBatch
  const summary = await getRuntimeTaskSummary(id, signal)
  signal.throwIfAborted()
  if (!running(summary)) return null
  if (previous?.id === id && taskProjectionStamp(summary) === previous.stamp) return structuredClone(previous.batch)
  const task = await getRuntimeTask(id, signal)
  signal.throwIfAborted()
  if (!running(task)) return null
  const batch = taskVideoBatch(task)
  if (lastBatch === previous) lastBatch = { id, stamp: taskProjectionStamp(task), batch }
  return structuredClone(batch)
}

const text = (value: unknown) => typeof value === 'string' ? value : ''
const number = (value: unknown, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function videoTaskProgress(task: TaskSummary): number | null {
  if (task.status === 'succeeded') return 1
  const value = task.liveProgress?.value
  return task.status === 'running' && task.recoveryState === 'normal' && !task.upstreamSettled
    && isFiniteNumber(value) && value >= 0 && value <= 1 ? value : null
}
export function runtimeVideoState(task: TaskSummary) {
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(task.status)
  const unknown = task.recoveryState !== 'normal'
  // Discard clears the references and marks the result unavailable atomically.
  // A missing result alone never proves that the original request is settled.
  const resultDiscarded = task.deliveryState === 'discarded'
  const resultNeedsReview = resultDiscarded
    ? !terminal || task.resultState !== 'unavailable' || task.resultRefs.length !== 0
    : task.resultState === 'unavailable'
  const needsReview = unknown || resultNeedsReview || terminal && task.upstreamSettled !== true
  return { terminal, unknown, needsReview, resultDiscarded }
}
export function taskVideoJob(task: TaskRecord): VideoJob {
  const input = task.input, metadata = task.metadata
  const { terminal, unknown, needsReview, resultDiscarded } = runtimeVideoState(task)
  const resultAvailable = !resultDiscarded && task.resultRefs.some(ref => ref.index === 0)
  const elapsed = Math.max(0, Math.floor(((terminal ? task.updatedAt : Date.now()) - task.createdAt) / 1000))
  return { id: task.taskId, status: task.status === 'submitting' ? 'queued' : task.status, provider: task.provider === 'native' ? 'native' : 'comfy',
    progress: videoTaskProgress(task), upstreamSettled: task.upstreamSettled, unknown, needsReview, estimatedSeconds: number(metadata.estimatedSeconds), elapsedSeconds: terminal ? Math.max(0, number(metadata.elapsedSeconds, elapsed)) : elapsed,
    modelId: text(input.modelId), prompt: text(input.originalPrompt || input.prompt), width: number(input.width), height: number(input.height), duration: number(input.duration), fps: number(input.fps), seed: number(input.seed),
    createdAt: task.createdAt, resultDiscarded, resultAvailable,
    resultUrl: resultAvailable ? runtimeResultPath(task) : null,
    execution: videoJobExecution(task.provider, task.status, metadata),
    error: !resultDiscarded && (needsReview || task.status === 'failed') ? taskMessage(task) : null, code: task.errorCode }
}
let lastVideo: { id: string; stamp: string; job: VideoJob } | undefined
/** Keep the displayed recipe from a full receipt; live progress is not part of its revision. */
export async function readRuntimeVideoJob(id: string, signal?: AbortSignal): Promise<VideoJob> {
  const previous = lastVideo
  if (previous?.id === id && ['queued', 'running', 'cancelling'].includes(previous.job.status)) {
    const summary = await getRuntimeTaskSummary(id, signal)
    signal?.throwIfAborted()
    const summaryStatus = summary.status === 'submitting' ? 'queued' : summary.status
    if (summary.kind === 'video' && summaryStatus === previous.job.status
      && taskProjectionStamp(summary) === previous.stamp) {
      const job = structuredClone(previous.job)
      job.progress = videoTaskProgress(summary)
      job.elapsedSeconds = Math.max(0, Math.floor((Date.now() - summary.createdAt) / 1000))
      return job
    }
  }
  const task = await getRuntimeTask(id, signal)
  signal?.throwIfAborted()
  const job = taskVideoJob(task)
  if (lastVideo === previous && task.kind === 'video') {
    lastVideo = { id, stamp: taskProjectionStamp(task), job: structuredClone(job) }
  }
  return job
}
function videoRetrySource(task: TaskRecord): VideoBatch['retrySource'] {
  const context = record(task.metadata.context)
  // Persisted one-shot retries from older clients retain their original lineage.
  const stepIndices = Array.isArray(context.stepIndices) ? context.stepIndices
    : Number.isSafeInteger(context.stepIndex) && Number(context.stepIndex) >= 0 ? [context.stepIndex] : []
  return typeof context.retriedTaskId === 'string' && context.retriedTaskId && stepIndices.length
    && stepIndices.every(index => Number.isSafeInteger(index) && Number(index) >= 0)
    ? { batchId: context.retriedTaskId, stepIndices: stepIndices.map(Number) } : undefined
}
export function taskVideoBatch(task: TaskRecord): VideoBatch {
  const input = task.input
  const entries = task.checkpoint?.shots ?? input.shots
  if (!isShotList(entries)) {
    throw new ApiClientError(tApiVideo('shotListInvalid'), { kind: 'invalid-response' })
  }
  const { unknown, needsReview, resultDiscarded } = runtimeVideoState(task)
  const shots = entries.map((value, position): VideoBatchShot => {
    const item = record(value), shot = record(item.input ?? item)
    const result = !resultDiscarded && task.resultRefs.some(ref => ref.index === position)
    return { index: position + 1, status: result ? 'succeeded' : (text(item.status) || 'pending') as VideoBatchShot['status'],
      execution: videoJobExecution(task.provider, result ? 'succeeded' : text(item.status), item),
      prompt: text(shot.originalPrompt || shot.prompt), dialogue: text(shot.dialogue) || null,
      shotSize: (text(shot.shotSize) || null) as VideoBatchShot['shotSize'], camera: text(shot.camera) as VideoDefaults['camera'], motion: text(shot.motion) as VideoDefaults['motion'],
      duration: number(shot.duration), seed: number(shot.seed), attempts: number(item.attempts),
      error: item.errorCode ? tApiVideo('shotNeedsReview') : null, code: text(item.errorCode) || null,
      resultAvailable: result, resultUrl: result ? runtimeResultPath(task, position) : null }
  })
  const concatAvailable = !resultDiscarded && task.resultRefs.some(ref => ref.index === shots.length)
  const rawConcatStage = resultDiscarded ? 'none' : task.checkpoint?.concatStage
  const concatStage = rawConcatStage === 'none' || rawConcatStage === 'processing' || rawConcatStage === 'available'
    ? rawConcatStage : undefined
  return { id: task.taskId, resultDiscarded, retrySource: videoRetrySource(task), upstreamSettled: task.upstreamSettled, unknown, needsReview, status: task.status === 'succeeded' ? 'done' : task.status === 'cancelled' ? 'cancelled' : task.recoveryState !== 'normal' || task.status === 'failed' ? 'paused' : 'running',
    modelId: text(input.modelId), aspectRatio: text(input.aspectRatio) as VideoBatch['aspectRatio'], quality: text(input.quality) as VideoQuality,
    steps: input.modelId === REFERENCE_VIDEO_MODEL && isReferenceSteps(input.steps) ? input.steps
      : input.steps === 2 || input.steps === 4 ? input.steps : 8, linkLastFrame: input.linkLastFrame === true,
    progress: { total: shots.length, succeeded: shots.filter(shot => shot.status === 'succeeded').length, failed: shots.filter(shot => shot.status === 'failed').length },
    createdAt: task.createdAt, shots, concatStage, concatAvailable, concatUrl: concatAvailable ? runtimeResultPath(task, shots.length) : null }
}
/** Prepare a selected-shot retry without admitting work; its caller saves a fresh request first. */
export async function prepareRuntimeVideoRetry(id: string, indices: number[], signal?: AbortSignal): Promise<{ input: Record<string, unknown>; context: Record<string, unknown> }> {
  const task = await getRuntimeTask(id, signal)
  signal?.throwIfAborted()
  assertRuntimeTaskSession(task)
  if (task.deliveryState === 'discarded') throw new Error(tApiVideo('batchDiscarded'))
  if (task.kind !== 'batch' || !task.upstreamSettled || runtimeVideoState(task).needsReview)
    throw new Error(tApiVideo('batchNotSettled'))
  const entries = task.checkpoint?.shots as Array<{ input: Record<string, unknown>; status: string }> | undefined
  if (!indices.length || new Set(indices).size !== indices.length || indices.some(index => !Number.isSafeInteger(index) || index < 1 || !entries?.[index - 1]))
    throw new Error(tApiVideo('retryIndexInvalid'))
  const shots = indices.map(index => {
    const source = entries![index - 1]
    if (!['failed', 'cancelled'].includes(source.status)) throw new Error(tApiVideo('retryOnlyFailed'))
    const input = source.input
    return { prompt: text(input.originalPrompt || input.prompt), seed: number(input.seed), duration: number(input.duration) as VideoDefaults['duration'],
      camera: text(input.camera) as VideoDefaults['camera'], motion: text(input.motion) as VideoDefaults['motion'],
      ...(input.dialogue ? { dialogue: text(input.dialogue) } : {}), ...(input.shotSize ? { shotSize: input.shotSize as VideoBatchShot['shotSize'] } : {}),
      ...(input.image ? { image: text(input.image) } : {}),
      ...(task.provider === 'native' && input.lastFrame ? { lastFrame: text(input.lastFrame) } : {}),
      ...(Array.isArray(input.references) ? { references: [...input.references] as string[] } : {}) }
  })
  const input = { modelId: text(task.input.modelId), aspectRatio: task.input.aspectRatio, quality: task.input.quality,
    steps: task.input.steps ?? 8, linkLastFrame: false, shots,
    ...(task.input.h3Decoder ? { h3Decoder: task.input.h3Decoder } : {}),
    ...(task.input.videoAttention ? { videoAttention: task.input.videoAttention } : {}),
  } as CreateVideoBatchInput
  return { input: input as unknown as Record<string, unknown>, context: { retriedTaskId: id, stepIndices: indices.map(index => index - 1) } }
}

type VideoRequestResult = VideoJob | VideoBatch
interface RetrySource { batchId: string; indices: number[] }
function retrySource(draft: TaskRequestDraft): RetrySource | null {
  const value = draft.details?.retrySource
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tApiVideo('retrySourceInvalid'))
  const source = value as Partial<RetrySource>
  if (draft.kind !== 'batch' || typeof source.batchId !== 'string' || !source.batchId
    || !Array.isArray(source.indices) || !source.indices.length || new Set(source.indices).size !== source.indices.length
    || source.indices.some(index => !Number.isSafeInteger(index) || index < 1)) throw new Error(tApiVideo('retryIndicesInvalid'))
  return { batchId: source.batchId, indices: [...source.indices] }
}
function assertVideoRequest(draft: TaskRequestDraft) {
  assertRequestOwner(draft, hasRuntimeTasks())
  if (draft.kind !== 'video' && draft.kind !== 'batch') throw new Error(tApiVideo('notVideoRequest'))
}
function checkResult(draft: TaskRequestDraft, result: VideoRequestResult): VideoRequestResult {
  assertVideoRequest(draft)
  if (draft.taskId && draft.taskId !== result.id)
    throw new ApiClientError(tApiVideo('videoAcceptIdMismatch'), { kind: 'invalid-response' })
  return result
}
function runtimeResult(draft: TaskRequestDraft, task: TaskRecord): VideoRequestResult {
  if (task.requestKey !== draft.key || task.kind !== draft.kind) throw new Error(tApiVideo('videoAcceptMismatch'))
  const source = retrySource(draft)
  if (source) {
    const context = task.metadata.context as Record<string, unknown> | undefined
    if (context?.retriedTaskId !== source.batchId || JSON.stringify(context.stepIndices) !== JSON.stringify(source.indices.map(index => index - 1)))
      throw new Error(tApiVideo('retryAcceptMismatch'))
  }
  const result = checkResult(draft, draft.kind === 'video' ? taskVideoJob(task) : taskVideoBatch(task))
  if ('shots' in result && !source && task.status === 'running' && task.cancelRequestedAt === null
    && task.recoveryState === 'normal' && !task.upstreamSettled) {
    lastBatch = { id: task.taskId, stamp: taskProjectionStamp(task), batch: structuredClone(result) }
  }
  return result
}
function directRequest(draft: TaskRequestDraft) {
  const source = retrySource(draft), field = draft.kind === 'video' ? 'job' as const : 'batch' as const
  return {
    key: draft.key, field,
    submitPath: source ? `/api/video/batches/${encodeURIComponent(source.batchId)}/retry` : `/api/video/${field === 'job' ? 'jobs' : 'batches'}`,
    receiptPath: `/api/video/${field === 'job' ? 'requests' : 'batch-requests'}/${encodeURIComponent(draft.key)}`,
    body: source ? { indices: source.indices } satisfies Omit<VideoRetryRequest, 'requestKey'> : draft.input,
    decode: (value: Record<string, unknown>) => checkResult(draft, field === 'job' ? videoJobResponse(value).job : videoBatchResponse(value).batch),
  }
}
/** Admission owns exactly one caller-persisted identity; restoration never sends POST. */
export async function acceptVideoRequest(draft: TaskRequestDraft, options: {
  signal: AbortSignal; resume?: boolean; onSubmitting?: () => void
}): Promise<VideoRequestResult> {
  options.signal.throwIfAborted(); assertVideoRequest(draft)
  if (draft.transport === 'direct') return acceptDirectGenerationRequest(directRequest(draft), options)
  const task = options.resume ? await getRuntimeTaskByKey(draft.key, options.signal)
    : await submitRuntimeTask(draft.kind as 'video' | 'batch', draft.input, draft.key, draft.context, options)
  if (!task) throw new Error(tApiVideo('videoAcceptUnknown'))
  return runtimeResult(draft, task)
}
/** A missing task ID still permits cancellation of the original saved identity. */
export async function cancelVideoRequest(draft: TaskRequestDraft, signal?: AbortSignal): Promise<VideoRequestResult | null> {
  signal?.throwIfAborted(); assertVideoRequest(draft)
  if (draft.transport === 'direct') return cancelDirectGenerationRequest(directRequest(draft), { signal })
  const task = await cancelRuntimeTaskKey(draft.key, signal)
  assertVideoRequest(draft)
  return task ? runtimeResult(draft, task) : null
}
