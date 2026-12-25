import { isRecord as object } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime'
import { apiClient } from './client'
import { desktopRuntimeFetch, getDesktopRuntime } from '@/platform/desktop/runtime'

const base = '/api/tasks/v1/companion-draw'

interface DrawingCatalog {
  items: Array<{ id: string; kind: string; title: string }>
  nextPage: number | null
  total: number
}

interface DrawingResult {
  taskId?: string
  imageId?: string
  historyId?: string | null
}

export interface CompanionBatchJob extends DrawingResult {
  id: string
  sceneTitle: string
  variant: number
  status: string
  modelId?: string | null
  width?: number | null
  height?: number | null
  seed?: number
  previousResult?: DrawingResult
  error?: string | null
}

export interface CompanionBatch {
  id: string
  state: string
  revision: number
  jobs: CompanionBatchJob[]
  error?: string
}

async function request<T extends object>(path: string, method: string, validate: (value: unknown) => boolean,
  signal?: AbortSignal, body?: Record<string, unknown>, timeoutMs?: number): Promise<T | null> {
  if (!getDesktopRuntime().bootstrap?.runtime?.workspace) throw new Error(tApiRuntime('workspaceNotConnected'))
  const reply = await apiClient.request<{ result: T | null }>(base + path, {
    method, signal, body, timeoutMs, cachePolicy: 'bypass',
    validate: value => value.ok === true && validate(value.result),
  })
  return reply.result
}

export async function searchDrawingCatalog(args: Record<string, unknown>, signal: AbortSignal) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) {
      throw new Error(tApiRuntime('catalogQueryInvalid'))
    }
    query.set(key, String(value))
  }
  return request<DrawingCatalog>('/catalog?' + query.toString(), 'GET',
    value => object(value) && Array.isArray(value.items), signal)
}

export function companionDrawingBatch(id: string, method: 'GET' | 'POST' | 'DELETE' | 'PATCH', signal?: AbortSignal,
  input?: Record<string, unknown>) {
  return request<CompanionBatch>('/' + encodeURIComponent(id), method,
    value => value === null || (object(value) && value.id === id && Array.isArray(value.jobs)), signal, input)
}

export function callSharedDrawingTool(args: Record<string, unknown>, signal: AbortSignal, tool = 'huiyu_drawing') {
  const payload = tool === 'huiyu_drawing' ? args : { tool, args }
  return request<Record<string, unknown>>('/agent', 'POST', object, signal, payload, 65_000)
}

export async function fetchSharedDrawingImage(family: string, jobId: string, signal?: AbortSignal): Promise<Blob> {
  if (!getDesktopRuntime().bootstrap?.runtime?.workspace) throw new Error(tApiRuntime('workspaceNotConnected'))
  const response = await desktopRuntimeFetch(
    `${base}/agent-image/${encodeURIComponent(family)}/${encodeURIComponent(jobId)}`,
    { cache: 'no-store', signal },
  )
  if (!response.ok) throw new Error(tApiRuntime('drawResultReadFailed'))
  const blob = await response.blob()
  if (!blob.size || !blob.type.startsWith('image/')) throw new Error(tApiRuntime('drawResultNotImage'))
  return blob
}

export function readCompanionDrawingPrompt(id: string, index: number, signal: AbortSignal) {
  return request<{ prompt: string; revision: number }>(`/${encodeURIComponent(id)}/${index}`, 'GET',
    value => object(value) && typeof value.prompt === 'string', signal)
}

export function changeCompanionDrawingItem(id: string, index: number,
  input: { operation: 'edit' | 'rerun'; expectedRevision: number; prompt?: string }, signal: AbortSignal) {
  return request<CompanionBatch>(`/${encodeURIComponent(id)}/${index}`, 'PATCH',
    value => object(value) && value.id === id && Array.isArray(value.jobs), signal, input)
}
