import { isRecord as object } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime.ts'
import catalog from '#contracts/setup-models.json'
import { runtimeFetch } from '../platform/runtimeUrl.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import type {
  LocalSetupDownloadProgress, LocalSetupDownloadResult, LocalSetupVerificationProgress,
  LocalSetupVerificationResult, LocalSetupResponse,
} from '../../types/local-setup.ts'
import { apiClient, type ApiResponseObject } from './client.ts'
import type { ControlActionResult } from '../types/api.ts'

/** The same pinned IDs feed the runtime and browser boundary. */
const localSetupModelIds=new Set(catalog.files.map(file=>file.id))

/** The two setup operations are request-owned streams: abort closes the reader
 * and the runtime's existing drop guard stops the worker. */
async function readLocalSetupStream<T>(response: Response, signal: AbortSignal, consume: (event: unknown) => T | undefined): Promise<T> {
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null)
    throw new Error(body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : tApiRuntime('modelOpHttpFailed', { status: response.status }))
  }
  if (!response.body || !response.headers.get('content-type')?.includes('application/x-ndjson')) throw new Error(tApiRuntime('modelOpInvalidResponse'))
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', terminal: T | undefined
  const line = (value: string) => {
    if (value.length > 64 * 1024) throw new Error(tApiRuntime('modelOpResponseTooLarge'))
    if (value.trim()) terminal = consume(JSON.parse(value))
  }
  const cancelReader = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancelReader, { once: true })
  try {
    while (terminal === undefined) {
      signal.throwIfAborted()
      const part = await reader.read()
      signal.throwIfAborted()
      buffer += decoder.decode(part.value, { stream: !part.done })
      const lines = buffer.split('\n'); buffer = lines.pop()!
      for (const value of lines) { line(value); if (terminal !== undefined) break }
      if (terminal === undefined && buffer.length > 64 * 1024) throw new Error(tApiRuntime('modelOpResponseTooLarge'))
      if (part.done) { if (terminal === undefined && buffer.trim()) line(buffer); break }
    }
    if (terminal === undefined) throw new Error(tApiRuntime('modelOpInterrupted'))
    return terminal
  } finally {
    signal.removeEventListener('abort', cancelReader)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export interface DownloadOptions {
  workspacePath: string
  signal: AbortSignal
  onProgress: (event: LocalSetupDownloadProgress) => void
}
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function downloadRequest(modelIds: readonly string[], options: DownloadOptions, batch = false) {
  if (!isLocalStudioHost()) throw new Error(tApiRuntime('modelDownloadLocalOnly'))
  if (!modelIds.length || new Set(modelIds).size !== modelIds.length || !modelIds.every(id => localSetupModelIds.has(id))) {
    throw new Error(tApiRuntime('modelNotInDownloadList'))
  }
  options.signal.throwIfAborted()
  const url = batch ? '/api/local-setup/download-batch' : `/api/local-setup/download/${encodeURIComponent(modelIds[0]!)}`
  return runtimeFetch(url, {
    method: 'POST', cache: 'no-store', signal: options.signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: options.workspacePath, reviewed: true, ...(batch ? { modelIds } : {}) }),
  })
}

function downloadEvent(event: unknown, pending: ReadonlySet<string>): LocalSetupDownloadProgress | LocalSetupDownloadResult {
  if (!object(event) || typeof event.modelId !== 'string' || !pending.has(event.modelId)) throw new Error(tApiRuntime('modelDownloadMismatch'))
  if (event.type === 'progress' && ['checking', 'connecting', 'downloading', 'retrying', 'verifying'].includes(String(event.phase))
    && (event.message === undefined || typeof event.message === 'string')
    && (event.source === undefined || typeof event.source === 'string')
    && (event.bytesPerSecond == null || (typeof event.bytesPerSecond === 'number' && Number.isFinite(event.bytesPerSecond) && event.bytesPerSecond >= 0))
    && integer(event.bytesRead) && integer(event.expectedBytes) && event.expectedBytes > 0 && event.bytesRead <= event.expectedBytes) {
    return event as unknown as LocalSetupDownloadProgress
  }
  if (event.type === 'result' && typeof event.path === 'string' && typeof event.message === 'string' && integer(event.checkedAt)
    && ['downloaded', 'already-present', 'failed'].includes(String(event.state))
    && (event.bytes === null || integer(event.bytes)) && (event.code === null || typeof event.code === 'string')
    && (event.sha256 === null || (typeof event.sha256 === 'string' && /^[a-f0-9]{64}$/.test(event.sha256)))
    && (event.state === 'failed' || (integer(event.bytes) && event.bytes > 0 && event.sha256 !== null && event.code === null))) {
    return event as unknown as LocalSetupDownloadResult
  }
  throw new Error(tApiRuntime('modelDownloadInvalid'))
}

async function downloadLocalSetupModel(modelId: string, options: DownloadOptions): Promise<LocalSetupDownloadResult> {
  const response = await downloadRequest([modelId], options)
  const pending = new Set([modelId])
  return readLocalSetupStream(response, options.signal, value => {
    const event = downloadEvent(value, pending)
    if (event.type === 'result') return event
    options.onProgress(event)
  })
}

export async function downloadLocalSetupBatch(
  modelIds: readonly string[],
  options: DownloadOptions & { onResult: (event: LocalSetupDownloadResult) => void },
): Promise<void> {
  const response = await downloadRequest(modelIds, options, true)
  const pending = new Set(modelIds)
  await readLocalSetupStream(response, options.signal, value => {
    if (object(value) && value.type === 'complete') {
      if (pending.size) throw new Error(tApiRuntime('modelBatchIncomplete'))
      return true
    }
    const event = downloadEvent(value, pending)
    if (event.type === 'progress') options.onProgress(event)
    else {
      pending.delete(event.modelId)
      options.onResult(event)
    }
  })
}

interface VerificationOptions {
  signal: AbortSignal
  onProgress: (event: LocalSetupVerificationProgress) => void
}

/** This explicit request has no cache and must receive a terminal result. */
async function verifyLocalSetupModel(modelId: string, options: VerificationOptions): Promise<LocalSetupVerificationResult> {
  if (!isLocalStudioHost()) throw new Error(tApiRuntime('modelVerifyLocalOnly'))
  if (!localSetupModelIds.has(modelId)) throw new Error(tApiRuntime('modelNotInVerifyList'))
  options.signal.throwIfAborted()
  const response = await runtimeFetch(`/api/local-setup/verify/${encodeURIComponent(modelId)}`, { method: 'POST', cache: 'no-store', signal: options.signal })
  return readLocalSetupStream<LocalSetupVerificationResult>(response, options.signal, event => {
    if (!object(event) || event.modelId !== modelId) throw new Error(tApiRuntime('modelVerifyMismatch'))
    if (event.type === 'progress' && integer(event.bytesRead) && integer(event.expectedBytes) && event.expectedBytes > 0 && event.bytesRead <= event.expectedBytes) {
      options.onProgress(event as unknown as LocalSetupVerificationProgress)
    } else if (event.type === 'result' && typeof event.path === 'string' && typeof event.message === 'string'
      && ['sha256-match', 'hash-mismatch', 'size-mismatch', 'missing', 'changed', 'unknown'].includes(String(event.state))
      && bytes(event.bytes) && integer(event.checkedAt)
      && (event.sha256 === null || (typeof event.sha256 === 'string' && /^[a-f0-9]{64}$/.test(event.sha256)))
      && (!['sha256-match', 'hash-mismatch'].includes(String(event.state)) || event.sha256 !== null)) {
      return event as unknown as LocalSetupVerificationResult
    } else throw new Error(tApiRuntime('modelVerifyInvalid'))
  })
}

const requiredModelIds = ['qwen-encoder', 'qwen-vae'] as const
const fileState = (value: unknown) => value === 'present' || value === 'missing' || value === 'unknown'
const bytes = (value: unknown) => value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
const workProgress = (value: ApiResponseObject) => ['workDone', 'workTotal'].every(key => value[key] === undefined || (Number.isSafeInteger(value[key]) && Number(value[key]) >= 0))
const publisherUrl = (value: unknown) => {
  if (typeof value !== 'string') return false
  try { const url = new URL(value); return url.protocol === 'https:' && ['huggingface.co', 'civitai.com', 'github.com', 'docs.comfy.org','docs.nvidia.com'].includes(url.hostname) && !url.username && !url.password }
  catch { return false }
}
const preparation = (value: unknown) => value === null || (object(value)
  && publisherUrl(value.url) && publisherUrl(value.modelCardUrl) && publisherUrl(value.licenseUrl)
  && (value.upstreamLicenseUrl === null || publisherUrl(value.upstreamLicenseUrl))
  && typeof value.revision === 'string' && /^[a-zA-Z0-9.-]{1,80}$/.test(value.revision)
  && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
  && typeof value.expectedBytes === 'number' && Number.isSafeInteger(value.expectedBytes) && value.expectedBytes > 0)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

const managedEnvironment = (value: unknown) => value === undefined || (object(value)
  && (value.state === 'verified' ? value.environment === 'comfy-nvidia' || value.environment === 'comfy-cu126' || value.environment === 'comfy-amd'
    : (value.state === 'unknown' || value.state === 'mismatch') && value.environment === null))

function validSetup(value: ApiResponseObject): boolean {
  const { workspace, comfy, models, nodes, hardware } = value
  return value.ok === true && typeof value.checkedAt === 'number' && Number.isFinite(value.checkedAt) && value.checkedAt >= 0
    && object(workspace) && typeof workspace.path === 'string' && fileState(workspace.state)
    && object(comfy) && managedEnvironment(comfy.managedEnvironment) && typeof comfy.path === 'string' && fileState(comfy.installation)
    && (comfy.layout === 'venv' || comfy.layout === 'external-venv' || comfy.layout === 'portable' || comfy.layout === 'unrecognized')
    && typeof comfy.host === 'string' && (comfy.connection === 'online' || comfy.connection === 'offline' || comfy.connection === 'unknown')
    && Array.isArray(models) && models.every(model => object(model) && typeof model.id === 'string'
      && typeof model.label === 'string' && typeof model.path === 'string' && fileState(model.state)
      && bytes(model.bytes) && typeof model.required === 'boolean' && preparation(model.preparation)
      && (!model.required || model.preparation !== null))
    && new Set(models.map(model => model.id)).size === models.length
    && requiredModelIds.every(id => models.some(model => model.id === id && model.required === true))
    && models.some(model => model.required === true && typeof model.id === 'string' && model.id.startsWith('anima-'))
    && object(nodes) && (nodes.state === 'checked' || nodes.state === 'unknown')
    && strings(nodes.required) && strings(nodes.missing)
    && object(hardware) && (hardware.state === 'reported' || hardware.state === 'unknown') && bytes(hardware.ramBytes)
    && Array.isArray(hardware.devices) && hardware.devices.every(device => object(device)
      && typeof device.name === 'string' && typeof device.type === 'string' && bytes(device.vramBytes))
}

export const localSetupApi = {
  getOperation: (signal?:AbortSignal, id?:string) => apiClient.request<ControlActionResult & { runtimeId: string }>('/api/local-setup/operation'+(id ? '?id='+encodeURIComponent(id) : ''),{signal,cache:'no-store',cachePolicy:'bypass',timeoutMs:10_000,validate:value=>value.ok===true&&typeof value.runtimeId==='string'&&!!value.runtimeId&&(value.operation===null||(object(value.operation)&&workProgress(value.operation)))}),
  ensureLlama: (baseUrl:string,signal?:AbortSignal) => apiClient.request<ControlActionResult & {ready?:boolean}>('/api/local-setup/llama-ensure',{method:'POST',body:{baseUrl},signal,timeoutMs:10_000,validate:value=>value.ok===true&&(value.ready===true||object(value.operation))}),
  prepareEnvironment: (environment: string, workspacePath: string, signal?: AbortSignal) => apiClient.request<ControlActionResult>(`/api/local-setup/environment/${encodeURIComponent(environment)}`, {
    method:'POST', body:{workspacePath,reviewed:true}, signal, timeoutMs:15_000, validate:value=>value.ok===true&&object(value.operation),
  }),
  cancelEnvironment: (operationId?:string) => apiClient.request('/api/local-setup/environment-cancel', {method:'POST',body:{operationId},timeoutMs:10_000,validate:value=>value.ok===true}),
  startLlama: (modelId: string, workspacePath: string) => apiClient.request<ControlActionResult & {baseUrl:string;model:string}>('/api/local-setup/llama', {
    method:'POST',body:{modelId,workspacePath},timeoutMs:15_000,validate:value=>value.ok===true&&object(value.operation)&&typeof value.baseUrl==='string'&&typeof value.model==='string',
  }),
  stopLlama: () => apiClient.request('/api/local-setup/llama', {method:'DELETE',validate:value=>value.ok===true}),
  downloadModel: downloadLocalSetupModel,
  verifyModel: verifyLocalSetupModel,
  async getStatus(options: { signal?: AbortSignal; modelId?:string } = {}): Promise<LocalSetupResponse> {
    if (!isLocalStudioHost()) throw new Error(tApiRuntime('firstSetupLocalOnly'))
    return apiClient.request<LocalSetupResponse>(`/api/local-setup${options.modelId?'?model='+encodeURIComponent(options.modelId):''}`, {
      method: 'GET', cache: 'no-store', cachePolicy: 'bypass', signal: options.signal,
      timeoutMs: 15_000, validate: validSetup,
    })
  },
}
