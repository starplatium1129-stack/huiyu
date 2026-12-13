import { flushProfileWrites, profileLocalStorage as localStorage, profileDraftStorage as sessionStorage } from '../platform/web/profileStorage.ts'
import { readChatArchive, withChatArchiveMutation } from '@/storage/chatArchiveRepository'
import { CHAT_ARCHIVE_KEY, serializeChatArchive } from '@/utils/chatArchive'
import { withArtworkMutation, collectImageReferences, readBrowserImageReferences } from '@/storage/artworkMutation'
import { withArtworkCleanup, assertArtworkCleanupCurrent, readArtworkCleanupImageReferences } from '@/storage/artworkSession'
import type { BackupExportProgress } from '@/utils/backupExport'
import { downloadBlob } from '@/utils/artworkDownload'
import { version as appVersion } from '../../package.json'
import { computed, ref, getCurrentInstance, onActivated, onDeactivated, onScopeDispose, type Ref } from 'vue'
import { confirmAction } from '@/composables/useConfirm'
import { readWebBackupLibrary, readWebBackupCleanup, readWebBackupImages, deleteWebBackupImages } from '../platform/web/profileBackupSource'
import { createWorkspaceBackup, parseWorkspaceBackupReceipt, createWorkspaceRestoreCandidate, workspaceBackupActive, workspaceStorageHealth, collectWorkspaceGarbage, type WorkspaceBackupReceipt } from '../platform/desktop/backupActions'
import { hostApi, invokeHost } from '../platform/desktop/hostApi'
import { getDesktopRuntime, getDesktopWindowRole, onDesktopRuntime } from '../platform/desktop/runtime'
import { registerMaintenanceParticipant } from '../platform/maintenanceParticipants'
import { captureBackupSource, useBackupImageExport } from './useWorkspaceTransfer'
import type { BackupFile, BackupSummary } from '@/utils/backupCore'
import {
  BACKUP_AT_KEY,
  BACKUP_SIZE_MESSAGE,
  MAX_BACKUP_BYTES,
  WORKSPACE_BACKUP_PENDING_PREFIX,
  cleanDeadLocalKeys,
  collectLiveLocalSettings,
} from '@/utils/storageKeys'
export type { BackupSummary } from '@/utils/backupCore'

interface PortableResult { workspaceId?: string; mediaCount?: number; path?: string }
interface PortableHostReply { cancelled?: boolean; activated?: boolean; job?: { operationId: string; kind: string; state: string; result?: PortableResult; error?: string; progress?: { phase: string; completed: number; total: number } } }
const portableCandidateKey = WORKSPACE_BACKUP_PENDING_PREFIX + 'portable-restore'
const portablePendingKey = WORKSPACE_BACKUP_PENDING_PREFIX + 'portable-operation'
const portableId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
let activeFileOperation = false

function usePortableBackup(busy: Ref<boolean>, flash: (message: string) => void) {
  const available = Boolean(hostApi())
  const phase = ref(''), notice = ref(''), cancelling = ref(false), candidate = ref<PortableResult | null>(null)
  const progress = computed(() => cancelling.value ? '正在取消，等待文件操作安全结束…' : phase.value)
  const detail = computed(() => progress.value || notice.value)
  let wakePoll: (() => void) | undefined
  let operation: string | null = null, controller: AbortController | null = null, disposed = false, activating = false
  try { const value = JSON.parse(globalThis.localStorage.getItem(portableCandidateKey) || 'null'); if (typeof value?.workspaceId === 'string') candidate.value = value } catch { /* Picker remains available if the remembered preview cannot be read. */ }
  const call = (action: string, extra = {}) => invokeHost<PortableHostReply>('workspace_portable_backup', { action, operationId: operation, ...extra })
  function cancel() {
    if (!controller || cancelling.value) return
    cancelling.value = true
    controller.abort()
    wakePoll?.()
  }
  function notify(message: string) {
    if (disposed) return
    // A native modal covers the global toast: keep its outcome in the panel too.
    notice.value = message
    flash(message)
  }
  const preparingActivation = (reason?: 'migration') => activating && reason === 'migration'
  const release = registerMaintenanceParticipant(async reason => { if (operation && !preparingActivation(reason)) throw new Error('完整备份正在处理，请先完成或取消。') })
  onScopeDispose(() => { disposed = true; cancel(); release() })
  async function run(action: 'export' | 'import') {
    if (busy.value || disposed || !available) return
    if (activeFileOperation) { flash('已有完整备份操作正在进行，请先完成或取消。'); return }
    activeFileOperation = true; busy.value = true; operation = crypto.randomUUID(); controller = new AbortController()
    const signal = controller.signal
    let settled = false, marker: string | null = null
    const lookup = async (command: 'status' | 'cancel') => {
      try { return await call(command) }
      catch (error) {
        // Tauri rejects Result::Err(String) with a string, not necessarily Error.
        // Only a definitive lookup rejection can retire this operation.
        if (/^WORKSPACE_JOB_NOT_FOUND(?::|$)/.test(errorMessage(error, ''))) {
          settled = true
          throw new Error('上次文件操作已不在运行，请核对目标文件后重新选择备份包；原工作区保留。')
        }
        throw new Error(`${cancelling.value ? '取消' : '备份'}结果尚未确认，请重新点击原操作核对进度。`)
      }
    }
    try {
      notice.value = ''
      phase.value = '正在准备完整备份操作…'
      await flushProfileWrites()
      signal.throwIfAborted()
      marker = globalThis.localStorage.getItem(portablePendingKey)
      let reply: PortableHostReply
      if (marker !== null) {
        let pending: { id?: string; action?: string } | null = null
        try { pending = JSON.parse(marker) } catch { /* Preserve unrecognized receipts. */ }
        if (typeof pending?.id !== 'string' || !portableId.test(pending.id) || (pending.action !== 'import' && pending.action !== 'export'))
          throw new Error('备份操作标记无效，已保留原记录。')
        operation = pending.id
        phase.value = '正在核对上次完整备份操作…'
        action = pending.action
        reply = await lookup('status')
      } else {
        phase.value = action === 'export' ? '正在创建一致的工作区快照…' : '请选择完整备份包…'
        const receipt = action === 'export' ? await createWorkspaceBackup(signal, () => {}, value => { phase.value = `准备备份 ${value.completed} / ${value.total}` }) : null
        signal.throwIfAborted()
        if (globalThis.localStorage.getItem(portablePendingKey) !== null) throw new Error('备份操作记录已变化，请核对最新操作。')
        marker = JSON.stringify({ id: operation, action })
        globalThis.localStorage.setItem(portablePendingKey, marker)
        reply = await call(action, { backupId: receipt?.backupId })
        if (reply?.cancelled === true && !reply.job) { settled = true; return }
      }
      let job = reply?.job, cancellationSent = false
      for (;;) {
        if (!job || job.operationId !== operation || job.kind !== `portable-${action}`)
          throw new Error('备份回执与原操作不匹配，已保留原记录。')
        if (job.state !== 'running' && job.state !== 'cancelling') break
        if (job.state === 'cancelling') { cancellationSent = true; cancelling.value = true }
        const current = job.progress
        phase.value = current?.phase === 'preparing-workspace' ? '正在准备恢复副本…' : current?.total
          ? `正在${action === 'export' ? '写出' : '读取并核验'}完整备份 ${current.completed} / ${current.total}` : '正在处理完整备份…'
        if (!signal.aborted || cancellationSent) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 700)
            wakePoll = () => { clearTimeout(timer); resolve() }
          })
          wakePoll = undefined
        }
        // One owner sends cancellation after admission and consumes its receipt:
        // a completed file can win the race, even if the next status call fails.
        const stop = signal.aborted && !cancellationSent
        if (stop) cancellationSent = true
        job = (await lookup(stop ? 'cancel' : 'status'))?.job
      }
      if (globalThis.localStorage.getItem(portablePendingKey) !== marker) throw new Error('备份操作记录已变化，请核对最新操作。')
      settled = job.state === 'failed' || job.state === 'cancelled'
      if (job.state === 'cancelled') { notify('已取消完整备份操作，原工作区保留'); return }
      const result = job.result
      if (job.state !== 'succeeded' || !result) throw new Error(job.error || '备份结果尚未确认，请保持程序打开并重试查询')
      if (action === 'import') {
        if (typeof result.workspaceId !== 'string' || !portableId.test(result.workspaceId)
          || typeof result.mediaCount !== 'number' || !Number.isSafeInteger(result.mediaCount) || result.mediaCount < 0)
          throw new Error('恢复副本回执不完整，已保留原操作，请重试核对。')
        // Keep the original operation queryable until its verified preview survives reload.
        try { globalThis.localStorage.setItem(portableCandidateKey, JSON.stringify(result)) }
        catch { throw new Error('恢复副本已核验，但预览标记未能保存；原工作区未改动，可重试从原操作取回预览。') }
        candidate.value = result
        settled = true
        notify(`完整备份已核验，共 ${result.mediaCount} 个媒体；可切换到恢复副本。`)
      } else {
        if (typeof result.path !== 'string' || !result.path.trim()) throw new Error('保存路径尚未确认，已保留原操作，请重试核对。')
        settled = true
        notify(`完整备份已保存：${result.path}`)
      }
    } catch (error) {
      if (signal.aborted && !marker && error === signal.reason) notify('已停止准备完整备份包，原工作区保留。')
      else notify(error instanceof Error ? error.message : '完整备份结果尚未确认，请重新点击原操作核对进度。')
    } finally {
      try { if (settled && globalThis.localStorage.getItem(portablePendingKey) === marker) globalThis.localStorage.removeItem(portablePendingKey) }
      catch { if (!disposed) flash('未能清理备份操作标记，下次将先核对原操作。') }
      finally { activeFileOperation = false; operation = null; controller = null; busy.value = false; phase.value = ''; cancelling.value = false }
    }
  }
  async function activate() {
    if (!candidate.value?.workspaceId || busy.value || disposed || activeFileOperation) return
    const selected = candidate.value
    if (!await confirmAction({ title: '切换到恢复的工作区？', message: '将打开已核验的恢复副本。当前工作区保留；恢复的历史任务不会自动重新生成。', confirmLabel: '切换工作区' })) return
    if (disposed || busy.value || activeFileOperation || candidate.value !== selected) return
    activeFileOperation = true; busy.value = true; activating = true; operation = crypto.randomUUID()
    try {
      const bootstrap = getDesktopRuntime().bootstrap
      const workspace = bootstrap?.runtime?.workspace
      if (!bootstrap || !workspace) throw new Error('工作区尚未连接，请恢复连接后再切换。')
      const { freezeMigrationSource, markMigrationActivation, reconcileMigrationAuthority } = await import('@/platform/web/migrationBarrier')
      await freezeMigrationSource(async () => {
        const current = getDesktopRuntime()
        if (disposed || current.connection !== 'ready' || current.bootstrap?.runtime?.workspace?.runtimeEpoch !== workspace.runtimeEpoch) throw new Error('工作区连接已变化，请重新核对恢复副本。')
        markMigrationActivation({ migrationId: selected.workspaceId!, workspaceId: selected.workspaceId!, generation: workspace.generation,
          sourceProfileId: bootstrap.sourceProfileId, sourceOrigin: bootstrap.sourceOrigin, domains: ['artwork', 'settings', 'chat', 'draft'] })
        let activationError: unknown
        try {
          const reply = await call('activate', { workspaceId: selected.workspaceId })
          if (!reply.activated) throw new Error('切换结果尚未确认，请重新连接')
        } catch (error) { activationError = error }
        try { await reconcileMigrationAuthority() }
        catch (error) { throw new Error(`${error instanceof Error ? error.message : '工作区尚未确认'}${activationError instanceof Error ? ` ${activationError.message}` : ''}`) }
      })
      globalThis.localStorage.removeItem(portableCandidateKey)
      window.location.reload()
    } catch (error) { flash(error instanceof Error ? error.message : '工作区尚未切换') }
    finally { activeFileOperation = false; operation = null; activating = false; busy.value = false }
  }
  return { available, progress, detail, cancelling, candidate, run, cancel, activate, preparingActivation }
}

// Restores do not import the last-backup reminder timestamp.

function readLastBackupAt(): number {
  try {
    const value = Number(localStorage.getItem(BACKUP_AT_KEY))
    return Number.isFinite(value) && value > 0 ? value : 0
  } catch { return 0 }
}

async function collectSettings(check: () => void, signal: AbortSignal): Promise<Record<string, string>> {
  // 活键统一登记在 src/utils/storageKeys.ts：精确键 + 训练动态前缀。
  check()
  const settings = collectLiveLocalSettings(localStorage)
  const archive = await withChatArchiveMutation(() => { check(); return readChatArchive(undefined, signal) })
  check()
  return { ...settings, [CHAT_ARCHIVE_KEY]: serializeChatArchive(archive) }
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  return String(error ?? '').trim() || fallback
}

export function useBackup(onFlash: (msg: string) => void = () => {}) {
  const busy = ref(false)
  const portable = usePortableBackup(busy, onFlash)
  const pending = ref<BackupFile | null>(null)
  const pendingWorkspace = ref<WorkspaceBackupReceipt | null>(null)
  let cleanupController: AbortController | null = null
  onScopeDispose(registerMaintenanceParticipant(reason => {
    // The initiating atelier cleanup itself is not an unrelated backup writer.
    if ((busy.value && !portable.preparingActivation(reason) && !(cleanupController && getDesktopWindowRole() === 'atelier')) || pending.value || pendingWorkspace.value) throw new Error('BACKUP_BUSY')
  }))
  const desktopActive = ref(workspaceBackupActive())
  const removeRuntimeListener = onDesktopRuntime(() => { desktopActive.value = workspaceBackupActive() })
  onScopeDispose(removeRuntimeListener)
  const pendingName = ref('')
  const lastBackupAt = ref(readLastBackupAt())
  let fileRequest = 0
  const exportProgress = ref<BackupExportProgress | null>(null)
  const workspaceProgress = ref('')
  function updateWorkspaceProgress(value: import('../api/workspace').WorkspaceJobProgress) {
    exportProgress.value = { completed:value.completed,total:value.total }
    const bytes = value.phase === 'copying-file' || value.phase === 'resuming-file'
    const label = ({ snapshot:'正在保存记录快照', 'copying-media':'正在复制原图', 'copying-file':'正在复制文件', 'resuming-file':'正在核对断点', 'verifying-source':'正在核对备份原件', 'verifying-backup':'正在核对备份副本', 'verifying-media':'正在核对原图', cancelling:'正在取消，等待文件操作安全结束' } as Record<string,string>)[value.phase] || '正在处理工作区'
    workspaceProgress.value = label + (value.total ? bytes ? `：${(value.completed/1048576).toFixed(1)} / ${(value.total/1048576).toFixed(1)} MiB` : `：${value.completed} / ${value.total}` : '…')
  }
  let exportController: AbortController | null = null
  let confirmingPartialBackup = false
  let disposed = false
  let viewActive = true
  let restoreConfirmation: AbortController | null = null
  let selectionController: AbortController | null = null
  let selectionSource: ReturnType<typeof captureBackupSource> | null = null
  function invalidateSelection() {
    fileRequest++
    restoreConfirmation?.abort()
    restoreConfirmation = null
    selectionController?.abort(); selectionController = null
    selectionSource?.release(); selectionSource = null
    pending.value = null; pendingWorkspace.value = null; pendingName.value = ''
  }
  if (getCurrentInstance()) {
    onActivated(() => { viewActive = true })
    onDeactivated(() => {
      viewActive = false
      if (confirmingPartialBackup) exportController?.abort()
      cleanupController?.abort()
      invalidateSelection()
    })
  }
  function cancelExport() { exportController?.abort(); cancelImageExport() }
  onScopeDispose(() => {
    disposed = true
    invalidateSelection()
    cleanupController?.abort()
    exportController?.abort()
  })
  const { imageExportProgress, exportImages, nativeImageExport, cancelExport: cancelImageExport } = useBackupImageExport({ busy, desktopActive, onFlash })

  async function exportBackup(): Promise<void> {
    if (busy.value || disposed || !viewActive) return
    busy.value = true
    onFlash('正在整理备份…')
    let source: ReturnType<typeof captureBackupSource> | undefined
    try {
      const controller = new AbortController()
      exportController = controller
      if (desktopActive.value) {
        exportProgress.value = { completed: 0, total: 0 }
        workspaceProgress.value = '正在准备工作区备份…'
        let resumed = false
        const receipt = await createWorkspaceBackup(controller.signal, (value, retrying) => {
          controller.signal.throwIfAborted()
          downloadBlob(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), `huiyu-backup-${value.backupId}.json`)
          resumed = retrying
        }, updateWorkspaceProgress)
        controller.signal.throwIfAborted()
        lastBackupAt.value = Date.parse(receipt.createdAt)
        let reminderWarning = ''
        try { localStorage.setItem(BACKUP_AT_KEY, String(lastBackupAt.value)) }
        catch { reminderWarning = '备份提醒时间未能更新；已完成的备份不受影响。' }
        onFlash(`${resumed ? '已续取或续做上次备份' : '工作区备份完成'}，包含 ${receipt.mediaCount} 个原始媒体；恢复凭证已开始下载。`
          + (resumed ? '提醒沿用原操作发起时间，不能据此确认快照时刻；如需包含最新修改，请再次新建备份。' : '') + reminderWarning)
        return
      }
      source = captureBackupSource(controller, false)
      const { check } = source
      check()
      exportProgress.value = { completed: 0, total: 0 }
      const { buildBackupBlob } = await import('@/utils/backupExport')
      check()
      const snapshot = await withArtworkMutation(async () => {
        check()
        const [library, images] = await Promise.all([readWebBackupLibrary(), readWebBackupImages()])
        check()
        const settings = await collectSettings(check, controller.signal)
        check()
        return { ...library, images, settings }
      })
      check()
      const { blob, summary: info } = await buildBackupBlob({
        appVersion, createdAt: new Date().toISOString(), history: snapshot.history,
        projects: snapshot.projects, settings: snapshot.settings,
      }, snapshot.images, {
        signal: controller.signal,
        onProgress: progress => { if (!controller.signal.aborted) exportProgress.value = progress },
      })
      check()
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16)
      if (info.missingImages) {
        if (!viewActive) return
        exportProgress.value = null
        confirmingPartialBackup = true
        let approved: boolean
        try {
          approved = await confirmAction({
            title: '备份缺少原图',
            message: `这份备份缺少 ${info.missingImages} 张原图。可下载其余内容作为应急副本，但它不能还原缺失的图片，也不会更新上次完整备份时间。`,
            confirmLabel: '下载不完整备份', danger: false, signal: controller.signal,
          })
        } finally { confirmingPartialBackup = false }
        check()
        if (!viewActive) return
        if (!approved) { onFlash('未下载不完整备份，上次备份时间未更新'); return }
        downloadBlob(blob, `aics-backup-partial-${stamp}.json`)
        onFlash(`不完整备份已开始下载，缺少 ${info.missingImages} 张原图。上次备份时间未更新。`)
        return
      }
      // Only a complete, importable backup may cause timestamp/dead-key updates.
      downloadBlob(blob, `aics-backup-${stamp}.json`)
      check()
      const removedDead = cleanDeadLocalKeys(localStorage)
      lastBackupAt.value = Date.now()
      try { localStorage.setItem(BACKUP_AT_KEY, String(lastBackupAt.value)) } catch {}
      onFlash(`备份文件已生成并开始下载，请确认文件已保存：${info.history} 条记录 · ${info.images} 张图片 · ${Math.max(1, Math.round(blob.size / 1024))} KB`
        + (removedDead ? ` · 已清理 ${removedDead} 个废弃存储键` : ''))
    } catch (e) {
      if (disposed) return
      if (exportController?.signal.aborted) {
        const reason: unknown = exportController.signal.reason
        onFlash(reason instanceof Error && reason.name !== 'AbortError' ? reason.message : desktopActive.value ? '已取消备份，已复制进度保留，可继续原操作。' : '已取消备份，未生成文件，原有作品未改动')
      }
      else {
        console.error('backup export failed', e)
        onFlash('备份失败：' + errorMessage(e, '请检查浏览器存储'))
      }
    } finally {
      source?.release()
      exportController = null
      exportProgress.value = null
      workspaceProgress.value = ''
      busy.value = false
    }
  }

  async function loadFile(file: File): Promise<BackupSummary | null> {
    if (!file || busy.value || disposed || !viewActive) return null
    invalidateSelection()
    const request = fileRequest
    if (file.size > MAX_BACKUP_BYTES) {
      onFlash(BACKUP_SIZE_MESSAGE)
      return null
    }
    const desktop = desktopActive.value
    const controller = new AbortController(), source = captureBackupSource(controller, desktop)
    selectionController = controller; selectionSource = source
    try {
      source.check()
      const text = await file.text()
      if (request !== fileRequest) return null
      source.check()
      const raw: unknown = JSON.parse(text)
      if (desktop) {
        const receipt = parseWorkspaceBackupReceipt(raw)
        pendingWorkspace.value = receipt; pendingName.value = file.name
        return { history: 0, projects: 0, images: receipt.mediaCount, settings: 0 }
      }
      const { normalizeBackup, summarizeBackup } = await import('@/utils/backupCore')
      if (request !== fileRequest) return null
      source.check()
      const normalized = normalizeBackup(raw)
      pending.value = normalized
      pendingName.value = file.name
      return summarizeBackup(pending.value)
    } catch (e) {
      if (request !== fileRequest) return null
      invalidateSelection()
      onFlash('无法读取备份：' + errorMessage(e, '文件已损坏'))
      return null
    }
  }

  function discard() { if (!busy.value) invalidateSelection() }

  async function restore(mode: 'replace' | 'merge'): Promise<boolean> {
    if (busy.value || disposed || !viewActive || restoreConfirmation) return false
    const selected = pending.value
    const workspace = pendingWorkspace.value
    const request = fileRequest
    const current = () => !disposed && viewActive && request === fileRequest
      && pending.value === selected && pendingWorkspace.value === workspace
    let source: ReturnType<typeof captureBackupSource> | undefined
    let started = false, restored = false, reloadScheduled = false
    const refreshFailed = (changed = false) => {
      busy.value = false
      if (!disposed) onFlash(changed ? '恢复已提交到原资料，连接已变化；请回到原资料核对，当前页面未自动刷新' : '恢复已完成，但自动刷新失败，请手动刷新页面')
    }
    try {
      if (!selectionSource || !selected && !workspace) return false
      selectionSource.check()
      const desktop = desktopActive.value
      // This operation owns its source after acceptance, independently of the preview.
      const restoreController = new AbortController()
      source = captureBackupSource(restoreController, desktop)
      const { check, signal } = source
      check()
      if (desktop) {
        if (!workspace) return false
        busy.value = true; started = true
        exportController = restoreController
        exportProgress.value = { completed: 0, total: 0 }
        const candidate = await createWorkspaceRestoreCandidate(workspace,signal,updateWorkspaceProgress)
        check()
        if (current()) {
          invalidateSelection()
          onFlash(`恢复副本已验证：${candidate.candidateId}。当前工作区保持不变，可在维护切换时选择该副本。`)
        }
        return true
      }
      if (!selected) return false
      const replace = mode === 'replace'
      if (replace) {
        const confirmation = new AbortController()
        restoreConfirmation = confirmation
        try {
          const approved = await confirmAction({
            title: '覆盖本地数据？',
            message: `将使用「${pendingName.value}」替换当前历史和项目。原图会保留；建议先导出备份，或改用合并恢复。`,
            confirmLabel: '覆盖', danger: true, signal: AbortSignal.any([confirmation.signal, signal]),
          })
          check()
          if (!approved || confirmation.signal.aborted || !current() || busy.value) return false
        } finally { if (restoreConfirmation === confirmation) restoreConfirmation = null }
      }
      busy.value = true; started = true
      onFlash(replace ? '正在覆盖恢复…' : '正在合并恢复…')
      const { restoreBackupData } = await import('@/storage/backupRestore')
      check()
      await restoreBackupData(selected, replace, { check, signal })
      restored = true
      check()
      if (current()) {
        invalidateSelection()
        onFlash((replace ? '覆盖' : '合并') + '恢复完成，即将刷新页面…')
      }
      const acceptedSource = source
      setTimeout(() => {
        try { acceptedSource.check() }
        catch { refreshFailed(true); acceptedSource.release(); return }
        try { window.location.reload() } catch { refreshFailed() }
        finally { acceptedSource.release() }
      }, 700)
      reloadScheduled = true
      return true
    } catch (e) {
      console.error(restored ? 'backup restored but refresh failed' : 'backup restore failed', e)
      if (restored) refreshFailed(Boolean(source?.signal.aborted))
      else if (current()) onFlash(workspace && source?.signal.aborted ? '已取消恢复副本校验；原工作区和已复制进度保留，可继续校验。' : (workspace ? '恢复校验失败：' : '恢复失败：') + errorMessage(e, '备份数据无效'))
      return restored
    } finally {
      if (!reloadScheduled) source?.release()
      if (workspace) { exportController = null; exportProgress.value = null; workspaceProgress.value = '' }
      if (started && (!reloadScheduled || disposed)) busy.value = false
    }
  }

  /** 存储体检：历史条数、图片体积、配额占用 */
  async function healthCheck(): Promise<string> {
    let source: ReturnType<typeof captureBackupSource> | undefined
    try {
      if (desktopActive.value) { const message = await workspaceStorageHealth(); onFlash(message); return message }
      const { inspectStorageHealth, summarizeStorageHealth } = await import('@/utils/storageHealth')
      source = captureBackupSource(new AbortController(), false)
      const { history, images, referenced } = await readCleanupState(source.check)
      const bytes = (images || []).reduce((sum, r) => sum + (Number(r.size) || 0), 0)
      const mb = (bytes / 1024 / 1024).toFixed(1)

      let quota: StorageEstimate | null = null
      try {
        quota = await navigator.storage?.estimate?.() || null
      } catch {}

      source.check()
      const report = inspectStorageHealth(history, images, { quota, protectedImageIds: referenced })
      const msg = `存储体检：${summarizeStorageHealth(report)} · 图片 ${mb} MB`
        + (report.ok && !report.orphanImageIds.length ? ' · 正常' : '')
      onFlash(msg)
      return msg
    } catch (e) {
      onFlash('存储体检失败：' + errorMessage(e, '请检查浏览器存储'))
      return ''
    } finally { source?.release() }
  }

  async function readCleanupState(check: () => void) {
    check()
    const { history, projects, trash, quarantine, images } = await readWebBackupCleanup()
    const referenced = collectImageReferences([history, projects, trash, quarantine, ...await readBrowserImageReferences(localStorage, sessionStorage, check), ...readArtworkCleanupImageReferences()])
    check()
    return { history, referenced, images }
  }

  /** Confirmation authorizes only these IDs, never later-created images. Acquire
   * exclusive document access, then the existing writer lock, and rescan before
   * deleting. Other tabs' session-only drafts cannot be safely guessed at.
   */
  async function cleanOrphanImages(): Promise<number> {
    if (busy.value || disposed || !viewActive) return 0
    busy.value = true
    const controller = new AbortController()
    cleanupController = controller
    const source = captureBackupSource(controller, desktopActive.value)
    try {
      source.check()
      if (desktopActive.value) {
        const removed = await collectWorkspaceGarbage()
        if (!disposed && viewActive && !controller.signal.aborted) onFlash(`本次已清理 ${removed} 个过期且无引用的媒体对象；工作区分批处理，可再次清理。`)
        return removed
      }
      const snapshot = await readCleanupState(source.check)
      controller.signal.throwIfAborted()
      const candidates = new Set(snapshot.images.filter(record => !snapshot.referenced.has(record.id)).map(record => record.id))
      if (!candidates.size) { onFlash('没有需要清理的孤儿图片'); return 0 }
      if (!(await confirmAction({
        title: `清理 ${candidates.size} 张未引用图片`,
        message: '请先备份并保存草稿，完成其他窗口的生成与保存操作。确认后会重新检查引用；新保存或新建的图片不会按旧名单删除。',
        confirmLabel: '继续清理',
        danger: true, signal: controller.signal,
      }))) return 0
      controller.signal.throwIfAborted()
      const removed = await withArtworkCleanup(async () => {
        const current = await readCleanupState(source.check)
        controller.signal.throwIfAborted()
        const ids = current.images.filter(record => candidates.has(record.id) && !current.referenced.has(record.id)).map(record => record.id)
        assertArtworkCleanupCurrent(); source.check()
        if (ids.length) await deleteWebBackupImages(ids, source.check)
        return ids.length
      }, controller.signal)
      if (!disposed && viewActive && !controller.signal.aborted) onFlash(removed ? `已清理 ${removed} 张孤儿图片` : '图片引用已变化，无需清理；原图均已保留')
      return removed
    } catch (e) {
      if (!disposed && viewActive && !controller.signal.aborted) onFlash('清理失败：' + errorMessage(e, '请重试'))
      return 0
    } finally {
      source.release()
      cleanupController = null
      busy.value = false
    }
  }

  const BACKUP_REMIND_DAYS = 7
  const backupStale = computed(() => !lastBackupAt.value || Date.now() - lastBackupAt.value > BACKUP_REMIND_DAYS * 24 * 60 * 60 * 1000)
  const backupReminder = computed(() => {
    const last = lastBackupAt.value
    if (!last) return '尚未备份，建议导出备份'
    return `距上次备份 ${Math.max(0, Math.floor((Date.now() - last) / (24 * 60 * 60 * 1000)))} 天，建议导出备份`
  })

  return { portable, busy, desktopActive, exportProgress, workspaceProgress, imageExportProgress, nativeImageExport, cancelExport, pending, pendingWorkspace, pendingName, lastBackupAt, backupStale, backupReminder, exportBackup, exportImages, loadFile, discard, restore, healthCheck, cleanOrphanImages }
}
