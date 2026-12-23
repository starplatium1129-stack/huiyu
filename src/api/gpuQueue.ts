import { apiClient } from './client'
import { tApiRuntime } from '../i18n/apiRuntime'

export interface GpuQueue {
  paused: boolean
  waiting: number
  activeModel: string | null
  residentModel: string | null
  blocked: boolean
  concurrency: 1
  prewarming?: boolean
  comfyLeased?: boolean
  sdCppLoads?: number
  nextModel?: string | null
  nextPriority?: 'foreground' | 'interactive' | 'speculative' | null
  oldestWaitMs?: number | null
  lastWaitMs?: number | null
  lastRunMs?: number | null
  slotWaitMs?: number | null
  activeRunMs?: number | null
}

const nullableId = (value: unknown) => value === null || (typeof value === 'string' && !!value)
const integer = (value: unknown, min: number) => Number.isSafeInteger(value) && Number(value) >= min

export async function gpuQueue(signal: AbortSignal, paused?: boolean): Promise<GpuQueue> {
  const value = await apiClient.request<GpuQueue & { ok: true }>('/api/generation/gpu-queue', {
    method: paused === undefined ? 'GET' : 'PUT',
    body: paused === undefined ? undefined : { paused },
    signal,
    cache: 'no-store',
    cachePolicy: 'bypass',
    timeoutMs: 15_000,
  })
  if (
    value.ok !== true ||
    value.concurrency !== 1 ||
    typeof value.paused !== 'boolean' ||
    !integer(value.waiting, 0) ||
    !nullableId(value.activeModel) ||
    !nullableId(value.residentModel) ||
    (value.prewarming !== undefined && typeof value.prewarming !== 'boolean') ||
    (value.comfyLeased !== undefined && typeof value.comfyLeased !== 'boolean') ||
    (value.sdCppLoads !== undefined && !integer(value.sdCppLoads, 0)) ||
    (value.nextModel !== undefined && !nullableId(value.nextModel)) ||
    (value.nextPriority != null && !['foreground', 'interactive', 'speculative'].includes(value.nextPriority)) ||
    [value.slotWaitMs, value.oldestWaitMs, value.lastWaitMs, value.lastRunMs, value.activeRunMs].some(
      (duration) => duration != null && !integer(duration, 0)
    ) ||
    typeof value.blocked !== 'boolean'
  )
    throw new Error(tApiRuntime('gpuQueueInvalid'))
  return value
}
