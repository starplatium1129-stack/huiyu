import { isRecord as object } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime.ts'
import { ApiClientError, type ApiResponseObject, apiClient } from './client.ts'
import { generationTask } from '../utils/generationTask.ts'
import type {
  GenerationJob, GenerationJobEnvelope, GenerationStatus, InterrogateAssistProvider,
} from '../types/generation.ts'
import type { Live2DStatusResponse, SDStatusResponse } from '../types/api.ts'
import { interrogateRecord } from '../application/artwork/interrogateLayout.ts'

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const text = (v: unknown): v is string => typeof v === 'string'
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(text)
const optional = (v: unknown, check: (v: unknown) => boolean, nullable = false) =>
  v === undefined || (nullable && v === null) || check(v)

/** Wire status is an open string; generationTask owns known stages and the explicit unknown state. */
function isJob(v: unknown): v is GenerationJob {
  if (!object(v)) return false
  return text(v.id) && v.id.trim().length > 0 && text(v.status) && v.status.trim().length > 0
    && (v.provider === 'comfy' || v.provider === 'webui')
    && optional(v.progress, n => finite(n) && n >= 0 && n <= 1, true)
    && optional(v.elapsedSeconds, n => finite(n) && n >= 0)
    && optional(v.seed, finite, true)
    && optional(v.resultAvailable, n => typeof n === 'boolean')
    && ['progressText', 'currentNode', 'resultUrl', 'error', 'code'].every(key => optional(v[key], text, true))
    && optional(v.metadata, m => object(m) && optional(m.seed, finite) && optional(m.provider, text))
}

function decodeGenerationJobEnvelope(value: unknown): GenerationJobEnvelope {
  const rawJob = object(value) && object(value.job) ? value.job : null
  // The current Comfy serializer permits numeric upstream error codes.
  const job = rawJob ? { ...rawJob, code: finite(rawJob.code) ? String(rawJob.code) : rawJob.code } : null
  if (!object(value) || value.ok !== true || !isJob(job)) {
    throw new ApiClientError(tApiRuntime('genJobContractInvalid'), { kind: 'invalid-response' })
  }
  const task = generationTask(job.status, job.progress)
  return { ok: true, job: { ...job, progress: task.progress === null ? null : task.progress / 100 } }
}

function isGenerationStatus(v: ApiResponseObject): v is ApiResponseObject & GenerationStatus {
  const capabilities = v.capabilities
  return v.ok === true && typeof v.online === 'boolean'
    && (v.provider === null || v.provider === 'comfy' || v.provider === 'webui')
    && typeof v.webuiOnline === 'boolean' && typeof v.comfyFallbackOnline === 'boolean'
    && text(v.checkpoint) && strings(v.samplers) && strings(v.schedulers) && strings(v.models)
    && Array.isArray(v.loras) && v.loras.every(l => object(l) && text(l.id) && text(l.character) && typeof l.available === 'boolean')
    && finite(v.pending) && Number.isInteger(v.pending) && v.pending >= 0
    && finite(v.maxPending) && Number.isInteger(v.maxPending) && v.maxPending > 0
    && optional(v.webuiPending, n => finite(n) && Number.isInteger(n) && n >= 0)
    && optional(v.comfyPending, n => finite(n) && Number.isInteger(n) && n >= 0)
    && object(capabilities) && ['basic', 'hires', 'faceDetailer'].every(key => typeof capabilities[key] === 'boolean')
    && strings(capabilities.hiresUpscalers)
}

/**
 * /api/generation/* 统一客户端 —— 出图引擎网关（Comfy / WebUI 任务路由）。
 * 二进制结果（/jobs/:id/result）不属于 JSON 信封契约，仍由调用方直接 fetch。
 */

const GENERATION_API_TIMEOUTS = {
  status: 15_000,
  job: 15_000,
  delete: 10_000,
} as const

export type { GenerationJobEnvelope } from '../types/generation.ts';

interface GenerationCallOptions {
  signal?: AbortSignal
}

interface GenerationApi {
  getStatus(options?: GenerationCallOptions): Promise<GenerationStatus>
  getJob(id: string, options?: GenerationCallOptions): Promise<GenerationJobEnvelope>
  deleteJob(id: string, options?: GenerationCallOptions): Promise<GenerationJobEnvelope>
}

export const generationApi: GenerationApi = {
  getStatus(options = {}) {
    return apiClient.request<GenerationStatus>('/api/generation/status', {
      cache: 'no-store',
      signal: options.signal,
      timeoutMs: GENERATION_API_TIMEOUTS.status,
      validate: isGenerationStatus,
    })
  },
  getJob(id, options = {}) {
    return apiClient.request<ApiResponseObject>(
      `/api/generation/jobs/${encodeURIComponent(id)}`,
      { cache: 'no-store', signal: options.signal, timeoutMs: GENERATION_API_TIMEOUTS.job },
    ).then(decodeGenerationJobEnvelope)
  },
  deleteJob(id, options = {}) {
    return apiClient.request<ApiResponseObject>(
      `/api/generation/jobs/${encodeURIComponent(id)}`,
      { method: 'DELETE', cache: 'no-store', signal: options.signal, timeoutMs: GENERATION_API_TIMEOUTS.delete },
    ).then(decodeGenerationJobEnvelope)
  },
}

const MEDIA_STATUS_API_TIMEOUT = 10_000

interface MediaStatusCallOptions { signal?: AbortSignal }

function isLive2DStatus(value: ApiResponseObject): boolean {
  return object(value.models)
}

function isSDStatus(value: ApiResponseObject): boolean {
  return typeof value.online === 'boolean' && Array.isArray(value.models)
    && Array.isArray(value.samplers) && Array.isArray(value.schedulers) && Array.isArray(value.upscalers)
}

interface MediaStatusApi {
  getLive2DStatus(options?: MediaStatusCallOptions): Promise<Live2DStatusResponse>
  getSDStatus(options?: MediaStatusCallOptions): Promise<SDStatusResponse>
}

export const mediaStatusApi: MediaStatusApi = {
  getLive2DStatus(options = {}) {
    return apiClient.request<Live2DStatusResponse>('/api/live2d-status', {
      cache: 'no-store', signal: options.signal, timeoutMs: MEDIA_STATUS_API_TIMEOUT,
      validate: isLive2DStatus,
    })
  },
  getSDStatus(options = {}) {
    return apiClient.request<SDStatusResponse>('/api/sd-status', {
      cache: 'no-store', signal: options.signal, timeoutMs: MEDIA_STATUS_API_TIMEOUT,
      validate: isSDStatus,
    })
  },
}

type InterrogateAssistStatus =
  | { available: true; provider: InterrogateAssistProvider; model: string; label: string }
  | { available: false; provider: null; model: null; label: null }

export interface InterrogateReadiness {
  state: 'idle' | 'checking' | 'ready' | 'missing' | 'unknown'
  message: string
  assist?: InterrogateAssistStatus
}

function decodeAssist(value: unknown): InterrogateAssistStatus | undefined {
  const assist = interrogateRecord(value)
  if (assist?.available === true && (assist.provider === 'chatgpt' || assist.provider === 'api')
    && typeof assist.model === 'string' && typeof assist.label === 'string') {
    return { available: true, provider: assist.provider, model: assist.model, label: assist.label }
  }
  if (assist?.available === false) return { available: false, provider: null, model: null, label: null }
}

/** The status endpoint inspects local files; it does not load PixAI or validate the GPU. */
function decodeInterrogateReadiness(value: unknown, followRoom: boolean): InterrogateReadiness {
  const envelope = interrogateRecord(value), pixai = interrogateRecord(envelope?.pixai)
  if (envelope?.ok !== true || envelope.local !== true || envelope.defaultEngine !== 'pixai'
    || pixai?.engine !== 'pixai' || pixai.model !== 'pixai-tagger-v1.0'
    || ['available', 'modelPresent', 'dependencyPresent'].some(key => typeof pixai[key] !== 'boolean')
    || (pixai.reason !== null && typeof pixai.reason !== 'string')) {
    throw new Error(tApiRuntime('interrogateStatusInvalid'))
  }
  const assist = !followRoom || envelope.assistPolicy === 'room' ? decodeAssist(envelope.assist) : undefined
  if (pixai.available === true && pixai.modelPresent === true && pixai.dependencyPresent === true) {
    return { state: 'ready', message: tApiRuntime('interrogateModelFound'), assist }
  }
  return { state: 'missing', message: pixai.modelPresent === false ? tApiRuntime('interrogateModelMissing')
    : pixai.dependencyPresent === false ? tApiRuntime('interrogateDepsMissing') : tApiRuntime('interrogateUnavailableRecheck'),
    assist }
}

export async function readInterrogateReadiness(signal: AbortSignal, followRoom = false): Promise<InterrogateReadiness> {
  const headers = followRoom ? await (await import('./interrogateChatSettings')).interrogateRoomHeaders(signal, false) : undefined
  return decodeInterrogateReadiness(await apiClient.request(followRoom ? '/api/interrogate/status?assistPolicy=room' : '/api/interrogate/status', {
    cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 8000, signal, headers, redirect: 'error',
  }), followRoom)
}
