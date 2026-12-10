import { hostApi, invokeHost } from './hostApi'
import { desktopRuntimeIdentity, getDesktopRuntime, getDesktopWindowRole } from './runtime'

export function hasNativeStudioVideoSave(): boolean {
  return !!hostApi() && getDesktopWindowRole() === 'atelier'
}

type Reply = {
  cancelled?: boolean
  job?: {
    kind: string; operationId: string; state: string; error?: string
    result?: { saved?: boolean }
    progress?: { completed: number; total: number }
  }
}

export async function saveStudioVideo(
  projectId: string, exportId: string, versionId: string,
  signal: AbortSignal, progress: (completed: number, total: number) => void,
): Promise<boolean> {
  const state = getDesktopRuntime(), workspace = state.bootstrap?.runtime?.workspace
  if (state.connection !== 'ready' || !workspace) throw new Error('工作区未连接，请重新打开成片。')
  const identity = desktopRuntimeIdentity(), operationId = crypto.randomUUID()
  const call = (action: string, extra = {}) =>
    invokeHost<Reply>('workspace_portable_backup', { action, operationId, ...extra }).catch((error: unknown) => {
      throw error instanceof Error ? error : new Error(typeof error === 'string' ? error : '未能确认另存操作，请检查目标文件。')
    })
  signal.throwIfAborted()
  let reply = await call('save-studio-video', {
    workspaceId: workspace.workspaceId,
    studioVideo: { projectId, exportId, versionId, runtimeEpoch: workspace.runtimeEpoch },
  })
  if (reply.cancelled) return false
  let cancelSent = false
  for (;;) {
    const job = reply.job
    if (job?.operationId !== operationId || job.kind !== 'studio-video-save')
      throw new Error('另存回执不匹配，请检查目标文件。')
    if (job.state === 'succeeded' && job.result?.saved === true) return true
    if (job.state === 'cancelled') return false
    if (!['running', 'cancelling'].includes(job.state)) throw new Error(job.error || '未能确认成片已保存。')
    if (!cancelSent && (signal.aborted || desktopRuntimeIdentity() !== identity)) {
      cancelSent = true
      reply = await call('cancel')
      continue
    }
    if (!signal.aborted && job.progress) progress(job.progress.completed, job.progress.total)
    await new Promise(resolve => setTimeout(resolve, 300))
    reply = await call('status')
  }
}
