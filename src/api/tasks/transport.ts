import { apiClient, ApiClientError } from '../client'
import { tApiTasks } from '../../i18n/apiTasks'
import { getDesktopRuntime, hasRuntimeTaskSession } from '../../platform/desktop/runtime.ts'

export const base = '/api/tasks/v1'
export function epoch() { return getDesktopRuntime().bootstrap?.runtime?.workspace?.runtimeEpoch || '' }
export function assertTaskEpoch(expected: string) {
  if (expected !== epoch()) throw new ApiClientError(tApiTasks('runtimeChanged'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
}
export function ensureAuthority() {
  if (getDesktopRuntime().connection !== 'ready') throw new Error(tApiTasks('runtimeDisconnected'))
  if (!hasRuntimeTaskSession()) throw new Error(tApiTasks('queueDisconnected'))
}
export async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, onSubmitting?: () => void, priority?: 'high' | 'low' | 'auto'): Promise<T> {
  ensureAuthority()
  signal?.throwIfAborted()
  const expected = epoch()
  onSubmitting?.()
  const response = await apiClient.request<{ result: T; runtimeEpoch: string }>(base + path, {
    method, body, signal, priority, cache: 'no-store', cachePolicy: 'bypass', timeoutMs: method === 'POST' && (path === '' || path.endsWith('/retry')) ? 150_000 : method === 'POST' && path.endsWith('/concat') ? 120_000 : 30_000,
  })
  if (expected !== epoch() || response.runtimeEpoch !== expected) throw new ApiClientError(tApiTasks('runtimeChanged'), { kind: 'aborted', code: 'RUNTIME_EPOCH_CHANGED' })
  return response.result
}
