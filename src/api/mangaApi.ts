import { isRecord as object } from '../utils/dataRecords.ts'
import { tApiRuntime } from '../i18n/apiRuntime'
import manifest from '#contracts/manga-screen.json'
import { apiClient, ApiClientError } from './client'
import { type ImageTask, fetchImageTaskResult, imageTaskMessage, imageTaskProgress } from './runtimeTasks'

export const mangaManifest = manifest
export type MangaOperation = Exclude<keyof typeof manifest.operations, 'lineart'>
export type MangaParameters = Record<'levels' | 'finish' | 'panel', Record<string, string | number>>
export interface MangaRewrite { modelId: string; prompt: string; width: number; height: number; seed: number }
export type MangaLinePolarity = 'white-on-black' | 'black-on-white'
export interface MangaRequest { operation: MangaOperation | 'lineart'; initImage: string; levels?: MangaParameters['levels']; finish?: MangaParameters['finish']; panel?: MangaParameters['panel']; rewrite?: MangaRewrite; autoLines?: boolean
  penLines?: string; penLinesPolarity?: MangaLinePolarity; penLinesFit?: 'stretch' | 'exact' }
interface MangaModelStatus { id: string; available: boolean; unavailableReason: string | null; licenseUrl: string; steps: number; setupModelId?: string }
export interface MangaStatus { available: boolean; unavailableReason: string | null; pending: number
  rewrite: MangaModelStatus[]; lineart: { available: boolean; unavailableReason: string | null; resourceId: string }; memoryPolicy: string }
export interface MangaJob {
  task: ImageTask
  id: string; operation: MangaRequest['operation']; status: string; progress: number | null; progressText: string | null
  resultAvailable: boolean; metadata: Record<string, unknown>; error: string | null
  lineart: { width: number; height: number } | null
}
const invalid = () => new ApiClientError(tApiRuntime('mangaVersionMismatch'), { kind: 'invalid-response' })
export function defaultMangaParameters(): MangaParameters {
  return Object.fromEntries(Object.entries(manifest.parameters).map(([name, fields]) =>
    [name, Object.fromEntries(Object.entries(fields).map(([key, rule]) => [key, rule.default]))])) as MangaParameters
}
export async function mangaStatus(signal?: AbortSignal): Promise<MangaStatus> {
  const value = await apiClient.request<Record<string, unknown>>('/api/manga/status', { signal, timeoutMs: 15_000, cachePolicy: 'bypass' })
  if (value.ok !== true || value.provider !== 'native' || !object(value.processor)
    || value.processor.revision !== manifest.revision || value.processor.schemaVersion !== manifest.schemaVersion || typeof value.available !== 'boolean'
    || !(value.unavailableReason === null || typeof value.unavailableReason === 'string')
    || typeof value.pending !== 'number') throw invalid()
  const capabilities = value.capabilities
  if (!object(capabilities) || !Array.isArray(capabilities.rewrite) || !object(capabilities.lineart)
    || typeof capabilities.lineart.available !== 'boolean' || !['resident', 'offload'].includes(String(capabilities.memoryPolicy))
    || !(capabilities.lineart.unavailableReason === null || typeof capabilities.lineart.unavailableReason === 'string')) throw invalid()
  const rewrite = capabilities.rewrite.map((model: unknown): MangaModelStatus => {
    if (!object(model) || typeof model.id !== 'string' || !manifest.rewrite.models.includes(model.id)
      || typeof model.available !== 'boolean' || !(model.unavailableReason === null || typeof model.unavailableReason === 'string')
      || typeof model.licenseUrl !== 'string' || !model.licenseUrl.startsWith('https://huggingface.co/Qwen/')
      || !object(model.defaults) || typeof model.defaults.steps !== 'number') throw invalid()
    const setupModelId = model.setupModelId === manifest.rewrite.defaultModel ? model.setupModelId : undefined
    return { id: model.id, available: model.available, unavailableReason: model.unavailableReason, licenseUrl: model.licenseUrl, steps: model.defaults.steps, setupModelId }
  })
  if (rewrite.length !== manifest.rewrite.models.length || new Set(rewrite.map(m => m.id)).size !== rewrite.length) throw invalid()
  return { available: value.available, unavailableReason: value.unavailableReason, pending: value.pending, rewrite,
    lineart: {available: capabilities.lineart.available, unavailableReason: capabilities.lineart.unavailableReason,
      resourceId: manifest.lineart.id}, memoryPolicy: String(capabilities.memoryPolicy) }
}
export async function uploadMangaImage(blob: Blob, signal: AbortSignal): Promise<string> {
  const value = await apiClient.request<{ ok: boolean; name: string }>('/api/manga/images/raw', {
    method: 'POST', body: blob, signal, headers: { 'Content-Type': 'application/octet-stream' }, timeoutMs: 60_000,
    validate: v => v.ok === true && typeof v.name === 'string' && !!v.name,
  })
  return value.name
}

/** The panel is a view of the durable task, including after a reconnect. */
export function mangaTaskView(task: ImageTask): MangaJob {
  const source = {...task.input, ...task.metadata}, operation = source.operation
  if (!['manga', 'lineart'].includes(task.kind) || task.provider !== 'native'
    || source.family !== 'manga-screen' || typeof operation !== 'string' || !Object.hasOwn(mangaManifest.operations, operation)
    || (task.kind === 'lineart') !== (operation === 'lineart')) throw new Error(tApiRuntime('mangaTaskInvalid'))
  const line = source.lineartResult
  let lineart: MangaJob['lineart'] = null
  if (line !== undefined) {
    if (!object(line) || line.polarity !== 'black-on-white' || line.stage !== (operation === 'lineart' ? 'extracted' : 'before-panel')
      || typeof line.width !== 'number' || typeof line.height !== 'number'
      || ![line.width, line.height].every(v => Number.isInteger(v) && v >= 128 && v <= 4096)
      || line.width * line.height > (object(source.rewrite) ? mangaManifest.rewrite.maxPixels : mangaManifest.maxInputPixels)) throw new Error(tApiRuntime('mangaLineartIncomplete'))
    lineart = {width:line.width, height:line.height}
  }
  return {task:structuredClone(task), id:task.taskId, operation:operation as MangaRequest['operation'], status:task.status,
    metadata:structuredClone(source), lineart, resultAvailable:task.resultAvailable,
    progress:imageTaskProgress(task),
    progressText:imageTaskMessage(task),
    error:task.status === 'failed' || task.recoveryState !== 'normal' ? String(source.errorMessage || source.error || imageTaskMessage(task)) : null}
}
export const mangaLineIndex = (job: MangaJob) => job.operation === 'lineart' ? 0 : 1
export async function fetchMangaTaskResult(job: MangaJob, signal: AbortSignal, kind: 'result' | 'lineart' = 'result'): Promise<Blob> {
  const index = kind === 'lineart' ? mangaLineIndex(job) : 0
  const blob = await fetchImageTaskResult(job.task, signal, index)
  if (!blob.size || blob.type.split(';')[0] !== 'image/png') throw new Error(tApiRuntime('mangaResultInvalid'))
  return blob
}
