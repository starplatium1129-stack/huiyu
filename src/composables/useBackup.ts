import { galleryBackupsText as t, type GalleryBackupsMessageKey } from '@/i18n/galleryBackups'
import { profileLocalStorage as localStorage, profileDraftStorage as sessionStorage } from '../platform/web/profileStorage.ts'
import { readChatArchive, withChatArchiveMutation } from '@/storage/chatArchiveRepository'
import { CHAT_ARCHIVE_KEY, serializeChatArchive } from '@/utils/chatArchive'
import { withArtworkMutation, collectImageReferences, readBrowserImageReferences } from '@/storage/artworkMutation'
import { withArtworkCleanup, assertArtworkCleanupCurrent, readArtworkCleanupImageReferences } from '@/storage/artworkSession'
import type { BackupExportProgress } from '@/utils/backupExport'
import { downloadBlob } from '@/utils/artworkDownload'
import { version as appVersion } from '../../package.json'
import { computed, ref, getCurrentInstance, onActivated, onDeactivated, onScopeDispose } from 'vue'
import { confirmAction } from '@/composables/useConfirm'
import { readWebBackupLibrary, readWebBackupCleanup, readWebBackupImages, deleteWebBackupImages } from '../platform/web/profileBackupSource'
import { createWorkspaceBackup, parseWorkspaceBackupReceipt, createWorkspaceRestoreCandidate, workspaceBackupActive, workspaceStorageHealth, collectWorkspaceGarbage, type WorkspaceBackupReceipt } from '../platform/desktop/backupActions'
import { getDesktopWindowRole, onDesktopRuntime } from '../platform/desktop/runtime'
import { registerMaintenanceParticipant } from '../platform/maintenanceParticipants'
import { captureBackupSource, useBackupImageExport } from './useWorkspaceTransfer'
import type { BackupFile, BackupSummary } from '@/utils/backupCore'
import {
  BACKUP_AT_KEY,
  MAX_BACKUP_BYTES,
  cleanDeadLocalKeys,
  collectLiveLocalSettings,
} from '@/utils/storageKeys'
export type { BackupSummary } from '@/utils/backupCore'

const progressLabels: Readonly<Partial<Record<string, GalleryBackupsMessageKey>>> = {
  'snapshot': 'savingSnapshot',
  'copying-media': 'copyingOriginals',
  'copying-file': 'copyingFile',
  'resuming-file': 'checkingResume',
  'verifying-source': 'verifyingSource',
  'verifying-backup': 'verifyingCopy',
  'verifying-media': 'verifyingMedia',
  'cancelling': 'waitingForFile',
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
  const pending = ref<BackupFile | null>(null)
  const pendingWorkspace = ref<WorkspaceBackupReceipt | null>(null)
  let cleanupController: AbortController | null = null
  onScopeDispose(registerMaintenanceParticipant(() => {
    // The initiating atelier cleanup itself is not an unrelated backup writer.
    if ((busy.value && !(cleanupController && getDesktopWindowRole() === 'atelier')) || pending.value || pendingWorkspace.value) throw new Error('BACKUP_BUSY')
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
    const label = t(progressLabels[value.phase] ?? 'processingWorkspace')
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
  const { imageExportProgress, exportImages, cancelExport: cancelImageExport } = useBackupImageExport({ busy, desktopActive, onFlash })

  async function exportBackup(): Promise<void> {
    if (busy.value || disposed || !viewActive) return
    busy.value = true
    onFlash(t('collectingBackup'))
    let source: ReturnType<typeof captureBackupSource> | undefined
    try {
      const controller = new AbortController()
      exportController = controller
      if (desktopActive.value) {
        exportProgress.value = { completed: 0, total: 0 }
        workspaceProgress.value = t('preparingWorkspace')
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
        catch { reminderWarning = t('reminderFailed') }
        onFlash(t(resumed ? 'resumedReceipt' : 'finishedReceipt', { count: receipt.mediaCount })
          + (resumed ? t('resumedReminder') : '') + reminderWarning)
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
            title: t('missingTitle'),
            message: t('missingDetail', { count: info.missingImages }),
            confirmLabel: t('downloadPartial'), danger: false, signal: controller.signal,
          })
        } finally { confirmingPartialBackup = false }
        check()
        if (!viewActive) return
        if (!approved) { onFlash(t('partialDeclined')); return }
        downloadBlob(blob, `aics-backup-partial-${stamp}.json`)
        onFlash(t('partialStarted', { count: info.missingImages }))
        return
      }
      // Only a complete, importable backup may cause timestamp/dead-key updates.
      downloadBlob(blob, `aics-backup-${stamp}.json`)
      check()
      const removedDead = cleanDeadLocalKeys(localStorage)
      lastBackupAt.value = Date.now()
      try { localStorage.setItem(BACKUP_AT_KEY, String(lastBackupAt.value)) } catch {}
      onFlash(t('backupDownload', { records: info.history, images: info.images, size: Math.max(1, Math.round(blob.size / 1024)) })
        + (removedDead ? t('removedKeys', { count: removedDead }) : ''))
    } catch (e) {
      if (disposed) return
      if (exportController?.signal.aborted) {
        const reason: unknown = exportController.signal.reason
        onFlash(reason instanceof Error && reason.name !== 'AbortError' ? reason.message : desktopActive.value ? t('resumeAfterCancel') : t('cancelledWeb'))
      }
      else {
        console.error('backup export failed', e)
        onFlash(t('backupFailed') + errorMessage(e, t('checkStorage')))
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
      onFlash(t('oversize'))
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
      onFlash(t('backupUnreadable') + errorMessage(e, t('damaged')))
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
      if (!disposed) onFlash(changed ? t('refreshSourceChanged') : t('refreshFailed'))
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
          onFlash(t('copyVerified', { id: candidate.candidateId }))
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
            title: t('overwriteTitle'),
            message: t('overwriteDetail', { name: pendingName.value }),
            confirmLabel: t('overwriteAction'), danger: true, signal: AbortSignal.any([confirmation.signal, signal]),
          })
          check()
          if (!approved || confirmation.signal.aborted || !current() || busy.value) return false
        } finally { if (restoreConfirmation === confirmation) restoreConfirmation = null }
      }
      busy.value = true; started = true
      onFlash(replace ? t('replacing') : t('merging'))
      const { restoreBackupData } = await import('@/storage/backupRestore')
      check()
      await restoreBackupData(selected, replace, { check, signal })
      restored = true
      check()
      if (current()) {
        invalidateSelection()
        onFlash(t(replace ? 'replaceDone' : 'mergeDone'))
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
      else if (current()) onFlash(workspace && source?.signal.aborted ? t('cancelledVerification') : (workspace ? t('verifyFailed') : t('restoreFailed')) + errorMessage(e, t('invalidBackup')))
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
      const msg = t('healthSummary', { summary: summarizeStorageHealth(report), size: mb })
        + (report.ok && !report.orphanImageIds.length ? t('healthy') : '')
      onFlash(msg)
      return msg
    } catch (e) {
      onFlash(t('healthFailed') + errorMessage(e, t('checkStorage')))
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
        if (!disposed && viewActive && !controller.signal.aborted) onFlash(t('removedMedia', { count: removed }))
        return removed
      }
      const snapshot = await readCleanupState(source.check)
      controller.signal.throwIfAborted()
      const candidates = new Set(snapshot.images.filter(record => !snapshot.referenced.has(record.id)).map(record => record.id))
      if (!candidates.size) { onFlash(t('noneToClean')); return 0 }
      if (!(await confirmAction({
        title: t('cleanTitle', { count: candidates.size }),
        message: t('cleanDetail'),
        confirmLabel: t('cleanAction'),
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
      if (!disposed && viewActive && !controller.signal.aborted) onFlash(removed ? t('cleaned', { count: removed }) : t('refsChanged'))
      return removed
    } catch (e) {
      if (!disposed && viewActive && !controller.signal.aborted) onFlash(t('cleanupFailed') + errorMessage(e, t('retry')))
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
    if (!last) return t('neverBackedUp')
    return t('backupAge', { days: Math.max(0, Math.floor((Date.now() - last) / (24 * 60 * 60 * 1000))) })
  })

  return { busy, desktopActive, exportProgress, workspaceProgress, imageExportProgress, cancelExport, pending, pendingWorkspace, pendingName, lastBackupAt, backupStale, backupReminder, exportBackup, exportImages, loadFile, discard, restore, healthCheck, cleanOrphanImages }
}
