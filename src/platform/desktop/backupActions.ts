import { workspaceRequest, type WorkspaceJobProgress } from '../../api/workspace.ts'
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
  if (!workspace?.workspaceId || !workspace.principalId) throw new Error('本机工作区尚未连接。')
  const identity = JSON.stringify([workspace.workspaceId, workspace.principalId])
  const storageKey = WORKSPACE_BACKUP_PENDING_PREFIX + identity
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const current = getDesktopRuntime().bootstrap?.runtime?.workspace
    if (JSON.stringify([current?.workspaceId, current?.principalId]) !== identity) throw new Error('工作区连接已变化，请回到原工作区重试备份。')
  }
  if (!navigator.locks?.request) throw new Error('当前环境不支持跨窗口安全备份，请使用新版桌面应用。')
  return navigator.locks.request(storageKey, { signal }, async () => {
    assertCurrent()
    await flushProfileWrites()
    assertCurrent()
    const stored = globalThis.localStorage.getItem(storageKey)
    const pending: { operationId: string; createdAt: string } = stored === null
      ? { operationId: crypto.randomUUID(), createdAt: new Date().toISOString() }
      : JSON.parse(stored)
    if (!pending || typeof pending.operationId !== 'string' || !/^[0-9a-f-]{36}$/.test(pending.operationId)
      || typeof pending.createdAt !== 'string' || !Number.isFinite(Date.parse(pending.createdAt))) throw new Error('备份恢复标记异常，原标记已保留。')
    if (stored === null) globalThis.localStorage.setItem(storageKey, JSON.stringify(pending))
    type Result = { backupId: string; revision: number; mediaCount: number }
    type Operation = { operationId: string; kind: string; state: string; receipt?: Result & { operationId: string; kind: string } }
    const operation = stored === null ? null : await workspaceRequest<Operation | null>({ kind: 'getOperation', operationId: pending.operationId }, signal)
    assertCurrent()
    if (operation && (operation.operationId !== pending.operationId || operation.kind !== 'backup'
      || !['prepared', 'committed'].includes(operation.state))) throw new Error('备份操作身份不匹配，恢复标记已保留。')
    let result: Result
    if (operation?.state === 'committed') {
      if (operation.receipt?.operationId !== pending.operationId || operation.receipt.kind !== 'backup') throw new Error('备份回执身份不匹配，恢复标记已保留。')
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
      if (globalThis.localStorage.getItem(storageKey) !== JSON.stringify(pending)) throw new Error('备份恢复标记已变化，请重新读取。')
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
    || !Number.isSafeInteger(record.mediaCount) || typeof record.createdAt !== 'string') throw new Error('请选择属于当前本机工作区的备份凭证；旧网页备份需通过独立迁移导入。')
  return record as WorkspaceBackupReceipt
}
export async function createWorkspaceRestoreCandidate(receipt: WorkspaceBackupReceipt, signal?: AbortSignal, onProgress?: (value: WorkspaceJobProgress) => void): Promise<{ candidateId: string; revision: number; mediaCount: number }> {
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  if (!workspace) throw new Error('本机工作区尚未连接。')
  const assertCurrent = () => {
    signal?.throwIfAborted()
    const current = getDesktopRuntime().bootstrap?.runtime?.workspace
    if (receipt.workspaceId !== workspace.workspaceId || current?.workspaceId !== workspace.workspaceId
      || current.runtimeEpoch !== workspace.runtimeEpoch || current.principalId !== workspace.principalId) {
      throw new Error('工作区连接已变化，请回到原工作区继续校验。')
    }
  }
  const key = WORKSPACE_BACKUP_PENDING_PREFIX + JSON.stringify([workspace.workspaceId,workspace.principalId,'restore',receipt.backupId])
  if (!navigator.locks?.request) throw new Error('当前环境不支持跨窗口安全恢复，请使用新版桌面应用。')
  return navigator.locks.request(key,{signal},async () => {
    assertCurrent()
    const operationId = globalThis.localStorage.getItem(key) || crypto.randomUUID()
    globalThis.localStorage.setItem(key,operationId)
    const result = await workspaceRequest<{ candidateId: string; revision: number; mediaCount: number }>({ kind: 'restoreBackup', operationId, backupId: receipt.backupId },signal,onProgress)
    // A late success belongs to the original connection; keep its retry ID.
    assertCurrent()
    if (typeof result.candidateId !== 'string' || !/^[0-9a-f-]{36}$/.test(result.candidateId) || !Number.isSafeInteger(result.revision) || result.revision < 0 || !Number.isSafeInteger(result.mediaCount) || result.mediaCount < 0) throw new Error('恢复副本回执无效，续做标记已保留。')
    if (globalThis.localStorage.getItem(key) === operationId) globalThis.localStorage.removeItem(key)
    return result
  })
}
export async function workspaceStorageHealth(): Promise<string> {
  const status = await workspaceRequest<{ revision: number; schemaVersion: number }>({ kind: 'status' })
  return `本机工作区已连接 · 数据修订 ${status.revision} · 格式 ${status.schemaVersion}`
}
export async function collectWorkspaceGarbage(): Promise<number> {
  const result = await workspaceRequest<{ removed: number }>({ kind: 'collectGarbage', operationId: crypto.randomUUID() })
  return result.removed
}

interface ImageExportReply { cancelled?: boolean; job?: { operationId: string; state: string; progress?: BackupExportProgress; result?: { path: string; mediaCount: number }; error?: string } }
let imageExportActive = false
/** Native grants come from the folder picker; renderer paths are never accepted. */
export async function exportArtworkImages(signal: AbortSignal, progress: (value: BackupExportProgress) => void): Promise<string> {
  if (imageExportActive) throw new Error('已有原图导出正在进行，请先完成或取消。')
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
    if (pending && !/^[0-9a-f-]{36}$/.test(pending)) throw new Error('原图导出恢复编号无效，请保留原记录')
    operationId = pending || operationId
    if (!pending) globalThis.localStorage.setItem(key, operationId)
    let reply = await call(pending ? 'status' : 'export-images')
    if (reply.cancelled) { settled = true; return '未选择导出目录' }
    started = true
    if (signal.aborted) cancel()
    while (reply.job && ['running', 'cancelling'].includes(reply.job.state)) {
      if (reply.job.operationId !== operationId) throw new Error('原图导出操作编号不匹配')
      if (reply.job.progress) progress(reply.job.progress)
      await new Promise(resolve => setTimeout(resolve, 500))
      reply = await call('status')
    }
    if (reply.job?.operationId !== operationId) throw new Error('原图导出回执无效，请核对目标目录')
    settled = ['succeeded', 'failed', 'cancelled'].includes(reply.job.state)
    if (reply.job.progress) progress(reply.job.progress)
    if (reply.job.state === 'cancelled') return `已停止导出；已保存 ${reply.job.progress?.completed ?? 0} 张，已完成文件保留`
    if (reply.job.state !== 'succeeded' || !reply.job.result) throw new Error(reply.job.error || '原图导出尚未确认，请核对目标目录')
    return `已导出 ${reply.job.result.mediaCount} 张原图：${reply.job.result.path}`
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '')
    if (message.includes('WORKSPACE_JOB_NOT_FOUND')) {
      settled = true
      throw new Error('上次原图导出已不在运行，请核对目标目录后重新选择；已完成文件保留。')
    }
    throw error instanceof Error ? error : new Error(message || '原图导出尚未确认，请核对目标目录')
  } finally {
    signal.removeEventListener('abort', cancel)
    await cancellation
    try { if (settled && globalThis.localStorage.getItem(key) === operationId) globalThis.localStorage.removeItem(key) }
    finally { imageExportActive = false }
  }
}
