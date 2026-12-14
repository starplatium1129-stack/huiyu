import { isRecord as isObject } from '../utils/dataRecords.ts'
import { ApiClientError, apiClient, isApiSuccess, type ApiResponseObject } from './client.ts'
import type {
  ControlActionResult,
  ControlConfigPayload,
  ControlConfigResult,
  ControlDiagnostics,
  ControlLogs,
  ControlPreferenceResult,
  ControlShareLinkResult,
  ControlStatus,
} from '../types/api.ts'

const CONTROL_API_TIMEOUTS = {
  quick: 10_000,
  action: 30_000,
} as const

export type ControlService = 'voice' | 'webui' | 'comfy' | 'ollama' | 'llama'
export type ControlServiceAction = 'start' | 'stop' | 'unload'

interface ControlCallOptions {
  signal?: AbortSignal
}

interface ControlStatusOptions extends ControlCallOptions {
  fresh?: boolean
}

interface ControlApi {
  getStatus(options?: ControlStatusOptions): Promise<ControlStatus>
  getShareLink(options?: ControlCallOptions): Promise<ControlShareLinkResult>
  getLogs(since: number, options?: ControlCallOptions): Promise<ControlLogs>
  saveConfig(payload: ControlConfigPayload, options?: ControlCallOptions): Promise<ControlConfigResult>
  savedVoiceProfiles(options?: ControlCallOptions): Promise<{ voices: ControlStatus['voices'] }>
  existingVoiceProfiles(options?: ControlCallOptions): Promise<{ voices: ControlStatus['voices'] }>
  savePreference(autoStartVoice: boolean, options?: ControlCallOptions): Promise<ControlPreferenceResult>
  serviceAction(service: ControlService, action: ControlServiceAction, options?: ControlCallOptions): Promise<ControlActionResult>
  dismissOperation(id?: string, options?: ControlCallOptions): Promise<ControlActionResult>
  switchMode(mode: 'draw' | 'chat', options?: ControlCallOptions): Promise<ControlActionResult>
  start(enableTunnel: boolean, options?: ControlCallOptions): Promise<ControlActionResult>
  stop(options?: ControlCallOptions): Promise<ControlActionResult>
  getDiagnostics(options?: ControlCallOptions): Promise<ControlDiagnostics>
}

function isVoiceProfiles(value: ApiResponseObject): boolean {
  if (value.ok !== true || !isObject(value.voices)) return false
  return Object.entries(value.voices).every(([id, profile]) => {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || !isObject(profile)) return false
    return ['refAudioPath', 'promptText', 'gptWeightsPath', 'sovitsWeightsPath'].every(key =>
      profile[key] === undefined || typeof profile[key] === 'string')
  })
}

function isControlOperation(value: unknown): boolean {
  return isObject(value)
    && typeof value.id === 'string'
    && typeof value.kind === 'string'
    && typeof value.label === 'string'
    && (value.status === 'running' || value.status === 'completed' || value.status === 'failed')
    && typeof value.stageIndex === 'number'
    && Array.isArray(value.stages)
    && value.stages.every(stage => typeof stage === 'string')
    && typeof value.message === 'string'
    && typeof value.startedAt === 'number'
    && typeof value.finishedAt === 'number'
    && typeof value.error === 'string'
    && (value.cancelAllowed === undefined || typeof value.cancelAllowed === 'boolean')
    && (value.cancelled === undefined || typeof value.cancelled === 'boolean')
    && (value.workDone === undefined || (Number.isSafeInteger(value.workDone) && Number(value.workDone) >= 0))
    && (value.workTotal === undefined || (Number.isSafeInteger(value.workTotal) && Number(value.workTotal) >= 0))
}

function isControlScripts(value: unknown): boolean {
  return isObject(value)
    && typeof value.voiceStart === 'boolean'
    && typeof value.voiceStop === 'boolean'
    && typeof value.webui === 'boolean'
    && typeof value.comfy === 'boolean'
}

function isControlStatus(value: ApiResponseObject): boolean {
  return typeof value.ok === 'boolean'
    && typeof value.running === 'boolean'
    && typeof value.sdOnline === 'boolean'
    && typeof value.comfyOnline === 'boolean'
    && (value.imageProvider === undefined || value.imageProvider === null || value.imageProvider === 'comfy' || value.imageProvider === 'native' || value.imageProvider === 'remote')
    && (value.nativeRuntimeFilesReady === undefined || typeof value.nativeRuntimeFilesReady === 'boolean')
    && typeof value.ttsOnline === 'boolean'
    && typeof value.ollamaOnline === 'boolean'
    && (value.llama===undefined || (isObject(value.llama)&&typeof value.llama.online==='boolean'&&typeof value.llama.managed==='boolean'&&typeof value.llama.host==='string'))
    && Array.isArray(value.ollamaModels)
    && value.ollamaModels.every(model => typeof model === 'string')
    && typeof value.ollamaVram === 'number'
    && typeof value.webuiManaged === 'boolean'
    && typeof value.comfyManaged === 'boolean'
    && typeof value.modeBusy === 'boolean'
    && (value.operation === null || isControlOperation(value.operation))
    && typeof value.sdHost === 'string'
    && typeof value.comfyHost === 'string'
    && typeof value.ttsHost === 'string'
    && typeof value.ollamaHost === 'string'
    && typeof value.localLink === 'string'
    && typeof value.shareLinkAvailable === 'boolean'
    && (value.tunnelStatus === 'active' || value.tunnelStatus === 'connecting' || value.tunnelStatus === 'waiting' || value.tunnelStatus === 'disabled')
    && (value.tunnelManaged === undefined || typeof value.tunnelManaged === 'boolean')
    && typeof value.tunnelAvailable === 'boolean'
    && typeof value.uptime === 'number'
    && isObject(value.voices)
    && isControlScripts(value.scripts)
}

function isDegradedControlStatus(value: ApiResponseObject): boolean {
  return value.ok === false && value.degraded === true && isControlStatus(value)
}

function isShareLink(value: ApiResponseObject): boolean {
  return value.ok === true && typeof value.shareLink === 'string'
}

function isLogs(value: ApiResponseObject): boolean {
  return Array.isArray(value.logs)
    && value.logs.every(line => typeof line === 'string')
    && typeof value.total === 'number'
    && (value.operation === null || isControlOperation(value.operation))
}

function isDiagnostics(value: ApiResponseObject): boolean {
  return typeof value.timestamp === 'string'
    && typeof value.uptime === 'number'
    && typeof value.port === 'number'
    && typeof value.nodeVersion === 'string'
    && typeof value.platform === 'string'
}

function post<T extends object>(path: string, body: unknown, options: ControlCallOptions): Promise<T> {
  return apiClient.request<T>(path, {
    method: 'POST', cache: 'no-store', body, signal: options.signal,
    timeoutMs: CONTROL_API_TIMEOUTS.action, validate: isApiSuccess,
  })
}

function get<T extends object>(path: string, options: ControlCallOptions,
  validate: (value: ApiResponseObject) => boolean, timeoutMs: number = CONTROL_API_TIMEOUTS.quick): Promise<T> {
  return apiClient.request<T>(path, { cache: 'no-store', signal: options.signal, timeoutMs, validate })
}

async function getStatus(options: ControlStatusOptions = {}): Promise<ControlStatus> {
  try {
    return await get<ControlStatus>(`/api/status${options.fresh ? '?fresh=1' : ''}`, options, isControlStatus)
  } catch (error) {
    const body = error instanceof ApiClientError ? error.responseBody : null
    if (error instanceof ApiClientError && error.status === 200 && body && isDegradedControlStatus(body)) {
      return body as unknown as ControlStatus
    }
    throw error
  }
}

export const controlApi: ControlApi = {
  getStatus,
  getShareLink: (options = {}) => get('/api/share-link', options, isShareLink),
  getLogs: (since, options = {}) => get(`/api/logs?since=${encodeURIComponent(String(since))}`, options, isLogs),
  saveConfig: (payload, options = {}) => post('/api/config', payload, options),
  // A config POST replaces the entire map. Read the latest saved profiles,
  // not discovered files or a health probe that may predate this edit.
  savedVoiceProfiles: (options = {}) => apiClient.request('/api/control/config', {
    cache: 'no-store', cachePolicy: 'bypass', signal: options.signal, timeoutMs: CONTROL_API_TIMEOUTS.quick,
    validate: value => value.ok === true && isObject(value.voices) && Object.values(value.voices).every(isObject),
  }),
  existingVoiceProfiles: (options = {}) => get('/api/voice/existing-profiles', options, isVoiceProfiles),
  savePreference: (autoStartVoice, options = {}) => post('/api/preference', { autoStartVoice }, options),
  serviceAction: (service, action, options = {}) => post(`/api/service/${service}`, { action }, options),
  dismissOperation: (id, options = {}) => post('/api/control/operation/dismiss', id ? { id } : {}, options),
  switchMode: (mode, options = {}) => post('/api/mode', { mode }, options),
  start: (enableTunnel, options = {}) => post('/api/start', { enableTunnel }, options),
  stop: (options = {}) => post('/api/stop', {}, options),
  getDiagnostics: (options = {}) => get('/api/diagnostics', options, isDiagnostics, CONTROL_API_TIMEOUTS.action),
}
