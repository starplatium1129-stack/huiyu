import { IRODORI_ENGINE, IRODORI_REQUEST_TIMEOUT_MS } from '../application/voice/enginePolicy.ts'
import { tApiRuntime } from '../i18n/apiRuntime.ts'
import { isRecord as isObject } from '../utils/dataRecords.ts'
import type { TranslateRequest, TtsRequest, VoiceBinding, VoicePrepareRequest } from '../../types/voice.ts'
import { ApiClientError, apiClient, type ApiResponseObject } from './client.ts'
import { readVoiceMedia } from '../utils/voiceMedia.ts'
import { runtimeFetch } from '../platform/runtimeUrl.ts'
import type {
  TranslateResult,
  TtsApiPatch,
  TtsStatus,
  VoiceApiTestResult,
  VoicePackImportResult,
  VoicePrepareResult,
  VoiceSetupStatus,
} from '../types/api.ts'

const VOICE_API_TIMEOUTS = {
  status: 10_000,
  prepare: 200_000,
  translate: 125_000,
  synthesize: 240_000,
} as const

interface VoiceCallOptions { signal?: AbortSignal }
type VoicePreparePayload = VoicePrepareRequest & Required<Pick<VoicePrepareRequest, 'voice' | 'translation'>>
export type VoiceSynthesisPayload = VoiceBinding & Required<Omit<TtsRequest, keyof VoiceBinding>> & { consistency: 'locked' }
interface VoiceAudioResult { blob: Blob; extension: string; queueWaitMs: number }

/** TTS returns audio, while the shared JSON client handles status and translation. */
async function synthesizeVoice(payload: VoiceSynthesisPayload, options: VoiceCallOptions): Promise<VoiceAudioResult> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (options.signal?.aborted) throw new ApiClientError(tApiRuntime('voiceRequestCancelled'), { kind: 'aborted' })
  options.signal?.addEventListener('abort', abort, { once: true })
  let timedOut = false
  const timeout = payload.expectedEngineId === IRODORI_ENGINE ? IRODORI_REQUEST_TIMEOUT_MS : VOICE_API_TIMEOUTS.synthesize
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeout)
  try {
    const response = await runtimeFetch('/api/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal,
    })
    if (!response.ok) {
      const body = await response.json().catch(() => null) as unknown
      const error = isObject(body) ? body : {}
      const detail = typeof error.detail === 'string' ? error.detail : ''
      const message = response.status === 502 && /ECONNREFUSED|9880/.test(detail)
        ? tApiRuntime('voiceServiceStopped')
        : [typeof error.error === 'string' ? error.error : '', detail].filter(Boolean).join('：') || tApiRuntime('voiceGenFailedStatus', { status: response.status })
      throw new ApiClientError(message, {
        kind: 'http', status: response.status, detail, responseBody: error,
        code: typeof error.code === 'string' ? error.code : undefined,
      })
    }
    const blob = await response.blob()
    if (!blob.size) throw new ApiClientError(tApiRuntime('voiceEmptyAudio'), { kind: 'invalid-response', status: response.status })
    const media = await readVoiceMedia(blob)
    controller.signal.throwIfAborted()
    if (!media) throw new ApiClientError(tApiRuntime('voiceNoAudio'), { kind: 'invalid-response', status: response.status })
    const wait = Number(response.headers.get('X-Voice-Queue-Wait'))
    return { ...media, queueWaitMs: Number.isFinite(wait) && wait > 0 ? wait : 0 }
  } catch (error) {
    if (timedOut) throw new ApiClientError(tApiRuntime('voiceGenTimeout'), { kind: 'timeout' })
    if (options.signal?.aborted) throw new ApiClientError(tApiRuntime('voiceRequestCancelled'), { kind: 'aborted' })
    if (error instanceof ApiClientError) throw error
    throw new ApiClientError(tApiRuntime('voiceConnectFailed'), { kind: 'network', detail: error instanceof Error ? error.message : String(error) })
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}

function isTtsStatus(value: ApiResponseObject): boolean {
  return typeof value.online === 'boolean' && isObject(value.voices)
    && (value.available === undefined || typeof value.available === 'boolean')
    && (value.voiceRevision === undefined || (typeof value.voiceRevision === 'string' && !!value.voiceRevision.trim()))
    && Object.values(value.voices).every(item => typeof item === 'boolean')
}

function isPrepare(value: ApiResponseObject): boolean {
  return value.ok === true && typeof value.voice === 'string' && typeof value.translation === 'boolean'
    && (value.prepared === undefined || typeof value.prepared === 'boolean')
    && (value.engineId === undefined || typeof value.engineId === 'string')
}

function isTranslation(value: ApiResponseObject): boolean {
  return typeof value.translation === 'string'
}

interface VoiceApi {
  getStatus(options?: VoiceCallOptions): Promise<TtsStatus>
  prepare(payload: VoicePreparePayload, options?: VoiceCallOptions): Promise<VoicePrepareResult>
  translate(payload: string | TranslateRequest, options?: VoiceCallOptions): Promise<TranslateResult>
  synthesize(payload: VoiceSynthesisPayload, options?: VoiceCallOptions): Promise<VoiceAudioResult>
  getSetupStatus(options?: VoiceCallOptions): Promise<VoiceSetupStatus>
  importPack(payload: {
    folderPath: string; characterId?: string; displayName?: string; catalogId?: string; apply?: boolean
    expectedPreviewId?: string; promptOverrides?: Record<string, string>
  }, options?: VoiceCallOptions): Promise<VoicePackImportResult>
  removeProfile(id: string, options?: VoiceCallOptions): Promise<{ ok: true; removed: boolean }>
  testApi(payload: Partial<TtsApiPatch> & { voice?: string; text?: string }, options?: VoiceCallOptions): Promise<VoiceApiTestResult>
}

export const voiceApi: VoiceApi = {
  getStatus(options = {}) {
    return apiClient.request<TtsStatus>('/api/tts-status?scope=room', {
      cache: 'no-store', signal: options.signal, timeoutMs: VOICE_API_TIMEOUTS.status,
      validate: isTtsStatus,
    })
  },
  prepare(payload, options = {}) {
    return apiClient.request<VoicePrepareResult>('/api/voice/prepare', {
      method: 'POST', cache: 'no-store', body: payload, signal: options.signal,
      timeoutMs: payload.expectedEngineId === IRODORI_ENGINE ? IRODORI_REQUEST_TIMEOUT_MS : VOICE_API_TIMEOUTS.prepare, validate: isPrepare,
    })
  },
  translate(payload, options = {}) {
    const body: TranslateRequest = typeof payload === 'string' ? { text: payload } : payload
    return apiClient.request<TranslateResult>('/api/translate', {
      method: 'POST', cache: 'no-store', body, signal: options.signal,
      timeoutMs: VOICE_API_TIMEOUTS.translate, validate: isTranslation,
    })
  },
  synthesize(payload, options = {}) {
    return synthesizeVoice(payload, options)
  },
  getSetupStatus(options = {}) {
    return apiClient.request<VoiceSetupStatus>('/api/voice/setup-status', {
      cache: 'no-store', cachePolicy: 'bypass', signal: options.signal, timeoutMs: VOICE_API_TIMEOUTS.status,
      validate: value => value.ok === true && typeof value.workspacePath === 'string' && isObject(value.checks),
    })
  },
  importPack(payload, options = {}) {
    return apiClient.request<VoicePackImportResult>('/api/voice/import-pack', {
      method: 'POST', cache: 'no-store', body: payload, signal: options.signal,
      timeoutMs: VOICE_API_TIMEOUTS.status,
      validate: value => value.ok === true && isObject(value.voices)
        && (value.previewId === undefined || (typeof value.previewId === 'string' && value.previewId.length > 0)),
    })
  },
  removeProfile(id, options = {}) {
    return apiClient.request<{ ok: true; removed: boolean }>(`/api/voice/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE', cache: 'no-store', signal: options.signal,
      timeoutMs: VOICE_API_TIMEOUTS.status,
      validate: value => value.ok === true && typeof value.removed === 'boolean',
    })
  },
  testApi(payload, options = {}) {
    return apiClient.request<VoiceApiTestResult>('/api/voice/test-api', {
      method: 'POST', cache: 'no-store', body: payload, signal: options.signal,
      timeoutMs: 30_000,
      validate: value => value.ok === true && typeof value.audioBase64 === 'string',
    })
  },
}
