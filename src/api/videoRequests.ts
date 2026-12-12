import { isRecord } from '../utils/dataRecords.ts'
import type {
  VideoBatch, VideoBatchShot, VideoDefaults, VideoJob, VideoModelStatus, VideoQualityOption,
  VideoShotSize, VideoStoryboard, CreateVideoBatchInput, VideoQuality,
} from './videoApi'
import { ApiClientError } from './client'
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
function isNullableText(value: unknown): value is string | null {
  return value === null || isText(value)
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
export function isVideoDuration(value: unknown): value is Exclude<VideoDefaults['duration'], 2> {
  return value === 3 || value === 5 || value === 10 || value === 15
}
const isModelDuration = (value: unknown) => value === 2 || isVideoDuration(value)

function isVideoJob(value: unknown): value is VideoJob & { metadata?: unknown } {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.id)
    && ['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled'].includes(String(value.status))
    && ['comfy', 'native'].includes(String(value.provider))
    && (value.progress === null || isFiniteNumber(value.progress) && value.progress >= 0 && value.progress <= 1)
    && (value.needsReview === undefined || typeof value.needsReview === 'boolean')
    && (value.upstreamSettled === undefined || typeof value.upstreamSettled === 'boolean')
    && (value.unknown === undefined || typeof value.unknown === 'boolean')
    && isFiniteNumber(value.estimatedSeconds) && value.estimatedSeconds >= 0
    && isFiniteNumber(value.elapsedSeconds) && value.elapsedSeconds >= 0
    && isNonEmptyText(value.modelId)
    && isText(value.prompt)
    && isFiniteNumber(value.width) && value.width > 0
    && isFiniteNumber(value.height) && value.height > 0
    && isFiniteNumber(value.duration) && value.duration > 0
    && isFiniteNumber(value.fps) && value.fps > 0
    && isFiniteNumber(value.seed) && Number.isInteger(value.seed) && value.seed >= 0
    && isFiniteNumber(value.createdAt) && value.createdAt > 0
    && typeof value.resultAvailable === 'boolean'
    && isNullableText(value.resultUrl)
    && isNullableText(value.error)
    && isNullableText(value.code)
}

function isVideoModelStatus(value: unknown): value is VideoModelStatus {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.id) && isText(value.label) && isText(value.family) && isText(value.tier)
    && (value.engine === undefined || value.engine === 'sd-cpp')
    && isText(value.summary) && typeof value.executable === 'boolean' && typeof value.available === 'boolean'
    && isText(value.reason) && Array.isArray(value.modes)
    && value.modes.every((mode: unknown) => ['text', 'image', 'first-last-frame', 'reference'].includes(String(mode)))
    && (value.durations === undefined || Array.isArray(value.durations) && value.durations.length > 0 && value.durations.every(isModelDuration))
    && (value.qualities === undefined || Array.isArray(value.qualities) && value.qualities.length > 0 && value.qualities.every(id => ['fast', 'standard', 'fine'].includes(id)))
    && (value.supportsNegative === undefined || typeof value.supportsNegative === 'boolean')
    && (value.supportsGeneratedAudio === undefined || typeof value.supportsGeneratedAudio === 'boolean')
    && (value.turboSteps === undefined || ['minimax-h3', 'minimax-h3-ref2va', 'wan2.2-i2v-a14b-gguf'].includes(String(value.id))
      && Array.isArray(value.turboSteps) && value.turboSteps.every(step => step === 4 || step === 8
        || step === 2 && value.id === 'minimax-h3' && value.h3Dwd === true)
      && new Set(value.turboSteps).size === value.turboSteps.length)
    && (value.drivingInput === undefined || value.drivingInput === 'audio' || value.drivingInput === 'video')
    && (value.attentionModes === undefined || Array.isArray(value.attentionModes) && value.attentionModes.length > 0
      && value.attentionModes.every(mode => ['auto', 'sdpa', 'sage', 'flash2', 'h3-sol', 'h3-sla', 'h3-fused'].includes(mode)))
    && (value.h3LightVae === undefined || ['minimax-h3', 'minimax-h3-ref2va'].includes(String(value.id)) && typeof value.h3LightVae === 'boolean')
    && (value.h3StandardSteps === undefined || value.id === 'minimax-h3-ref2va' && value.h3StandardSteps === 20)
    && (value.h3Dwd === undefined || value.id === 'minimax-h3' && typeof value.h3Dwd === 'boolean')
    && (value.canvases == null || isRecord(value.canvases) && Object.values(value.canvases).every(size =>
      Array.isArray(size) && size.length === 2 && size.every(n => Number.isSafeInteger(n) && n > 0)))
    && Array.isArray(value.requirements) && value.requirements.every(isText)
    && Array.isArray(value.missing) && value.missing.every(isText)
}

function isVideoQuality(value: unknown): value is VideoQualityOption {
  if (!isRecord(value)) return false
  return ['fast', 'standard', 'fine'].includes(String(value.id)) && isText(value.label) && isText(value.summary)
    && isRecord(value.sizes) && Object.values(value.sizes).every(isText)
}

function isVideoDefaults(value: unknown): value is VideoDefaults {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.modelId)
    && ['landscape', 'portrait', 'square', 'original'].includes(String(value.aspectRatio))
    && isModelDuration(value.duration)
    && isVideoCamera(value.camera)
    && isVideoMotion(value.motion)
    && ['fast', 'standard', 'fine'].includes(String(value.quality))
}

export function isVideoStatusResponse(value: unknown): boolean {
  if (!isRecord(value)) return false
  return value.ok === true
    && (value.provider === undefined || value.provider === 'comfy' || value.provider === 'native')
    && typeof value.online === 'boolean'
    && isFiniteNumber(value.pending) && value.pending >= 0 && Number.isInteger(value.pending)
    && isFiniteNumber(value.maxPending) && value.maxPending > 0 && Number.isInteger(value.maxPending)
    && Array.isArray(value.models) && value.models.every(isVideoModelStatus)
    && Array.isArray(value.qualities) && value.qualities.every(isVideoQuality)
    && isVideoDefaults(value.defaults)
    && isRecord(value.t8) && typeof value.t8.available === 'boolean' && isText(value.t8.reason)
}

const attentionBackends = { sdpa: 'SDPA', slicedSdpa: '分块 SDPA', flash2: 'FlashAttention 2', sage: 'SageAttention',
  'h3-sol': 'Sol-Attn', 'h3-sla': 'Turbo-SLA', 'h3-fused': 'Fused Turbo 稀疏注意力' } as const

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
  const decoder = dwd ? 'pi-H3 DWD · 2 步' : runtime.h3Decoder === 'lightvae-lite-fp16' ? 'LightVAE'
    : runtime.h3Decoder === 'original' ? 'H3 原版' : undefined
  return { device: { cuda: 'CUDA', rocm: 'ROCm', xpu: 'XPU' }[device], attention, encoder, decoder,
    ...(dwd && isFiniteNumber(runtime.h3DwdDecodeMs) && runtime.h3DwdDecodeMs >= 0 ? { dwdDecodeMs: runtime.h3DwdDecodeMs } : {}) }
}
export function videoJobResponse(value: unknown, expectedId?: string): { ok: true; job: VideoJob } {
  if (!isRecord(value) || value.ok !== true || !isVideoJob(value.job)) throw new ApiClientError('视频任务响应无效，请重新核对原请求。', { kind: 'invalid-response' })
  const job = value.job
  if (expectedId && job.id !== expectedId) throw new ApiClientError('视频任务编号与原请求不符。', { kind: 'invalid-response' })
  const upstreamSettled = job.upstreamSettled === true, unknown = job.unknown !== false
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(job.status)
  return { ok: true, job: { ...job, upstreamSettled, unknown,
    execution: videoJobExecution(job.provider, job.status, job.metadata),
    needsReview: job.needsReview === true || unknown || terminal && !upstreamSettled || job.status === 'succeeded' && !job.resultAvailable } }
}

export function isVideoStoryboard(value: unknown): value is VideoStoryboard {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.title) && isNonEmptyText(value.blueprintId) && isNonEmptyText(value.characterId)
    && Array.isArray(value.beats) && value.beats.every(isText)
    && Array.isArray(value.shots) && value.shots.every((shot: unknown) => isRecord(shot)
      && isText(shot.prompt) && isNullableText(shot.dialogue)
      && (shot.shotSize === null || isVideoShotSize(shot.shotSize))
      && isVideoCamera(shot.camera)
      && isFiniteNumber(shot.duration) && shot.duration > 0
      && (shot.firstFramePrompt === null || isText(shot.firstFramePrompt)))
}

function isVideoBatchShot(value: unknown): value is VideoBatchShot {
  if (!isRecord(value)) return false
  return isFiniteNumber(value.index) && Number.isInteger(value.index) && value.index >= 1
    && ['pending', 'queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(String(value.status))
    && isText(value.prompt)
    && isNullableText(value.dialogue)
    && (value.shotSize === null || isVideoShotSize(value.shotSize))
    && isVideoCamera(value.camera)
    && isVideoMotion(value.motion)
    && isFiniteNumber(value.duration) && value.duration > 0
    && isFiniteNumber(value.seed) && Number.isInteger(value.seed) && value.seed >= 0
    && isFiniteNumber(value.attempts) && Number.isInteger(value.attempts) && value.attempts >= 0
    && isNullableText(value.error) && isNullableText(value.code)
    && typeof value.resultAvailable === 'boolean'
    && isNullableText(value.resultUrl)
}

function isVideoBatch(value: unknown): value is VideoBatch {
  if (!isRecord(value)) return false
  return isNonEmptyText(value.id)
    && ['running', 'paused', 'done', 'cancelled'].includes(String(value.status))
    && (value.upstreamSettled === undefined || typeof value.upstreamSettled === 'boolean')
    && (value.unknown === undefined || typeof value.unknown === 'boolean')
    && (value.needsReview === undefined || typeof value.needsReview === 'boolean')
    && (value.retrySource === undefined || isRecord(value.retrySource) && isNonEmptyText(value.retrySource.batchId)
      && Array.isArray(value.retrySource.stepIndices) && value.retrySource.stepIndices.length > 0
      && value.retrySource.stepIndices.every(index => Number.isSafeInteger(index) && Number(index) >= 0))
    && isNonEmptyText(value.modelId)
    && ['landscape', 'portrait', 'square'].includes(String(value.aspectRatio))
    && ['fast', 'standard', 'fine'].includes(String(value.quality))
    && (value.modelId === 'minimax-h3' && value.steps === 2 || value.steps === 4 || value.steps === 8
      || value.modelId === 'minimax-h3-ref2va' && value.steps === 20)
    && typeof value.linkLastFrame === 'boolean'
    && isRecord(value.progress)
    && isFiniteNumber(value.progress.total) && value.progress.total >= 0 && Number.isInteger(value.progress.total)
    && isFiniteNumber(value.progress.succeeded) && value.progress.succeeded >= 0 && Number.isInteger(value.progress.succeeded)
    && isFiniteNumber(value.progress.failed) && value.progress.failed >= 0 && Number.isInteger(value.progress.failed)
    && value.progress.succeeded + value.progress.failed <= value.progress.total
    && isFiniteNumber(value.createdAt) && value.createdAt > 0
    && Array.isArray(value.shots) && value.shots.every(isVideoBatchShot)
    && typeof value.concatAvailable === 'boolean'
    && isNullableText(value.concatUrl)
}

function isVideoBatchResponse(value: unknown): boolean {
  return isRecord(value) && value.ok === true && isVideoBatch(value.batch)
}
export function videoBatchResponse(value: unknown, expectedId?: string): { ok: true; batch: VideoBatch } {
  if (!isRecord(value) || !isVideoBatchResponse(value)) throw new ApiClientError('分镜任务响应无效，请重新核对原请求。', { kind: 'invalid-response' })
  const batch = value.batch as VideoBatch
  if (expectedId && batch.id !== expectedId) throw new ApiClientError('分镜任务编号与原请求不符。', { kind: 'invalid-response' })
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
    task.revision, task.recoveryState, task.errorCode, task.upstreamSettled, task.resultState])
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
  assertVideoRequest(draft)
  if (!running(summary)) return null
  if (previous?.id === id && taskProjectionStamp(summary) === previous.stamp) return structuredClone(previous.batch)
  const task = await getRuntimeTask(id, signal)
  signal.throwIfAborted()
  assertVideoRequest(draft)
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
export function taskVideoJob(task: TaskRecord): VideoJob {
  const input = task.input, metadata = task.metadata
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(task.status)
  const unknown = task.recoveryState !== 'normal'
  const needsReview = unknown || task.resultState === 'unavailable' || terminal && !task.upstreamSettled
  const elapsed = Math.max(0, Math.floor(((terminal ? task.updatedAt : Date.now()) - task.createdAt) / 1000))
  return { id: task.taskId, status: task.status === 'submitting' ? 'queued' : task.status, provider: task.provider === 'native' ? 'native' : 'comfy',
    progress: videoTaskProgress(task), upstreamSettled: task.upstreamSettled, unknown, needsReview, estimatedSeconds: number(metadata.estimatedSeconds), elapsedSeconds: terminal ? Math.max(0, number(metadata.elapsedSeconds, elapsed)) : elapsed,
    modelId: text(input.modelId), prompt: text(input.originalPrompt || input.prompt), width: number(input.width), height: number(input.height), duration: number(input.duration), fps: number(input.fps), seed: number(input.seed),
    createdAt: task.createdAt, resultAvailable: task.resultRefs.some(ref => ref.index === 0),
    resultUrl: task.resultRefs.some(ref => ref.index === 0) ? runtimeResultPath(task) : null,
    execution: videoJobExecution(task.provider, task.status, metadata),
    error: needsReview || task.status === 'failed' ? taskMessage(task) : null, code: task.errorCode }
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
  const entries = (Array.isArray(task.checkpoint?.shots) ? task.checkpoint.shots : input.shots || []) as unknown[]
  const shots = entries.map((value, position): VideoBatchShot => {
    const item = record(value), shot = record(item.input)
    const result = task.resultRefs.some(ref => ref.index === position)
    return { index: position + 1, status: result ? 'succeeded' : (text(item.status) || 'pending') as VideoBatchShot['status'],
      execution: videoJobExecution(task.provider, result ? 'succeeded' : text(item.status), item),
      prompt: text(shot.originalPrompt || shot.prompt), dialogue: text(shot.dialogue) || null,
      shotSize: (text(shot.shotSize) || null) as VideoBatchShot['shotSize'], camera: text(shot.camera) as VideoDefaults['camera'], motion: text(shot.motion) as VideoDefaults['motion'],
      duration: number(shot.duration), seed: number(shot.seed), attempts: number(item.attempts),
      error: item.errorCode ? '镜头需要核对，可在任务中心查看。' : null, code: text(item.errorCode) || null,
      resultAvailable: result, resultUrl: result ? runtimeResultPath(task, position) : null }
  })
  const concatAvailable = task.resultRefs.some(ref => ref.index === shots.length)
  const rawConcatStage = task.checkpoint?.concatStage
  const concatStage = rawConcatStage === 'none' || rawConcatStage === 'processing' || rawConcatStage === 'available'
    ? rawConcatStage : undefined
  const unknown = task.recoveryState !== 'normal'
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(task.status)
  const needsReview = unknown || task.resultState === 'unavailable' || terminal && !task.upstreamSettled
  return { id: task.taskId, retrySource: videoRetrySource(task), upstreamSettled: task.upstreamSettled, unknown, needsReview, status: task.status === 'succeeded' ? 'done' : task.status === 'cancelled' ? 'cancelled' : task.recoveryState !== 'normal' || task.status === 'failed' ? 'paused' : 'running',
    modelId: text(input.modelId), aspectRatio: text(input.aspectRatio) as VideoBatch['aspectRatio'], quality: text(input.quality) as VideoQuality,
    steps: input.steps === 2 || input.steps === 4 ? input.steps : 8, linkLastFrame: input.linkLastFrame === true,
    progress: { total: shots.length, succeeded: shots.filter(shot => shot.status === 'succeeded').length, failed: shots.filter(shot => shot.status === 'failed').length },
    createdAt: task.createdAt, shots, concatStage, concatAvailable, concatUrl: concatAvailable ? runtimeResultPath(task, shots.length) : null }
}
/** Prepare a selected-shot retry without admitting work; its caller saves a fresh request first. */
export async function prepareRuntimeVideoRetry(id: string, indices: number[], signal?: AbortSignal): Promise<{ input: Record<string, unknown>; context: Record<string, unknown> }> {
  const task = await getRuntimeTask(id, signal)
  signal?.throwIfAborted()
  assertRuntimeTaskSession(task)
  if (task.kind !== 'batch' || !task.upstreamSettled || task.recoveryState !== 'normal')
    throw new Error('原分镜尚未确认结束，请先在任务中心核对。')
  const entries = task.checkpoint?.shots as Array<{ input: Record<string, unknown>; status: string }> | undefined
  if (!indices.length || new Set(indices).size !== indices.length || indices.some(index => !Number.isSafeInteger(index) || index < 1 || !entries?.[index - 1]))
    throw new Error('重抽镜头编号无效，请重新读取原分镜。')
  const shots = indices.map(index => {
    const source = entries![index - 1]
    if (!['failed', 'cancelled'].includes(source.status)) throw new Error('仅能重新生成已确认失败或取消的镜头。')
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
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('原重抽来源无效，已保留请求身份')
  const source = value as Partial<RetrySource>
  if (draft.kind !== 'batch' || typeof source.batchId !== 'string' || !source.batchId
    || !Array.isArray(source.indices) || !source.indices.length || new Set(source.indices).size !== source.indices.length
    || source.indices.some(index => !Number.isSafeInteger(index) || index < 1)) throw new Error('原重抽镜头编号无效，已保留请求身份')
  return { batchId: source.batchId, indices: [...source.indices] }
}
function assertVideoRequest(draft: TaskRequestDraft) {
  assertRequestOwner(draft, hasRuntimeTasks())
  if (draft.kind !== 'video' && draft.kind !== 'batch') throw new Error('原请求不是视频任务，已停止操作')
}
function checkResult(draft: TaskRequestDraft, result: VideoRequestResult): VideoRequestResult {
  assertVideoRequest(draft)
  if (draft.taskId && draft.taskId !== result.id)
    throw new ApiClientError('视频接收编号与原请求不符，请核对原任务。', { kind: 'invalid-response' })
  return result
}
function runtimeResult(draft: TaskRequestDraft, task: TaskRecord): VideoRequestResult {
  if (task.requestKey !== draft.key || task.kind !== draft.kind) throw new Error('视频接收记录与原请求不符')
  const source = retrySource(draft)
  if (source) {
    const context = task.metadata.context as Record<string, unknown> | undefined
    if (context?.retriedTaskId !== source.batchId || JSON.stringify(context.stepIndices) !== JSON.stringify(source.indices.map(index => index - 1)))
      throw new Error('重抽接收记录与原镜头不符，请在任务中心核对')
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
    body: source ? { indices: source.indices } : draft.input,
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
  if (!task) throw new Error('原视频接收状态尚未确认，请再次查询原请求；不会重新提交。')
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
