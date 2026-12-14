import { apiClient } from '../client'
import { base, epoch } from './transport'
import type { TaskRecord } from '../../../types/tasks'
import type { TaskRequestDraft } from '@/storage/taskRequestDraft'
import { fetchResultImage, jobPath } from '../directImageApi'
import type { BatchDrawPlan } from '@/types/batchDraw'
import { taskMessage } from './messages'
import { runtimeResultPath, fetchRuntimeResult } from './results'

export interface ImageTask {
  taskId: string; kind: TaskRequestDraft['kind']; provider: string; input: Record<string, unknown>; metadata: Record<string, unknown>
  status: string; upstreamSettled: boolean; recoveryState: string; resultAvailable: boolean; outputs: number[]
  requestKey: string; createdAt: number; runtimeTask?: TaskRecord; directPreviewUrl?: string
}

export const imageTaskSettled = (task: ImageTask | null) => !!task && task.upstreamSettled && task.recoveryState === 'normal'
  && ['succeeded', 'failed', 'cancelled'].includes(task.status)
export function imageTaskProgress(task: ImageTask | null): number | null {
  const value = task?.runtimeTask?.liveProgress?.value ?? task?.metadata.progress
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null
}
export const imageTaskMessage = (task: ImageTask) => task.runtimeTask ? task.runtimeTask.liveProgress?.message || taskMessage(task.runtimeTask)
  : String(task.metadata.progressText || task.metadata.error || ({ succeeded: '处理完成', failed: '处理失败', cancelled: '已取消', queued: '正在排队' }[task.status] || '正在处理…'))

export async function fetchImageTaskResult(task: ImageTask, signal: AbortSignal, index = 0): Promise<Blob> {
  if (!task.outputs.includes(index)) throw new Error('任务尚无这张图片')
  if (task.runtimeTask) return fetchRuntimeResult(runtimeResultPath(task.runtimeTask, index), signal, task.runtimeTask)
  return fetchResultImage(`${jobPath(task.kind === 'lineart' ? 'manga' : task.kind as 'anima' | 'qwen' | 'moss' | 'manga', task.taskId)}/${index === 1 ? 'lineart' : 'result'}`, signal)
}

export type RuntimeImageBatch = BatchDrawPlan & { id: string; state: 'running' | 'paused' | 'failed' | 'succeeded' | 'cancelled'; revision: number; error?: string }
export type RuntimeImageBatchInput = BatchDrawPlan & { jobs: Array<BatchDrawPlan['jobs'][number] & { taskInput: Record<string, unknown> }> }
export async function imageBatchRequest(id: string, action?: 'create' | 'pause' | 'resume' | 'retry', plan?: RuntimeImageBatchInput, signal?: AbortSignal, expectedRevision?: number): Promise<RuntimeImageBatch | null> {
  const expected = epoch()
  if (!expected) throw new Error('私人工作区尚未连接')
  const body = action === 'create' ? plan
    : action === 'retry' && expectedRevision !== undefined ? { expectedRevision } : undefined
  const reply = await apiClient.request<{ result: RuntimeImageBatch | null; runtimeEpoch: string }>(
    `${base}/image-batches/${encodeURIComponent(id)}${action && action !== 'create' ? `/${action}` : ''}?receipt=2`,
    { method: action ? 'POST' : 'GET', body, signal, timeoutMs: 30_000, cachePolicy: 'bypass' })
  if (expected !== reply.runtimeEpoch || expected !== epoch()) throw new Error('批次工作区已变化，请回到原连接')
  if (reply.result && (reply.result.id !== id || !Array.isArray(reply.result.jobs) || !['running','paused','failed','succeeded','cancelled'].includes(reply.result.state))) throw new Error('批次回执无效，请核对原批次')
  // Older runtimes return "succeeded" even when every item was cancelled.
  const receipt = reply.result
  if (receipt && (receipt.state === 'succeeded' || receipt.state === 'failed')
    && receipt.jobs.some(job => job.status === 'cancelled') && !receipt.jobs.some(job => job.status === 'failed')) {
    return { ...receipt, state: 'cancelled' }
  }
  return receipt
}
