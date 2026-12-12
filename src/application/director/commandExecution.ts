import type { DirectorAction, DirectorPlan } from './commandPlan.ts'

export interface DirectorOutput {
  taskId?: string
  resultUrl?: string
  label?: string
}
export type DirectorStepStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'
export interface DirectorStepUpdate {
  action: DirectorAction
  status: DirectorStepStatus
  progress: number | null
  message?: string
  output?: DirectorOutput
}
export interface DirectorRunContext {
  signal: AbortSignal
  prior: Readonly<Partial<Record<DirectorAction, DirectorOutput>>>
  progress(value: number | null, message?: string): void
  /** Register a native cancellation callback as soon as a durable job exists. */
  cancelWith(cancel: () => void | Promise<void>): void
}
export type DirectorExecutors = Record<DirectorAction, (plan: DirectorPlan, context: DirectorRunContext) => Promise<DirectorOutput>>

async function acknowledgeCancellation(result: Promise<boolean> | undefined): Promise<boolean> {
  if (!result) return true
  return new Promise(resolve => {
    const deadline = setTimeout(() => resolve(false), 2500)
    void result.then(ok => { clearTimeout(deadline); resolve(ok) })
  })
}

export async function executeDirectorPlan(
  plan: DirectorPlan, executors: DirectorExecutors, signal: AbortSignal, update: (value: DirectorStepUpdate) => void,
) {
  // The editor remains live, but only the user's confirmed snapshot can run.
  const confirmed = { ...plan, actions: [...plan.actions] }
  const prior: Partial<Record<DirectorAction, DirectorOutput>> = {}
  for (const action of confirmed.actions) {
    signal.throwIfAborted()
    let dispatchCancel: (() => void | Promise<void>) | undefined
    let cancellation: Promise<boolean> | undefined
    const stop = () => {
      const cancel = dispatchCancel
      if (cancel && !cancellation) cancellation = Promise.resolve().then(cancel).then(() => true, () => false)
    }
    signal.addEventListener('abort', stop, { once: true })
    update({ action, status: 'running', progress: null })
    try {
      signal.throwIfAborted()
      const output = await executors[action](confirmed, {
        signal, prior: Object.freeze({ ...prior }),
        progress(value, message) {
          if (!signal.aborted) update({
            action, status: 'running',
            progress: typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null,
            message,
          })
        },
        cancelWith(cancel) {
          dispatchCancel = cancel
          if (signal.aborted) stop()
        },
      })
      signal.throwIfAborted()
      prior[action] = output
      update({ action, status: 'succeeded', progress: 1, output })
    } catch (error) {
      if (signal.aborted) {
        stop()
        const confirmedStop = await acknowledgeCancellation(cancellation)
        update({
          action, status: 'cancelled', progress: null,
          message: confirmedStop
            ? dispatchCancel ? '已停止后续步骤，已向当前任务提交取消请求' : '已停止后续步骤'
            : '后续步骤已停止，当前任务请到任务中心核对',
        })
      } else {
        update({ action, status: 'failed', progress: null, message: error instanceof Error ? error.message : '步骤执行失败' })
      }
      throw error
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }
  return prior
}
