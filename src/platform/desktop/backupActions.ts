import { workspaceRequest, type WorkspaceJobProgress } from '../../api/workspace.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import type { BackupExportProgress } from '../../utils/backupExport.ts'
import { invokeHost } from './hostApi.ts'
import { getDesktopRuntime } from './runtime.ts'
import { flushProfileWrites } from '../web/profileStorage.ts'

export interface WorkspaceBackupReceipt {
  format: 'huiyu-workspace-backup-receipt'
  version: 1
  workspaceId: string
  backupId: string
  createdAt: string
  revision: number
  mediaCount: number
}

export function workspaceBackupActive(): boolean {
  return getDesktopRuntime().bootstrap?.runtime?.workspace?.domains.includes('artwork') === true
}

export async function createWorkspaceBackup(
  signal?: AbortSignal,
  deliver?: (receipt: WorkspaceBackupReceipt, resumed: boolean) => void,
  onProgress?: (value: WorkspaceJobProgress) => void,
): Promise<WorkspaceBackupReceipt> {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace?.workspaceId || !workspace.principalId) throw new Error(tPlatformRuntime('bkWorkspaceDisconnected'))
  signal?.throwIfAborted()
  await flushProfileWrites()
  signal?.throwIfAborted()
  const createdAt = new Date().toISOString()
  const result = await workspaceRequest<{ backupId: string; revision: number; mediaCount: number }>(
    { kind: 'backup', operationId: crypto.randomUUID() },
    signal,
    onProgress,
  )
  signal?.throwIfAborted()
  const receipt = parseWorkspaceBackupReceipt({
    format: 'huiyu-workspace-backup-receipt',
    version: 1,
    workspaceId: workspace.workspaceId,
    createdAt,
    backupId: result.backupId,
    revision: result.revision,
    mediaCount: result.mediaCount,
  })
  if (deliver) deliver(receipt, false)
  return receipt
}

export function parseWorkspaceBackupReceipt(value: unknown): WorkspaceBackupReceipt {
  const record = value as Partial<WorkspaceBackupReceipt> | null
  const workspaceId = getDesktopRuntime().bootstrap?.runtime?.workspace?.workspaceId
  if (!record || record.format !== 'huiyu-workspace-backup-receipt' || record.version !== 1 || record.workspaceId !== workspaceId
    || typeof record.backupId !== 'string' || !/^[\w-]+$/.test(record.backupId) || !Number.isSafeInteger(record.revision)
    || !Number.isSafeInteger(record.mediaCount) || typeof record.createdAt !== 'string') {
    throw new Error(tPlatformRuntime('bkWrongWorkspace'))
  }
  return record as WorkspaceBackupReceipt
}

export async function createWorkspaceRestoreCandidate(
  receipt: WorkspaceBackupReceipt,
  signal?: AbortSignal,
  onProgress?: (value: WorkspaceJobProgress) => void,
): Promise<{ candidateId: string; revision: number; mediaCount: number }> {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace) throw new Error(tPlatformRuntime('bkWorkspaceDisconnected'))
  signal?.throwIfAborted()
  const result = await workspaceRequest<{ candidateId: string; revision: number; mediaCount: number }>(
    { kind: 'restoreBackup', operationId: crypto.randomUUID(), backupId: receipt.backupId },
    signal,
    onProgress,
  )
  signal?.throwIfAborted()
  if (typeof result.candidateId !== 'string' || !/^[0-9a-f-]{36}$/.test(result.candidateId)
    || !Number.isSafeInteger(result.revision) || result.revision < 0
    || !Number.isSafeInteger(result.mediaCount) || result.mediaCount < 0) {
    throw new Error(tPlatformRuntime('bkRestoreReceiptInvalid'))
  }
  return result
}

export async function workspaceStorageHealth(): Promise<string> {
  const status = await workspaceRequest<{ revision: number; schemaVersion: number }>({ kind: 'status' })
  return tPlatformRuntime('bkHealthSummary', { revision: status.revision, schemaVersion: status.schemaVersion })
}

export async function collectWorkspaceGarbage(): Promise<number> {
  const result = await workspaceRequest<{ removed: number }>({ kind: 'collectGarbage', operationId: crypto.randomUUID() })
  return result.removed
}

interface ImageExportReply {
  cancelled?: boolean
  job?: {
    operationId: string
    state: string
    progress?: BackupExportProgress
    result?: { path: string; mediaCount: number }
    error?: string
  }
}

let imageExportActive = false

/** Native grants come from the folder picker; renderer paths are never accepted. */
export async function exportArtworkImages(signal: AbortSignal, progress: (value: BackupExportProgress) => void): Promise<string> {
  if (imageExportActive) throw new Error(tPlatformRuntime('bkExportBusy'))
  imageExportActive = true
  const workspaceId = getDesktopRuntime().bootstrap?.runtime?.workspace?.workspaceId
  const operationId = crypto.randomUUID()
  const call = (action: string) => invokeHost<ImageExportReply>('workspace_portable_backup', { action, operationId, workspaceId })
  let started = false
  let cancellation: Promise<unknown> | undefined
  const cancel = () => { if (started && !cancellation) cancellation = call('cancel').catch(() => {}) }
  signal.addEventListener('abort', cancel)
  try {
    signal.throwIfAborted()
    let reply = await call('export-images')
    if (reply.cancelled) return tPlatformRuntime('bkExportCancelledDir')
    started = true
    if (signal.aborted) cancel()
    while (reply.job && ['running', 'cancelling'].includes(reply.job.state)) {
      if (reply.job.progress) progress(reply.job.progress)
      await new Promise(resolve => setTimeout(resolve, 500))
      reply = await call('status')
    }
    if (!reply.job) throw new Error(tPlatformRuntime('bkExportReceiptInvalid'))
    if (reply.job.progress) progress(reply.job.progress)
    if (reply.job.state === 'cancelled') return tPlatformRuntime('bkExportStopped', { count: reply.job.progress?.completed ?? 0 })
    if (reply.job.state !== 'succeeded' || !reply.job.result) throw new Error(reply.job.error || tPlatformRuntime('bkExportUnconfirmed'))
    return tPlatformRuntime('bkExportDone', { count: reply.job.result.mediaCount, path: reply.job.result.path })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    if (message.includes('WORKSPACE_JOB_NOT_FOUND')) throw new Error(tPlatformRuntime('bkExportGone'))
    throw error instanceof Error ? error : new Error(message || tPlatformRuntime('bkExportUnconfirmed'))
  } finally {
    signal.removeEventListener('abort', cancel)
    await cancellation
    imageExportActive = false
  }
}
