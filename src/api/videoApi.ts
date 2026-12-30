import { isVideoUploadReply, isVideoPromptPreviewReply, type VideoUploadReply } from '../../types/runtime-http.generated'
import { apiClient } from './client'
import { tApiVideo } from '../i18n/apiVideo'
import type { VideoPromptPreview, VideoPromptPreviewRequest } from '../../types/videoPrompt'
import { validVideoDriverName } from '@/application/studio/videoInputs'
import type { DrivingInput } from '@/types/generation'
export type { DrivingInput, VideoDriver } from '@/types/generation'
import { isRuntimeTaskId, cancelRuntimeTask, actOnRuntimeTask } from './runtimeTasks'
import {
  taskVideoJob, readRuntimeVideoJob, taskVideoBatch, readRuntimeVideoBatch, videoBatchResponse, videoJobResponse,
  isVideoStatusEnvelope, isVideoStoryboard,
} from './videoRequests'

import { readVideoModels } from '../application/studio/videoModels'
import type { VideoModelStatus, VideoDefaults, VideoQuality, VideoAttention, H3Steps } from '../types/videoModels'
export { REFERENCE_VIDEO_MODEL, WAN_A14B_VIDEO_MODEL } from '../application/studio/videoModels'
export type { VideoMode, VideoDefaults, VideoModelStatus, VideoAttention, VideoQuality, H3Steps, H3StepChoice, WanResolution } from '../types/videoModels'
export const WAN_720_MAX_SECONDS = 3
export const wan720DurationLimit = () => tApiVideo('wan720DurationLimit')
type VideoJobStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled'
export type H3Decoder = 'dwd' | 'lightvae' | 'original'

export interface VideoQualityOption {
  id: VideoQuality
  label: string
  summary: string
  sizes: Record<string, string>
}

export interface VideoStatusResponse {
  ok: true
  provider?: 'comfy' | 'native'
  online: boolean
  pending: number
  maxPending: number
  models: VideoModelStatus[]
  incompatibleModelCount?: number
  qualities: VideoQualityOption[]
  defaults: VideoDefaults
  /** T8 双时钟加速路径状态（降级时前端应展示提示）。 */
  t8: {
    available: boolean
    reason: string
  }
}

export interface VideoJob {
  id: string
  status: VideoJobStatus
  provider: 'comfy' | 'native'
  progress: number | null
  upstreamSettled: boolean
  unknown: boolean
  /** Recovery requires checking the original task rather than fresh generation. */
  needsReview?: boolean
  /** Runtime receipt: removed from the inbox, not a missing provider response. */
  resultDiscarded?: boolean
  /** 预估总时长（秒）；0 表示尚无实测估算。 */
  estimatedSeconds: number
  /** 已运行秒数，仅用于展示耗时。 */
  elapsedSeconds: number
  modelId: string
  prompt: string
  width: number
  height: number
  duration: number
  fps: number
  seed: number
  createdAt: number
  resultAvailable: boolean
  resultUrl: string | null
  execution?: { device: string; attention: string[]; encoder: string; decoder?: string; dwdDecodeMs?: number }
  error: string | null
  code: string | null
}

interface VideoJobResponse {
  ok: true
  job: VideoJob
}

export type VideoImageUploadResponse = VideoUploadReply

export function fetchVideoStatus(signal?: AbortSignal, modelId?: string): Promise<VideoStatusResponse> {
  const query = modelId ? '?' + new URLSearchParams({ modelId }).toString() : ''
  return apiClient.request<Omit<VideoStatusResponse, 'models' | 'incompatibleModelCount'> & { models: unknown[] }>('/api/video/status' + query, {
    cache: 'no-store',
    signal,
    timeoutMs: 8_000,
    validate: isVideoStatusEnvelope,
  }).then(status => ({ ...status, ...readVideoModels(status.models) }))
}

export function previewVideoPrompt(body: VideoPromptPreviewRequest, signal: AbortSignal): Promise<VideoPromptPreview> {
  return apiClient.request<VideoPromptPreview>('/api/video/prompt/preview', {
    method: 'POST', body, signal, timeoutMs: 8_000,
    validate: value => isVideoPromptPreviewReply(value) && !!value.prompt.trim(),
  })
}

/** 首帧/尾帧/参考图经 runtime 校验写入受控输入目录；kind:'reference' 使用独立前缀。
 * 同一 owner 的相同内容可复用受控名。草稿恢复依据耐久原图，而非此上传回执。 */
export function uploadVideoImage(data: Blob, kind?: 'reference' | 'studio-frame', signal?: AbortSignal): Promise<VideoImageUploadResponse> {
  return apiClient.request<VideoImageUploadResponse>(`/api/video/images/raw${kind ? '?kind=' + kind : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: data,
    signal,
    timeoutMs: 60_000,
    validate: isVideoUploadReply,
  })
}

export function uploadVideoDriver(file: File, kind: DrivingInput, signal: AbortSignal) {
  return apiClient.request<VideoImageUploadResponse>(`/api/video/drivers/${kind}`, {
    method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' }, signal, timeoutMs: 60_000,
    validate: value => isVideoUploadReply(value) && validVideoDriverName(kind, value.name)
      && value.bytes === file.size,
  })
}
export function uploadStudioDialogueAudio(blob: Blob, signal: AbortSignal) {
  return apiClient.request<VideoImageUploadResponse & { audioFrames: number }>('/api/video/drivers/studio-audio', {
    method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' }, signal, timeoutMs: 60_000,
    validate: value => isVideoUploadReply(value) && validVideoDriverName('audio', value.name)
      && value.bytes === blob.size && typeof value.audioFrames === 'number' && Number.isInteger(value.audioFrames)
      && value.audioFrames >= 1 && value.audioFrames <= 375,
  })
}

/** Reuse an owned durable task result without sending its image bytes back. */
export function importVideoImage(taskId: string, alias: string, index = 0, signal?: AbortSignal): Promise<VideoImageUploadResponse> {
  return importVideoMedia({ taskId, alias, index }, signal)
}

/** Import an already-authorized workspace alias; failures must not fall back to uploading. */
export function importWorkspaceVideoImage(alias: string, signal?: AbortSignal): Promise<VideoImageUploadResponse> {
  return importVideoMedia({ source: 'workspace', alias }, signal)
}

function importVideoMedia(body: { taskId: string; alias: string; index: number } | { source: 'workspace'; alias: string }, signal?: AbortSignal): Promise<VideoImageUploadResponse> {
  return apiClient.request<VideoImageUploadResponse>('/api/workspace/video-images', {
    method: 'POST',
    body,
    signal,
    timeoutMs: 60_000,
    validate: isVideoUploadReply,
  })
}

export function fetchVideoJob(id: string, signal?: AbortSignal): Promise<VideoJobResponse> {
  if (isRuntimeTaskId(id)) return readRuntimeVideoJob(id, signal).then(job => ({ ok: true, job }))
  return apiClient.request<VideoJobResponse>(`/api/video/jobs/${encodeURIComponent(id)}`, {
    cache: 'no-store',
    signal,
    timeoutMs: 12_000,
  }).then(value => videoJobResponse(value, id))
}

export function cancelVideoJob(id: string, signal?: AbortSignal): Promise<VideoJobResponse> {
  if (isRuntimeTaskId(id)) return cancelRuntimeTask(id, signal).then(task => { if (!task) throw new Error(tApiVideo('taskNotFound')); return { ok: true, job: taskVideoJob(task) } })
  return apiClient.request<VideoJobResponse>(`/api/video/jobs/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
    timeoutMs: 15_000,
  }).then(value => videoJobResponse(value, id))
}

// ── 分镜批量（P5 批量生成 / P6 尾帧衔接 / P8 拼接成片）──────────────────────
type VideoShotStatus = 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
type VideoBatchStatus = 'running' | 'paused' | 'done' | 'cancelled'
export type VideoShotSize = 'wide' | 'medium' | 'closeup'

export interface VideoBatchShot {
  index: number
  status: VideoShotStatus
  execution?: VideoJob['execution']
  prompt: string
  dialogue: string | null
  shotSize: VideoShotSize | null
  camera: VideoDefaults['camera']
  motion: VideoDefaults['motion']
  duration: number
  seed: number
  attempts: number
  error: string | null
  code: string | null
  resultAvailable: boolean
  resultUrl: string | null
}

export interface VideoBatch {
  /** A selected-shot retry stays independent of source results and concatenation. */
  retrySource?: { batchId: string; stepIndices: number[] }
  upstreamSettled: boolean
  unknown: boolean
  needsReview?: boolean
  /** Runtime receipt: removed from the inbox, not a missing provider response. */
  resultDiscarded?: boolean
  id: string
  status: VideoBatchStatus
  modelId: string
  aspectRatio: 'landscape' | 'portrait' | 'square'
  quality: VideoQuality
  steps: H3Steps
  linkLastFrame: boolean
  progress: { total: number; succeeded: number; failed: number }
  createdAt: number
  shots: VideoBatchShot[]
  concatStage?: 'none' | 'processing' | 'available'
  concatAvailable: boolean
  concatUrl: string | null
}

interface CreateVideoBatchShotInput {
  prompt: string
  dialogue?: string
  shotSize?: VideoShotSize
  camera?: VideoDefaults['camera']
  motion?: VideoDefaults['motion']
  /** 分镜时长，缺省 5 秒（H3 训练区间下限，剧情片推荐档）。 */
  duration?: VideoDefaults['duration']
  seed?: number
  /** 首帧图：POST /api/video/images/raw 返回的受控文件名。 */
  image?: string
  lastFrame?: string
  /** 参考图（Ref2VA 角色卡）：受控文件名数组，≤9 张，仅 H3；prompt 用 <Picture N> 引用。 */
  references?: string[]
}

export interface CreateVideoBatchInput {
  modelId: string
  /** 整批统一画幅：拼接成片要求分辨率一致。 */
  aspectRatio: 'landscape' | 'portrait' | 'square'
  quality?: VideoQuality
  steps?: H3Steps
  h3Decoder?: H3Decoder
  videoAttention?: VideoAttention
  /** 自动用上一镜尾帧衔接下一镜（FL2VA / I2VA 续接），默认开启。 */
  linkLastFrame?: boolean
  shots: CreateVideoBatchShotInput[]
}

/** 场景蓝图一键剧本（2026-08-23）：服务端确定性四镜（起承转合）派生结果。 */
interface VideoStoryboardShot {
  prompt: string
  dialogue: string | null
  shotSize: VideoShotSize
  camera: VideoDefaults['camera']
  motion: VideoDefaults['motion']
  duration: number
  /** 首帧出图提示词（蓝图英文散文 + 镜头构图句）；蓝图无散文素材时为 null。 */
  firstFramePrompt: string | null
}

export interface VideoStoryboard {
  title: string
  blueprintId: string
  characterId: string
  beats: string[]
  shots: VideoStoryboardShot[]
}

export function createVideoStoryboard(
  blueprintId: string,
  intent?: string,
  signal?: AbortSignal,
): Promise<{ ok: true; storyboard: VideoStoryboard }> {
  return apiClient.request<{ ok: true; storyboard: VideoStoryboard }>('/api/video/storyboard', {
    method: 'POST',
    body: intent ? { blueprintId, intent } : { blueprintId },
    signal,
    timeoutMs: 15_000,
    validate: (value: Record<string, unknown>) => value.ok === true && isVideoStoryboard(value.storyboard),
  })
}

interface VideoBatchResponse {
  ok: true
  batch: VideoBatch
}

export function fetchVideoBatch(id: string, signal?: AbortSignal): Promise<VideoBatchResponse> {
  if (isRuntimeTaskId(id)) return readRuntimeVideoBatch(id, signal).then(batch => ({ ok: true, batch }))
  return apiClient.request<VideoBatchResponse>(`/api/video/batches/${encodeURIComponent(id)}`, {
    cache: 'no-store',
    signal,
    timeoutMs: 12_000,
  }).then(value => videoBatchResponse(value, id))
}

export function cancelVideoBatch(id: string, signal?: AbortSignal): Promise<VideoBatchResponse> {
  if (isRuntimeTaskId(id)) return cancelRuntimeTask(id, signal).then(task => { if (!task) throw new Error(tApiVideo('taskNotFound')); return { ok: true, batch: taskVideoBatch(task) } })
  return apiClient.request<VideoBatchResponse>(`/api/video/batches/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal,
    timeoutMs: 15_000,
  }).then(value => videoBatchResponse(value, id))
}

export function concatVideoBatch(id: string, signal?: AbortSignal): Promise<VideoBatchResponse> {
  if (isRuntimeTaskId(id)) return actOnRuntimeTask(id, 'concat', signal).then(task => ({ ok: true, batch: taskVideoBatch(task) }))
  return apiClient.request<VideoBatchResponse>(
    `/api/video/batches/${encodeURIComponent(id)}/concat`,
    {
      method: 'POST',
      signal,
      timeoutMs: 60_000,
    },
  ).then(value => videoBatchResponse(value, id))
}

export interface VideoSeedVr2UpscaleResponse {
  ok: true
  resultUrl: string
  outputPath: string
  elapsedMs: number
}

export function upscaleVideoJobWithSeedVr2(
  jobId: string,
  options: { scale?: 2 | 4; windowSize?: number; fps?: number } = {},
  signal?: AbortSignal,
): Promise<VideoSeedVr2UpscaleResponse> {
  return apiClient.request<VideoSeedVr2UpscaleResponse>(
    `/api/video/jobs/${encodeURIComponent(jobId)}/upscale`,
    {
      method: 'POST',
      body: {
        scale: options.scale ?? 2,
        windowSize: options.windowSize ?? 1,
        fps: options.fps ?? 24,
      },
      signal,
      timeoutMs: 600_000,
    },
  )
}

export interface SeedVr2ArtifactCapabilities {
  installed: boolean
  vaeInstalled: boolean
  resourceId: string
  vaeResourceId: string
}

export async function fetchSeedVr2Capabilities(signal?: AbortSignal): Promise<SeedVr2ArtifactCapabilities | null> {
  try {
    const res = await apiClient.request<{
      ok?: boolean
      artifacts?: { seedvr2_7b_int8?: SeedVr2ArtifactCapabilities }
    }>('/api/sd/capabilities', { cache: 'no-store', signal, timeoutMs: 8_000 })
    return res.artifacts?.seedvr2_7b_int8 ?? null
  } catch {
    return null
  }
}
