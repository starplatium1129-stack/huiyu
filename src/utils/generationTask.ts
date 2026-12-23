import { tShellUtils } from '../i18n/shellUtils.ts'
export type GenerationStage = 'idle' | 'submitting' | 'queued' | 'loading' | 'generating' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'unknown'
export type GenerationStatus = 'idle' | 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'
const stages: Record<string, GenerationStage> = {
  idle: 'idle', pending: 'queued', queued: 'queued', submitting: 'submitting', loading: 'loading',
  running: 'generating', generating: 'generating', cancelling: 'cancelling',
  succeeded: 'completed', completed: 'completed', failed: 'failed', cancelled: 'cancelled',
}
export const GENERATION_STAGE_LABELS: Record<GenerationStage, string> = {
  get idle() { return tShellUtils('taskStageIdle') },
  get submitting() { return tShellUtils('taskStageSubmitting') },
  get queued() { return tShellUtils('taskStageQueued') },
  get loading() { return tShellUtils('taskStageLoading') },
  get generating() { return tShellUtils('taskStageGenerating') },
  get cancelling() { return tShellUtils('taskStageCancelling') },
  get completed() { return tShellUtils('taskStageCompleted') },
  get failed() { return tShellUtils('taskStageFailed') },
  get cancelled() { return tShellUtils('taskStageCancelled') },
  get unknown() { return tShellUtils('taskStageUnknown') },
}

/** Backend phase is authoritative; never infer model loading from elapsed time. */
export function generationTask(state: string, progress?: number | null, unit: 'fraction' | 'percent' = 'fraction') {
  const stage = stages[state] ?? 'unknown'
  const status: GenerationStatus = stage === 'submitting' || stage === 'queued' ? 'pending'
    : stage === 'generating' || stage === 'loading' || stage === 'cancelling' ? 'running'
    : stage === 'completed' ? 'completed' : stage
  const active = status === 'pending' || status === 'running'
  return {
    stage, status, active,
    // Task center's legacy summaries keep their persisted status vocabulary.
    taskStatus: active ? 'running' as const : status === 'completed' ? 'succeeded' as const : status === 'unknown' ? 'interrupted' as const : status,
    progress: stage !== 'cancelling' && typeof progress === 'number' && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, progress * (unit === 'fraction' ? 100 : 1))) : null,
    label: GENERATION_STAGE_LABELS[stage],
  }
}
