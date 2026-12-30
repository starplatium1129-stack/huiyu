import { workspaceRequest, type WorkspaceJobProgress } from '../../api/workspace.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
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
