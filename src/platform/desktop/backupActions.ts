import { workspaceRequest, type WorkspaceJobProgress } from '../../api/workspace.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import type { BackupExportProgress } from '../../utils/backupExport.ts'
import { invokeHost } from './hostApi.ts'
import { getDesktopRuntime } from './runtime.ts'
import { flushProfileWrites } from '../web/profileStorage.ts'
import { WORKSPACE_BACKUP_PENDING_PREFIX } from '../../utils/storageKeys.ts'

export interface WorkspaceBackupReceipt { format: 'huiyu-workspace-backup-receipt'; version: 1; workspaceId: string; backupId: string; createdAt: string; revision: number; mediaCount: number }
export function workspaceBackupActive(): boolean { return getDesktopRuntime().bootstrap?.runtime?.workspace?.domains.includes('artwork') === true }
/** createdAt is the original operation start, not an exact snapshot timestamp:
 * a prepared retry may reuse an existing manifest or finish a later snapshot. */
export async function createWorkspaceBackup(signal?: AbortSignal, deliver?: (receipt: WorkspaceBackupReceipt, resumed: boolean) => void, onProgress?: (value: WorkspaceJobProgress) => void): Promise<WorkspaceBackupReceipt> {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace?.workspaceId || !workspace.principalId) throw new Error(tPlatformRuntime('bkWorkspaceDisconnected'))
  const identity = JSON.stringify([workspace.workspaceId, workspace.principalId])
  const storageKey = WORKSPACE_BACKUP_PENDING_PREFIX + identity
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const current = getDesktopRuntime().bootstrap?.runtime?.workspace
    if (JSON.stringify([current?.workspaceId, current?.principalId]) !== identity) throw new Error(tPlatformRuntime('bkConnChangedRetry'))
  }
  if (!navigator.locks?.request) throw new Error(tPlatformRuntime('bkNoCrossWindowBackup'))
  return navigator.locks.request(storageKey, { signal }, async () => {
    assertCurrent()
    await flushProfileWrites()
    assertCurrent()
    const stored = globalThis.localStorage.getItem(storageKey)
    const pending: { operationId: string; createdAt: string } = stored === null
      ? { operationId: crypto.randomUUID(), createdAt: new Date().toISOString() }
      : JSON.parse(stored)
    if (!pending || typeof pending.operationId !== 'string' || !/^[0-9a-f-]{36}$/.test(pending.operationId)
      || typeof pending.createdAt !== 'string' || !Number.isFinite(Date.parse(pending.createdAt))) throw new Error(tPlatformRuntime('bkMarkerCorrupt'))
    if (stored === null) globalThis.localStorage.setItem(storageKey, JSON.stringify(pending))
    type Result = { backupId: string; revision: number; mediaCount: number }
    type Operation = { operationId: string; kind: string; state: string; receipt?: Result & { operationId: string; kind: string } }
    const operation = stored === null ? null : await workspaceRequest<Operation | null>({ kind: 'getOperation', operationId: pending.operationId }, signal)
    assertCurrent()
    if (operation && (operation.operationId !== pending.operationId || operation.kind !== 'backup'
      || !['prepared', 'committed'].includes(operation.state))) throw new Error(tPlatformRuntime('bkOpMismatch'))
    let result: Result
    if (operation?.state === 'committed') {
      if (operation.receipt?.operationId !== pending.operationId || operation.receipt.kind !== 'backup') throw new Error(tPlatformRuntime('bkReceiptMismatch'))
      result = operation.receipt
    } else result = await workspaceRequest<Result>({ kind: 'backup', operationId: pending.operationId }, signal, onProgress)
    assertCurrent()
    const receipt = parseWorkspaceBackupReceipt({ format: 'huiyu-workspace-backup-receipt', version: 1,
      workspaceId: workspace.workspaceId, createdAt: pending.createdAt,
      backupId: result.backupId, revision: result.revision, mediaCount: result.mediaCount })
    if (deliver) {
      deliver(receipt, stored !== null)
      assertCurrent()
      // Delivery means the browser accepted the download trigger, not disk acceptance.
      if (globalThis.localStorage.getItem(storageKey) !== JSON.stringify(pending)) throw new Error(tPlatformRuntime('bkMarkerChanged'))
      globalThis.localStorage.removeItem(storageKey)
    }
    return receipt
  })
}
export function parseWorkspaceBackupReceipt(value: unknown): WorkspaceBackupReceipt {
  const record = value as Partial<WorkspaceBackupReceipt> | null
  const workspaceId = getDesktopRuntime().bootstrap?.runtime?.workspace?.workspaceId
  if (!record || record.format !== 'huiyu-workspace-backup-receipt' || record.version !== 1 || record.workspaceId !== workspaceId
    || typeof record.backupId !== 'string' || !/^[\w-]+$/.test(record.backupId) || !Number.isSafeInteger(record.revision)
    || !Number.isSafeInteger(record.mediaCount) || typeof record.createdAt !== 'string') throw new Error(tPlatformRuntime('bkWrongWorkspace'))
  return record as WorkspaceBackupReceipt
}
export async function createWorkspaceRestoreCandidate(receipt: WorkspaceBackupReceipt, signal?: AbortSignal, onProgress?: (value: WorkspaceJobProgress) => void): Promise<{ candidateId: string; revision: number; mediaCount: number }> {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace) throw new Error(tPlatformRuntime('bkWorkspaceDisconnected'))
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const current = getDesktopRuntime().bootstrap?.runtime?.workspace
    if (receipt.workspaceId !== workspace.workspaceId || current?.workspaceId !== workspace.workspaceId
      || current.runtimeEpoch !== workspace.runtimeEpoch || current.principalId !== workspace.principalId) {
      throw new Error(tPlatformRuntime('bkConnChangedVerify'))
    }
  }
  const key = WORKSPACE_BACKUP_PENDING_PREFIX + JSON.stringify([workspace.workspaceId,workspace.principalId,'restore',receipt.backupId])
  if (!navigator.locks?.request) throw new Error(tPlatformRuntime('bkNoCrossWindowRestore'))
  return navigator.locks.request(key,{signal},async () => {
    assertCurrent()
    const operationId = globalThis.localStorage.getItem(key) || crypto.randomUUID()
    globalThis.localStorage.setItem(key,operationId)
    const result = await workspaceRequest<{ candidateId: string; revision: number; mediaCount: number }>({ kind: 'restoreBackup', operationId, backupId: receipt.backupId },signal,onProgress)
    // A late success belongs to the original connection; keep its retry ID.
    assertCurrent()
    if (typeof result.candidateId !== 'string' || !/^[0-9a-f-]{36}$/.test(result.candidateId) || !Number.isSafeInteger(result.revision) || result.revision < 0 || !Number.isSafeInteger(result.mediaCount) || result.mediaCount < 0) throw new Error(tPlatformRuntime('bkRestoreReceiptInvalid'))
    if (globalThis.localStorage.getItem(key) === operationId) globalThis.localStorage.removeItem(key)
    return result
  })
}
export async function workspaceStorageHealth(): Promise<string> {
  const status = await workspaceRequest<{ revision: number; schemaVersion: number }>({ kind: 'status' })
  return tPlatformRuntime('bkHealthSummary', { revision: status.revision, schemaVersion: status.schemaVersion })
}
export async function collectWorkspaceGarbage(): Promise<number> {
  const result = await workspaceRequest<{ removed: number }>({ kind: 'collectGarbage', operationId: crypto.randomUUID() })
  return result.removed
}

interface ImageExportReply { cancelled?: boolean; job?: { operationId: string; state: string; progress?: BackupExportProgress; result?: { path: string; mediaCount: number }; error?: string } }
let imageExportActive = false
/** Native grants come from the folder picker; renderer paths are never accepted. */
export async function exportArtworkImages(signal: AbortSignal, progress: (value: BackupExportProgress) => void): Promise<string> {
  if (imageExportActive) throw new Error(tPlatformRuntime('bkExportBusy'))
  imageExportActive = true
  const workspaceId = getDesktopRuntime().bootstrap?.runtime?.workspace?.workspaceId
  const key = `aics_workspace_image_export_pending_v1:${workspaceId}`
  let operationId: string = crypto.randomUUID(), settled = false
  const call = (action: string) => invokeHost<ImageExportReply>('workspace_portable_backup', { action, operationId, workspaceId })
  let started = false, cancellation: Promise<unknown> | undefined
  const cancel = () => { if (started && !cancellation) cancellation = call('cancel').catch(() => {}) }
  signal.addEventListener('abort', cancel)
  try {
    signal.throwIfAborted()
    const pending = globalThis.localStorage.getItem(key)
    if (pending && !/^[0-9a-f-]{36}$/.test(pending)) throw new Error(tPlatformRuntime('bkExportRecoveryInvalid'))
    operationId = pending || operationId
    if (!pending) globalThis.localStorage.setItem(key, operationId)
    let reply = await call(pending ? 'status' : 'export-images')
    if (reply.cancelled) { settled = true; return tPlatformRuntime('bkExportCancelledDir') }
    started = true
    if (signal.aborted) cancel()
    while (reply.job && ['running', 'cancelling'].includes(reply.job.state)) {
      if (reply.job.operationId !== operationId) throw new Error(tPlatformRuntime('bkExportIdMismatch'))
      if (reply.job.progress) progress(reply.job.progress)
      await new Promise(resolve => setTimeout(resolve, 500))
      reply = await call('status')
    }
    if (reply.job?.operationId !== operationId) throw new Error(tPlatformRuntime('bkExportReceiptInvalid'))
    settled = ['succeeded', 'failed', 'cancelled'].includes(reply.job.state)
    if (reply.job.progress) progress(reply.job.progress)
    if (reply.job.state === 'cancelled') return tPlatformRuntime('bkExportStopped', { count: reply.job.progress?.completed ?? 0 })
    if (reply.job.state !== 'succeeded' || !reply.job.result) throw new Error(reply.job.error || tPlatformRuntime('bkExportUnconfirmed'))
    return tPlatformRuntime('bkExportDone', { count: reply.job.result.mediaCount, path: reply.job.result.path })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    if (message.includes('WORKSPACE_JOB_NOT_FOUND')) {
      settled = true
      throw new Error(tPlatformRuntime('bkExportGone'))
    }
    throw error instanceof Error ? error : new Error(message || tPlatformRuntime('bkExportUnconfirmed'))
  } finally {
    signal.removeEventListener('abort', cancel)
    await cancellation
    try { if (settled && globalThis.localStorage.getItem(key) === operationId) globalThis.localStorage.removeItem(key) }
    finally { imageExportActive = false }
  }
}
