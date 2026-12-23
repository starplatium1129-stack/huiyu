import { isControlOperationView, type ControlOperationView } from '../../types/runtime-http.generated.ts'
import {
  IRODORI_ENGINE, IRODORI_REQUEST_TIMEOUT_MS, irodoriRuntimeReady, isIrodoriProfileCandidate, isVoiceProfileId,
} from '../application/voice/enginePolicy.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import type { IrodoriProfileCandidate, IrodoriRuntimeStatus } from '../types/api.ts'
import { isRecord } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime.ts'
import { apiClient, type ApiResponseObject } from './client.ts'

interface IrodoriSource { url: string; license: string; bytes: number }
export interface IrodoriInstallPlan {
  ok: true
  engine: typeof IRODORI_ENGINE
  planId: string
  workspacePath: string
  supported: boolean
  unsupportedReason: string
  installed: boolean
  runtimeVersion: string
  modelFile: string
  freeBytes: number | null
  downloadBytes: number
  requiredBytes: number
  sources: { runtime: IrodoriSource; model: IrodoriSource & { revision: string; codecLicense?: string } }
}

export interface IrodoriInstallOperation extends ControlOperationView {
  kind: 'prepare-irodori'
  voiceEngine: typeof IRODORI_ENGINE
  workspacePath: string
  planId: string
  stage?: string
  phase?: string
  downloadedBytes?: number
  totalBytes?: number
  result?: { engine: typeof IRODORI_ENGINE; runtimeVersion: string; modelRevision: string; workerVerified: true }
}

const bytes = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0
const requireLocal = () => {
  if (!isLocalStudioHost()) throw new Error(tApiRuntime('irodoriLocalOnly'))
}
function officialSource(value: unknown, publisher: string): boolean {
  if (!isRecord(value) || typeof value.url !== 'string' || !nonempty(value.license) || !bytes(value.bytes)) return false
  try {
    const url = new URL(value.url)
    return url.protocol === 'https:' && url.hostname === publisher && !url.username && !url.password
  } catch { return false }
}
function validPlan(value: ApiResponseObject): boolean {
  const { sources } = value
  return value.ok === true && value.engine === IRODORI_ENGINE && nonempty(value.planId) && nonempty(value.workspacePath)
    && typeof value.supported === 'boolean' && typeof value.unsupportedReason === 'string' && typeof value.installed === 'boolean'
    && nonempty(value.runtimeVersion) && nonempty(value.modelFile)
    && (value.freeBytes === null || bytes(value.freeBytes)) && bytes(value.downloadBytes) && bytes(value.requiredBytes)
    && isRecord(sources) && officialSource(sources.runtime, 'github.com')
    && officialSource(sources.model, 'huggingface.co') && isRecord(sources.model) && nonempty(sources.model.revision)
    && (sources.model.codecLicense === undefined || nonempty(sources.model.codecLicense))
}
export function isIrodoriInstallOperation(value: unknown): value is IrodoriInstallOperation {
  if (!isControlOperationView(value) || !isRecord(value) || !nonempty(value.id)
    || value.kind !== 'prepare-irodori' || value.voiceEngine !== IRODORI_ENGINE
    || !nonempty(value.workspacePath) || !nonempty(value.planId)) return false
  return (value.stage === undefined || typeof value.stage === 'string')
    && (value.phase === undefined || typeof value.phase === 'string')
    && (value.downloadedBytes === undefined || bytes(value.downloadedBytes))
    && (value.totalBytes === undefined || bytes(value.totalBytes))
    && (value.status !== 'completed' || isRecord(value.result) && value.result.engine === IRODORI_ENGINE
      && nonempty(value.result.runtimeVersion) && nonempty(value.result.modelRevision) && value.result.workerVerified === true)
}

export const irodoriVoiceApi = {
  plan(signal?: AbortSignal) {
    requireLocal()
    return apiClient.request<IrodoriInstallPlan>('/api/voice/setup/irodori/plan', {
      signal, timeoutMs: 20_000, cache: 'no-store', cachePolicy: 'bypass', validate: validPlan,
    })
  },
  install(input: { operationId: string; workspacePath: string; planId: string; reviewed: true }, signal?: AbortSignal) {
    requireLocal()
    return apiClient.request<{ ok: true; operation: IrodoriInstallOperation }>('/api/voice/setup/irodori/prepare', {
      method: 'POST', body: input, signal, timeoutMs: 15_000,
      validate: value => value.ok === true && isIrodoriInstallOperation(value.operation)
        && value.operation.id === input.operationId && value.operation.workspacePath === input.workspacePath && value.operation.planId === input.planId,
    })
  },
  probe(signal?: AbortSignal) {
    requireLocal()
    return apiClient.request<{ ok: true; irodori: IrodoriRuntimeStatus }>('/api/voice/irodori/probe', {
      method: 'POST', signal, timeoutMs: IRODORI_REQUEST_TIMEOUT_MS,
      validate: value => value.ok === true && irodoriRuntimeReady(value.irodori),
    })
  },
  setProfile(id: string, input: { enabled: boolean; expectedRevision: string }, signal?: AbortSignal) {
    requireLocal()
    if (!isVoiceProfileId(id) || !nonempty(input.expectedRevision)) throw new Error(tApiRuntime('irodoriProfileUnverified'))
    return apiClient.request<{ ok: true; candidate: IrodoriProfileCandidate }>('/api/voice/irodori/profiles/' + encodeURIComponent(id), {
      method: 'POST', body: input, signal, timeoutMs: 30_000,
      validate: value => value.ok === true && isIrodoriProfileCandidate(value.candidate) && value.candidate.enabled === input.enabled,
    })
  },
}
