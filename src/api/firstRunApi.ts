import { apiClient, type ApiResponseObject } from './client'
import { apiErrorsText } from '../i18n/apiErrors'
import { invokeHost, isLocalStudioHost } from '@/platform/desktop/hostApi'
import { isRecord } from '@/utils/dataRecords'

export interface Offer {
  key: string; label: string; bytes: number | null; ready: boolean; source: string | null
  selectable: boolean; priority: number; review: string | null
}
interface Required {
  id: string; label: string; bytes: number; requiredBytes: number; ready: boolean; supported: boolean; planId: string
}
export interface FirstRunPlan {
  ok: true; identity: string; workspace: string; ready: boolean; deferred: Offer[]
  image: Required & { source: string; runtimeReady: boolean; modelReady: boolean; restartRequired: boolean; reasons: string[] }
  voice: Required & { reason: string; missing: string[]; conflict: string }
  operation: { id: string; status: string; message: string; downloadedBytes?: number; totalBytes?: number; error?: string } | null
}
export interface QueueRow {
  key: string; status: 'queued' | 'running' | 'yielding' | 'backoff' | 'blocked' | 'complete'
  attempts: number; nextAt: number; reason: string
}
export interface FirstRunQueue {
  ok: true; enrolled: boolean; paused: boolean; entered: boolean; reason: string; fault: string | null
  operation: FirstRunPlan['operation']; minimalReady: boolean | null; items: QueueRow[]; progress: { key: string; bytes: number; total: number } | null
}
type Command = { action: 'enter' | 'pause' | 'resume' } | { action: 'priority' | 'retry'; key: string }
  | { action: 'enroll'; identity: string; items: { key: string; review: string }[] }
const nonempty = (v: unknown) => typeof v === 'string' && v.length > 0
const bytes = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0
const strings = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string')
const flag = (v: unknown) => typeof v === 'boolean'
const required = (v: unknown) => isRecord(v) && nonempty(v.id) && nonempty(v.label) && nonempty(v.planId)
  && bytes(v.bytes) && bytes(v.requiredBytes) && flag(v.ready) && flag(v.supported)

function validPlan(v: ApiResponseObject) {
  return v.ok === true && nonempty(v.identity) && nonempty(v.workspace) && flag(v.ready)
    && isRecord(v.image) && required(v.image) && strings(v.image.reasons) && flag(v.image.restartRequired)
    && isRecord(v.voice) && required(v.voice) && strings(v.voice.missing) && typeof v.voice.conflict === 'string'
    && (v.operation === null || isRecord(v.operation) && nonempty(v.operation.id) && nonempty(v.operation.status))
    && Array.isArray(v.deferred) && v.deferred.every(o => isRecord(o) && nonempty(o.key) && nonempty(o.label)
      && (o.bytes === null || bytes(o.bytes)) && flag(o.selectable) && flag(o.ready) && bytes(o.priority)
      && (o.review === null || typeof o.review === 'string' && /^[a-f0-9]{64}$/.test(o.review)))
}
function validQueue(v: ApiResponseObject) {
  return v.ok === true && [v.enrolled, v.paused, v.entered].every(flag) && nonempty(v.reason)
    && (v.operation === null || isRecord(v.operation) && nonempty(v.operation.id) && nonempty(v.operation.status))
    && (v.fault === null || typeof v.fault === 'string') && (v.minimalReady === null || flag(v.minimalReady))
    && (v.progress === null || isRecord(v.progress) && nonempty(v.progress.key) && bytes(v.progress.total) && bytes(v.progress.bytes))
    && Array.isArray(v.items) && v.items.length <= 64 && v.items.every(r => isRecord(r) && nonempty(r.key)
      && ['queued', 'running', 'yielding', 'backoff', 'blocked', 'complete'].includes(String(r.status))
      && bytes(r.attempts) && bytes(r.nextAt) && typeof r.reason === 'string')
}
async function request<T extends object>(action: 'queue' | 'plan' | 'media-index' | Command, assistant: boolean, validate: (v: ApiResponseObject) => boolean, signal?: AbortSignal) {
  if (!isLocalStudioHost()) throw new Error(apiErrorsText('localStudioOnly'))
  if (assistant) {
    const key = typeof action !== 'string' && 'key' in action ? action.key : undefined
    const raw = await invokeHost<unknown>('resource_assistant_sync', { action: typeof action === 'string' ? action : action.action, key })
    if (!isRecord(raw) || !validate(raw)) throw new Error(apiErrorsText('localResourceUnknown'))
    return raw as T
  }
  const path = typeof action === 'string' ? action : 'queue'
  return apiClient.request<T>(`/api/first-run/${path}`, {
    method: typeof action === 'string' && action !== 'media-index' ? 'GET' : 'POST',
    body: typeof action === 'string' ? undefined : action, cache: 'no-store', cachePolicy: 'bypass', validate, signal, timeoutMs: 30_000,
  })
}
export const firstRunPlan = (assistant = false, index = false, signal?: AbortSignal) => request<FirstRunPlan>(index ? 'media-index' : 'plan', assistant, validPlan, signal)
export const firstRunQueue = (assistant = false, signal?: AbortSignal) => request<FirstRunQueue>('queue', assistant, validQueue, signal)
export const commandFirstRun = (cmd: Command, assistant = false) => request<FirstRunQueue>(cmd, assistant, validQueue)
