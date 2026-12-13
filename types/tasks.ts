type TaskStatus = 'queued' | 'submitting' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';
type TaskRecovery = 'normal' | 'reconciling' | 'unknown' | 'interrupted';
interface TaskResultRef { alias: string; sha256: string; bytes: number; mime: string; index: number }
/** Live provider feedback is attached to HTTP reads; it is not a durable task revision. */
export interface TaskLiveProgress {
  value: number | null; message: string; currentNode: string | null; elapsedSeconds: number;
  previewVersion?: string
  previewDataUrl?: string | null;
}
export interface TaskRecord {
  taskId: string; workspaceId: string; principalId: string; requestKey: string; requestFingerprint: string;
  kind: 'generation' | 'anima' | 'creative' | 'qwen' | 'keyframe' | 'moss' | 'manga' | 'lineart' | 'video' | 'batch';
  provider: string; providerFingerprint: string; upstreamId: string | null;
  status: TaskStatus; recoveryState: TaskRecovery; revision: number; runtimeEpoch: string;
  createdAt: number; updatedAt: number; submissionIntentAt: number | null;
  submissionObservedAt: number | null; cancelRequestedAt: number | null;
  upstreamSettled: boolean; executionDeadline: number; input: Record<string, unknown>; inputMediaRefs: string[];
  resultState: 'none' | 'collecting' | 'available' | 'unavailable'; resultRefs: TaskResultRef[];
  deliveryState: 'unseen' | 'seen' | 'saved' | 'discarded'; errorCode: string | null;
  metadata: Record<string, unknown>; checkpoint: Record<string, unknown> | null;
  parentBatchId: string | null; stepIndex: number | null;
  liveProgress?: TaskLiveProgress | null;
}
export interface TaskSubmission { requestKey: string; kind: TaskRecord['kind']; input: Record<string, unknown>; context?: Record<string, unknown> }
/** List rows omit recipes and checkpoints; fetch the task before displaying its result. */
export interface TaskSummary extends Omit<TaskRecord, 'input' | 'inputMediaRefs' | 'metadata' | 'checkpoint' | 'requestFingerprint' | 'providerFingerprint'> {
  sourceBatchId?: string | null;
  retryOfTaskId?: string | null;
  retryTaskId?: string | null;
  canConcat?: boolean;
}
export type TaskListScope = 'all' | 'overview' | 'open' | 'attention' | 'inbox';
export interface TaskPage { items: TaskSummary[]; nextCursor: number | null; throughRevision: number }
