import type { TaskRecord as StoredTask, TaskSummary as StoredSummary } from './runtime.generated'

/** Live provider feedback is attached to HTTP reads; it is not a durable task revision. */
export interface TaskLiveProgress {
  value: number | null; message: string; currentNode: string | null; elapsedSeconds: number;
  previewVersion?: string
  previewDataUrl?: string | null;
}
export interface TaskRecord extends StoredTask {
  checkpoint: Record<string, unknown> | null
  liveProgress?: TaskLiveProgress | null
}
export interface TaskSubmission { requestKey: string; kind: TaskRecord['kind']; input: Record<string, unknown>; context?: Record<string, unknown> }
// Older runtimes can omit batch/retry hints from list responses.
type ListHints = 'sourceBatchId' | 'retryOfTaskId' | 'retryTaskId' | 'canConcat'
export interface TaskSummary extends Omit<StoredSummary, ListHints>, Partial<Pick<StoredSummary, ListHints>> {
  liveProgress?: TaskLiveProgress | null
}
export type TaskListScope = 'all' | 'overview' | 'open' | 'attention' | 'inbox';
export interface TaskPage { items: TaskSummary[]; nextCursor: number | null; throughRevision: number }
