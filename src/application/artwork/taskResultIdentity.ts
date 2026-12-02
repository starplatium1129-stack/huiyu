/** One received output keeps its artwork identity across every save entry point. */
export const taskArtworkId = (taskId: string, index: number) => `task-${taskId}-${index}`

export function parseRuntimeResultPath(url: string) {
  const match = /^\/api\/tasks\/v1\/([\w-]+)\/results\/(0|[1-9]\d*)$/.exec(url)
  return match && Number.isSafeInteger(Number(match[2])) ? { taskId: match[1], index: Number(match[2]) } : null
}

export const isRuntimeResultPath = (url: string) => parseRuntimeResultPath(url) !== null

/** Emitted only after observing a terminal response bound to the accepted job ID. */
export class AcceptedTaskTerminalError extends Error {
  constructor(readonly taskId: string, readonly status: 'failed' | 'cancelled', message: string) {
    super(message)
    this.name = status === 'cancelled' ? 'AbortError' : 'AcceptedTaskTerminalError'
  }
}

/** Definite pre-acceptance rejection, or a durable cancellation fence for this key. */
export class TaskSubmissionRejected extends Error {
  constructor(readonly requestKey: string, message: string, readonly code?: string) {
    super(message)
    this.name = 'TaskSubmissionRejected'
  }
}
