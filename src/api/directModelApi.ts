import { isRecord as object } from '../utils/dataRecords.ts'
import { apiClient } from './client'
import { mossModels, type DirectImageModelStatus, qwenModels } from '@/config/directImageModels'
import { desktopRuntimeFetch, assertRuntimeTaskSession, hasRuntimeTasks } from '@/platform/desktop/runtime'
import { imageMediaSession } from '@/platform/imageMediaSession'
import type { TaskRecord } from '../../types/tasks'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

export async function mossStatus(signal: AbortSignal): Promise<DirectImageModelStatus[]> {
  const value = await apiClient.request<Record<string, unknown>>('/api/moss/status', { signal, timeoutMs: 15_000, cachePolicy: 'bypass' })
  if (value.ok !== true || value.provider !== 'native' || !Array.isArray(value.models)) throw new Error('请在控制室准备 MOSS 原生模型并重启')
  const models = value.models
  return mossModels.map(selected => {
    const model = models.find((item: unknown) => item && typeof item === 'object' && 'id' in item && item.id === selected.value)
    if (!model) return { id: selected.value, available: false, unavailableReason: '后端未登记此版本，请更新并重启绘遇',
      licenseUrl: selected.licenseUrl }
    if (model.family !== 'moss-image' || typeof model.available !== 'boolean'
      || !(model.unavailableReason === null || typeof model.unavailableReason === 'string')
      || model.licenseUrl !== selected.licenseUrl) throw new Error('MOSS 模型信息无效，请更新并重启后端')
    const zeroPython = model.zeroPython === true
    if (selected.value.endsWith('-sdcpp') && !zeroPython) throw new Error('MOSS 原生运行库状态无效，请更新并重启后端')
    const acceleration = model.mossAcceleration
    if (acceleration !== undefined && acceleration !== null && (!Array.isArray(acceleration)
      || acceleration[0] !== 'off' || (!(zeroPython && acceleration.length === 1)
        && (acceleration.length !== 2 || acceleration[1] !== 'spectrum')))) throw new Error('MOSS 加速选项无效，请更新并重启后端')
    const precision = model.mossTextPrecision
    if (model.mossAdaptiveSpectrum != null && typeof model.mossAdaptiveSpectrum !== 'boolean') throw new Error('MOSS 自适应预测能力无效，请更新并重启后端')
    if (model.mossErSde != null && typeof model.mossErSde !== 'boolean') throw new Error('MOSS 预览采样能力无效，请更新并重启后端')
    if (model.mossRemacri !== undefined && typeof model.mossRemacri !== 'boolean') throw new Error('MOSS 超分能力无效，请更新并重启后端')
    if (model.mossSpectrumFlexWindow !== undefined && typeof model.mossSpectrumFlexWindow !== 'boolean') throw new Error('MOSS Spectrum 参数能力无效，请更新并重启后端')
    if (precision !== undefined && precision !== null && (!Array.isArray(precision)
      || !(precision.length === 2 || precision.length === 3) || precision[0] !== 'bf16' || precision[1] !== 'fp8'
      || precision.length === 3 && precision[2] !== 'int8')) throw new Error('MOSS 精度选项无效，请更新并重启后端')
    if (model.mossCompile !== undefined && model.mossCompile !== null && typeof model.mossCompile !== 'boolean') throw new Error('MOSS 编译选项无效，请更新并重启后端')
    if (model.mossFp16Ready !== undefined && typeof model.mossFp16Ready !== 'boolean') throw new Error('MOSS FP16 权重状态无效，请更新并重启后端')
    if (model.mossInt8Ready !== undefined && typeof model.mossInt8Ready !== 'boolean') throw new Error('MOSS 权重状态无效，请更新并重启后端')
    if (model.mossTextInt8Ready !== undefined && typeof model.mossTextInt8Ready !== 'boolean') throw new Error('MOSS 文本权重状态无效，请更新并重启后端')
    if (model.mossTextBf16Ready !== undefined && typeof model.mossTextBf16Ready !== 'boolean') throw new Error('MOSS 文本权重状态无效，请更新并重启后端')
    const mossTextBf16Ready = model.mossTextBf16Ready !== false
    return { id: selected.value, available: model.available, unavailableReason: model.unavailableReason, zeroPython,
      licenseUrl: model.licenseUrl, mossSpectrum: Array.isArray(acceleration) && acceleration.includes('spectrum'),
      mossAdaptiveSpectrum: model.mossAdaptiveSpectrum === true, mossErSde: model.mossErSde === true,
      mossFlexWindow: model.mossSpectrumFlexWindow === true, mossRemacri: model.mossRemacri === true,
      mossTextBf16Ready, mossFp8: mossTextBf16Ready && Array.isArray(precision) && precision.includes('fp8'), mossCompile: model.mossCompile === true,
      mossFp16Ready: model.mossFp16Ready === true,
      mossInt8Ready: model.mossInt8Ready === true,
      mossTextInt8Ready: Array.isArray(precision) && precision.includes('int8') && model.mossTextInt8Ready === true }
  })
}

export async function qwenStatus(signal: AbortSignal): Promise<DirectImageModelStatus[]> {
  const value = await apiClient.request<Record<string, unknown>>('/api/qwen/status', { signal, timeoutMs: 15_000, cachePolicy: 'bypass' })
  if (value.ok !== true || value.provider !== 'native' || !Array.isArray(value.models)) throw new Error('请在控制室启用原生后端并重启，再读取 Qwen 状态')
  const models = value.models.map((model): DirectImageModelStatus => {
    if (!object(model) || !qwenModels.some(item => item.value === model.id) || model.family !== 'qwen-image'
      || typeof model.available !== 'boolean' || !(model.unavailableReason === null || typeof model.unavailableReason === 'string')
      || typeof model.licenseUrl !== 'string' || !model.licenseUrl.startsWith('https://huggingface.co/Qwen/')) throw new Error('Qwen 模型信息无效，请更新并重启后端')
    return { id: String(model.id), available: model.available, unavailableReason: model.unavailableReason, licenseUrl: model.licenseUrl,
      zeroPython: model.zeroPython === true }
  })
  if (models.length !== qwenModels.length || new Set(models.map(model => model.id)).size !== models.length) throw new Error('Qwen 模型清单不完整')
  return models
}
export async function uploadQwenImage(blob: Blob, signal: AbortSignal): Promise<string> {
  const value = await apiClient.request<{ ok: true; name: string }>('/api/qwen/images/raw', {
    method: 'POST', body: blob, signal, headers: { 'Content-Type': 'application/octet-stream' }, timeoutMs: 60_000,
    validate: v => v.ok === true && typeof v.name === 'string' && !!v.name,
  })
  return value.name
}

export async function readQwenTaskInput(task: TaskRecord, index: number, signal: AbortSignal): Promise<Blob> {
  if (!hasRuntimeTasks() || task.kind !== 'qwen' || task.provider !== 'native' || task.input.family !== 'qwen-image'
    || !Number.isInteger(index) || index < 0 || index > 3) throw new Error('Qwen 输入来源无效')
  assertRuntimeTaskSession(task)
  const owner = imageMediaSession(), requestSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  const response = await desktopRuntimeFetch(`/api/tasks/v1/${encodeURIComponent(task.taskId)}/inputs/${index}`, { signal: requestSignal, cache: 'no-store' })
  try {
    if (!response.ok) throw new Error('原任务输入尚未持久化或已不可用，请在任务中心核对')
    const mime = response.headers.get('X-Workspace-Media-Mime'), bytes = Number(response.headers.get('X-Workspace-Media-Total-Bytes'))
    if (!mime || !['image/png', 'image/jpeg', 'image/webp'].includes(mime) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 16 * 1024 * 1024
      || response.headers.get('X-Workspace-Media-Offset') !== '0') throw new Error('原任务输入信息无效')
    const blob = await response.blob()
    requestSignal.throwIfAborted()
    if (owner !== imageMediaSession() || blob.size !== bytes || blob.type.split(';')[0] !== mime) throw new Error('原任务输入来源已变化')
    return blob
  } finally { if (!response.bodyUsed) await response.body?.cancel().catch(() => {}) }
}

export interface KeyframeModel {
  id: string
  label: string
  available: boolean
  reason?: string
  maxReferences: number
  minSize: number
  maxSize: number
  alignment: number
  defaultSteps?: number
}

export async function listKeyframeModels(signal?: AbortSignal): Promise<KeyframeModel[]> {
  const status = await apiClient.request<Record<string, unknown>>('/api/keyframe/status', { signal, timeoutMs: 30_000, cachePolicy: 'bypass' })
  if (status.ok !== true || status.provider !== 'native' || !Array.isArray(status.models)) throw new Error('原生关键帧模型状态暂不可用')
  return status.models.map(model => {
    const limits = model?.capabilities
    if (model?.family !== 'keyframe' || typeof model.id !== 'string' || typeof model.label !== 'string' || typeof model.available !== 'boolean'
      || ![limits?.maxReferenceImages, limits?.minSize, limits?.maxSize, limits?.alignment].every(v => Number.isSafeInteger(v) && v > 0)) throw new Error('关键帧模型清单无效，请核对后端版本')
    return { id: model.id, label: model.label, available: model.available, reason: model.unavailableReason || undefined,
      maxReferences: limits.maxReferenceImages, minSize: limits.minSize, maxSize: limits.maxSize, alignment: limits.alignment,
      defaultSteps: Number.isSafeInteger(model.defaults?.steps) ? model.defaults.steps : undefined }
  })
}

interface KeyframeRequest {
  modelId: string
  prompt: string
  seed: number
  width: number
  height: number
  steps?: number
  images: Blob[]
  requestKey: string
  resume?: boolean
  beforeSubmit?: () => Promise<void>
}

export async function generateKeyframe(request: KeyframeRequest, signal: AbortSignal, onProgress?: (message: string) => void): Promise<{ blob: Blob; taskId: string }> {
  const session = imageMediaSession(), desktop = hasRuntimeTasks()
  const checkSession = () => {
    signal.throwIfAborted()
    if (session !== imageMediaSession()) throw new Error('工作区连接已更换，请回到原项目继续取图')
  }
  const { requestKey, modelId, seed, width, height, prompt } = request
  const input: Record<string, unknown> = { modelId, seed, width, height, prompt }
  if (request.steps !== undefined) input.steps = request.steps
  checkSession()
  if (!request.resume) {
    if (request.images.length < 1 || request.images.length > 4) throw new Error('请选择 1 至 4 张参考图')
    const names: string[] = []
    for (const blob of request.images) {
      if (!blob.size || blob.size > 16 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) throw new Error('参考图支持 16 MiB 以内的 PNG、JPEG 或 WebP')
      onProgress?.(`正在准备参考图 ${names.length + 1} / ${request.images.length}`)
      const upload = await apiClient.request<{ok: boolean; name: string}>('/api/keyframe/images/raw', {
        method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' }, signal, timeoutMs: 60_000,
        validate: value => value.ok === true && typeof value.name === 'string' && !!value.name,
      })
      checkSession()
      names.push(upload.name)
    }
    input.initImage = names[0]
    input.referenceImages = names.slice(1)
    await request.beforeSubmit?.()
    checkSession()
  }
  const timeoutMs = 40 * 60_000
  if (desktop) {
    const { getRuntimeTaskByKey, submitRuntimeTask, waitForRuntimeTask, taskMessage, fetchRuntimeResult, runtimeResultPath } = await import('./runtimeTasks')
    checkSession()
    const accepted = request.resume ? await getRuntimeTaskByKey(requestKey, signal) : await submitRuntimeTask('keyframe', input, requestKey, {}, { signal })
    checkSession()
    if (!accepted) throw new Error('尚未查到这个请求的回执，可以稍后继续查询')
    if (accepted.kind !== 'keyframe' || accepted.provider !== 'native' || accepted.input.modelId !== modelId || accepted.input.seed !== seed) throw new Error('任务与候选图的模型或种子不一致')
    const finished = await waitForRuntimeTask(accepted.taskId, signal, task => onProgress?.(task.liveProgress?.message || taskMessage(task)), { timeoutMs })
    checkSession()
    const blob = await fetchRuntimeResult(runtimeResultPath(finished), signal, finished)
    checkSession()
    return { blob, taskId: finished.taskId }
  }
  const { acceptDirectImageRequest, waitForDirectImageJob, fetchResultImage, jobPath } = await import('./directImageApi')
  checkSession()
  const accepted = await acceptDirectImageRequest('keyframe', input, requestKey, { signal, resume: request.resume })
  checkSession()
  const job = await waitForDirectImageJob('keyframe', accepted.id, signal, { timeoutMs, immediate: true, update: job => onProgress?.(job.progressText || '正在生成关键帧') })
  checkSession()
  if (job.seed !== seed || job.provider !== 'native') throw new Error('关键帧任务的来源或种子不一致')
  const blob = await fetchResultImage(`${jobPath('keyframe', job.id)}/result`, signal)
  checkSession()
  return { blob, taskId: job.id }
}

export async function cancelKeyframe(requestKey: string, signal?: AbortSignal): Promise<void> {
  const session = imageMediaSession(), owner = runtimeResourceIdentity()
  const job = hasRuntimeTasks()
    ? await import('./runtimeTasks').then(({ cancelRuntimeTaskKey }) => {
      signal?.throwIfAborted()
      if (session !== imageMediaSession()) throw new Error('工作区连接已更换，请回到原项目继续取图')
      return cancelRuntimeTaskKey(requestKey, signal)
    })
    : await import('./directImageApi').then(({ cancelDirectImageRequest }) =>
      cancelDirectImageRequest('keyframe', requestKey, owner, undefined, signal))
  if (!job) return // The persisted cancellation intent covers even a late submission.
  if (job.status === 'succeeded') throw new Error('这张候选图已经生成，请继续取回原图')
  if (job.upstreamSettled !== true || !['cancelled', 'failed'].includes(job.status)) throw new Error('已请求取消，请稍后核对原任务状态')
}
