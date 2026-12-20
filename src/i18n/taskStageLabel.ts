import type { GenerationStage } from '@/utils/generationTask'
import { tasksText, type TasksMessageKey } from './tasks'

// Presentation only: incoming stage IDs and persisted task summaries never change.
const stageKeys: Record<GenerationStage, TasksMessageKey> = {
  idle: 'idle', submitting: 'submitting', queued: 'queued', loading: 'loading', generating: 'generating',
  cancelling: 'stopping', completed: 'succeeded', failed: 'failed', cancelled: 'cancelled', unknown: 'interrupted',
}
export const taskStageLabel = (stage: GenerationStage): string => tasksText(stageKeys[stage])
