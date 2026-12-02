import type { DesktopWorkspaceSession } from '../../types/desktop-bootstrap'
import { assertMigrationArtworkSourcesReady, bindMigrationCandidate, markMigrationActivation, migrationRecoveryPending, watchMigrationRecovery, reconcileMigrationAuthority, recoverMigrationAuthority } from '../platform/web/migrationBarrier'
import { prepareDesktopWorkspace, activateDesktopWorkspace, enableDesktopBundledUi } from '../platform/desktop/bootstrap'
import { getDesktopCapabilities } from '../platform/desktop/capabilities'
import { useTaskCenter } from './useTaskCenter'
import { flushProfileWrites } from '../platform/web/profileStorage'
import { registerMaintenanceParticipant } from '../platform/maintenanceParticipants'
import { onScopeDispose, ref, type Ref, computed } from 'vue'
import { workspaceRequest } from '@/api/workspace'
import type { BackupExportProgress } from '@/utils/backupExport'
import { buildArtworkFileName } from '@/utils/artworkDownload'
import { artworkRepository } from '@/storage/artworkRepository'
import { imgCount, imgPage } from '@/platform/web/imageStore'
import { readWebBackupImage } from '../platform/web/profileBackupSource'
import { exportArtworkImages, workspaceBackupActive } from '../platform/desktop/backupActions'
import { onDesktopRuntime, getDesktopRuntime, refreshDesktopRuntime } from '../platform/desktop/runtime'
import { imageMediaSession } from '../platform/imageMediaSession'
import { hostApi } from '@/platform/desktop/hostApi'

export function useWorkspaceMigration(onMessage: (message: string) => void) {
  const busy = ref(false), available = ref(false), progress = ref('')
  let migratingSource = false
  onScopeDispose(registerMaintenanceParticipant(reason => { if (busy.value && !(reason === 'migration' && migratingSource)) throw new Error('MIGRATION_BUSY') }))
  const recoveryPending = ref(migrationRecoveryPending())
  onScopeDispose(watchMigrationRecovery(() => { recoveryPending.value = migrationRecoveryPending() }))
  const bundledAvailable = ref(false), bundledVerified = ref(false)
  const tasks = useTaskCenter()
  let controller: AbortController | null = null
  let disposed = false
  const activating = ref(false)
  const canCancel = computed(() => busy.value && !activating.value && controller !== null)
  const unsubscribe = onDesktopRuntime(state => {
    available.value = state.connection === 'ready' && state.bootstrap?.windowRole === 'atelier'
      && !state.bootstrap.runtime?.workspace?.domains.includes('artwork')
    const workspace = state.bootstrap?.runtime?.workspace
    bundledAvailable.value = state.connection === 'ready' && state.bootstrap?.windowRole === 'atelier' && Boolean(workspace)
      && !workspace!.bundledUi && ['artwork', 'settings', 'chat', 'draft'].every(domain => workspace!.domains.includes(domain as 'artwork' | 'settings' | 'chat' | 'draft'))
    bundledVerified.value = state.bootstrap?.bundledUiAvailable === true
  })
  onScopeDispose(() => { disposed = true; unsubscribe(); controller?.abort() })
  async function migrate(resume = false) {
    if (disposed || busy.value) return
    if (recoveryPending.value) { onMessage('上次激活结果尚未确认，请先执行只读核对。'); return }
    const initial = getDesktopRuntime()
    const bootstrap = initial.bootstrap
    if (!bootstrap || initial.connection !== 'ready' || bootstrap.windowRole !== 'atelier' || tasks.activeCount.value) { onMessage('请等待进行中的任务结束后再迁移。'); return }
    try { assertMigrationArtworkSourcesReady() }
    catch (error) { onMessage(error instanceof Error ? error.message : '仍有未落稳的批量成片，请先恢复入册或下载原图，再迁移。'); return }
    const choose = (window as Window & { showDirectoryPicker?: (options: { mode: string; id: string }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker
    if (!choose) { onMessage('当前窗口不支持选择独立备份目录，请更新桌面 WebView2 后重试。'); return }
    const request = new AbortController()
    controller = request; busy.value = true
    const sourceIdentity = (value: NonNullable<typeof bootstrap>) => [value.windowId, value.sourceProfileId, value.sourceOrigin, value.runtime?.origin, value.runtime?.runtimeEpoch]
    const identity = JSON.stringify(sourceIdentity(bootstrap))
    const targetIdentity = () => { const target = getDesktopRuntime().bootstrap?.runtime?.workspace; return JSON.stringify([target?.workspaceId, target?.generation]) }
    const initialTarget = targetIdentity()
    function assertCurrent() {
      request.signal.throwIfAborted()
      const current = getDesktopRuntime()
      if (disposed || controller !== request || current.connection !== 'ready' || !current.bootstrap
        || current.bootstrap.windowRole !== 'atelier' || current.bootstrap.runtime?.workspace?.domains.includes('artwork') || JSON.stringify(sourceIdentity(current.bootstrap)) !== identity) throw new Error('工作区连接已变化，请重新开始迁移。')
      if (tasks.activeCount.value) throw new Error('请等待进行中的任务结束后再迁移。')
    }
    try {
      let directory: FileSystemDirectoryHandle
      try { directory = await choose.call(window, { mode: resume ? 'read' : 'readwrite', id: 'huiyu-migration-backup' }) } catch { return }
      assertCurrent()
      // Backup/export/import code is needed only after an explicit migration.
      const { migrateProfileToCandidate } = await import('../platform/web/migrationCoordinator')
      assertCurrent()
      if (targetIdentity() !== initialTarget) throw new Error('迁移目标已变化，请重新选择备份目录。')
      progress.value = '正在准备独立备份与来源盘点…'
      let candidate: DesktopWorkspaceSession | null | undefined
      const bridge = getDesktopCapabilities()
      migratingSource = true
      const result = await migrateProfileToCandidate({ sourceProfileId: bootstrap.sourceProfileId, expectedOrigin: bootstrap.sourceOrigin,
        backupDirectory: directory, signal: request.signal,
        prepareCandidate: async selection => {
          assertCurrent()
          const prepared = await prepareDesktopWorkspace(selection)
          assertCurrent()
          // An older coalesced handshake may still refer to the previous candidate.
          await refreshDesktopRuntime(true)
          assertCurrent()
          candidate = getDesktopRuntime().bootstrap?.runtime?.workspace
          const expected = prepared.runtime?.workspace
          if (prepared.connection !== 'ready' || !expected || !candidate
            || candidate.workspaceId !== expected.workspaceId || candidate.runtimeEpoch !== expected.runtimeEpoch || candidate.generation !== expected.generation
            || (selection.mode === 'resume' && selection.workspaceId && candidate.workspaceId !== selection.workspaceId)) throw new Error('迁移目标未确认，请保留备份并重试。')
          return { workspaceId: candidate.workspaceId, ...bindMigrationCandidate(getDesktopRuntime, workspaceRequest) }
        },
        resume,
        migrateCredential: async (reference, secret) => {
          if (!bridge?.writeChatCredential || !bridge.readChatCredential) return false
          await bridge.writeChatCredential(reference, secret)
          return await bridge.readChatCredential(reference) === secret
        },
        onProgress: (phase, completed, total) => { if (!disposed && !request.signal.aborted) progress.value = phase === 'verify' ? '正在核对原图与恢复副本…' : `正在迁移 ${completed} / ${total}` },
        activate: async status => {
          assertCurrent()
          const current = getDesktopRuntime().bootstrap?.runtime?.workspace
          if (!candidate || current?.workspaceId !== candidate.workspaceId || current.generation !== candidate.generation) throw new Error('迁移目标已变化，请重新核对后继续。')
          // Once native activation starts, retain the source barrier until its acknowledgment.
          activating.value = true; progress.value = '正在确认工作区切换，请稍候…'
          // Persist intent before invoke; a lost acknowledgment must not thaw old writers.
          markMigrationActivation({ migrationId: status.migrationId, workspaceId: candidate.workspaceId, generation: candidate.generation,
            sourceProfileId: bootstrap.sourceProfileId, sourceOrigin: bootstrap.sourceOrigin, domains: status.domains })
          let activationError: unknown
          try { await activateDesktopWorkspace(status.migrationId, false) } catch (error) { activationError = error }
          try { await reconcileMigrationAuthority() } catch (error) {
            const detail = error instanceof Error ? error.message : '激活结果尚未确认。'
            throw new Error(activationError instanceof Error ? `${detail} 本机确认：${activationError.message}` : detail, { cause: error })
          }
        },
      })
      if (!disposed) {
        onMessage(`迁移已完成，独立备份保存在 ${result.backupName}；旧资料继续保留。`)
        available.value = false
      }
    } catch (error) { if (!disposed) onMessage(request.signal.aborted && !activating.value ? '迁移已取消，原始资料与已导出的备份已保留。' : error instanceof Error ? error.message : '迁移未完成，原始资料与已导出的备份已保留。') }
    finally { migratingSource = false; if (controller === request) { busy.value = false; controller = null; activating.value = false; progress.value = '' } }
  }
  async function reconcile() {
    if (disposed || busy.value) return
    busy.value = true
    try {
      await recoverMigrationAuthority()
      if (!disposed) onMessage('已核对本机激活身份与各窗口资料连接，可以继续使用。')
    } catch (error) { if (!disposed) onMessage(error instanceof Error ? error.message : '激活结果仍未确认，请保留备份并联系维护人员。') }
    finally { busy.value = false; recoveryPending.value = migrationRecoveryPending() }
  }
  async function enableBundled() {
    if (busy.value || recoveryPending.value || !bundledVerified.value) return
    if (tasks.activeCount.value) { onMessage('请等待进行中的任务结束后再切换启动方式。'); return }
    busy.value = true
    try {
      await flushProfileWrites()
      await enableDesktopBundledUi()
      await refreshDesktopRuntime()
      onMessage('独立启动界面已准备好，下次启动桌面程序时生效。')
    } catch (error) { onMessage(error instanceof Error ? error.message : '启动方式尚未切换，当前入口继续保留。') }
    finally { busy.value = false }
  }
  return { available, bundledAvailable, bundledVerified, busy, canCancel, recoveryPending, reconcile, progress, migrate, enableBundled, cancel: () => { if (!activating.value) controller?.abort() } }
}

/** Each backup operation retains its source until its own completion or cancellation. */
export function captureBackupSource(controller: AbortController, desktop: boolean) {
  const repository = artworkRepository, session = imageMediaSession()
  const checkOwner = () => {
    if (repository !== artworkRepository || session !== imageMediaSession() || desktop !== workspaceBackupActive())
      controller.abort(new Error('备份来源连接已变化，请回到原资料后重新操作'))
  }
  const release = onDesktopRuntime(checkOwner)
  return { repository, release, signal: controller.signal, check: () => { checkOwner(); controller.signal.throwIfAborted() } }
}

interface ExportImage { id: string; name: string; created_at: string | number; blob?: Blob | null }
interface ExportPage { items: Array<{ imageId: string; title: string; timestamp: string | number | null }>; nextCursor: string | null; revision: number; total: number | null }
async function* backupImagePages(desktop: boolean, signal: AbortSignal): AsyncGenerator<{ entries: ExportImage[]; total: number }> {
  let cursor: string | null = null, revision: number | undefined, total = desktop ? 0 : await imgCount()
  do {
    signal.throwIfAborted()
    if (desktop) {
      const page: ExportPage = await workspaceRequest<ExportPage>(
        { kind: 'readArtworkExportPage', ...(cursor === null ? {} : { cursor, revision }) }, signal)
      if (!Number.isSafeInteger(page.revision) || page.revision < 0 || revision !== undefined && revision !== page.revision
        || !Array.isArray(page.items) || page.items.length > 64 || page.items.some(row => typeof row.imageId !== 'string' || !row.imageId)
        || page.nextCursor !== null && typeof page.nextCursor !== 'string') throw new Error('原图导出分页无效，请重新读取')
      revision = page.revision
      if (cursor === null) { if (!Number.isSafeInteger(page.total) || page.total! < 0) throw new Error('原图导出计数无效'); total = page.total! }
      yield { entries: page.items.map(row => ({ id: row.imageId, name: row.title, created_at: row.timestamp ?? '' })), total }
      if (page.nextCursor !== null && cursor !== null && page.nextCursor <= cursor) throw new Error('原图导出游标未前进')
      cursor = page.nextCursor
    } else {
      const page = await imgPage(cursor ?? undefined, 1)
      yield { entries: page.entries, total }
      cursor = page.nextCursor
    }
  } while (cursor !== null)
}

interface BackupImageExportOptions {
  busy: Ref<boolean>
  desktopActive: Readonly<Ref<boolean>>
  onFlash: (message: string) => void
}

/** Owns image downloads and URL lifetimes; backup/restore share the caller's busy gate. */
export function useBackupImageExport({ busy, desktopActive, onFlash }: BackupImageExportOptions) {
  const imageExportProgress = ref<BackupExportProgress | null>(null)
  let imageExportController: AbortController | null = null
  let disposed = false
  const nativeImageExport = Boolean(hostApi())
  const imageDownloadUrls = new Map<string, { timer: number; bytes: number }>()
  let downloadBytes = 0
  function releaseImageUrl(url: string) {
    const pending = imageDownloadUrls.get(url)
    window.clearTimeout(pending?.timer)
    downloadBytes -= pending?.bytes ?? 0
    imageDownloadUrls.delete(url)
    URL.revokeObjectURL(url)
  }
  function cancelExport() { imageExportController?.abort() }
  // Deactivation keeps exports running; disposal cancels and releases their URLs.
  onScopeDispose(() => {
    disposed = true
    cancelExport()
    for (const url of imageDownloadUrls.keys()) releaseImageUrl(url)
  })

  /** 导出可直接使用的作品原图，而非 JSON 恢复包。 */
  async function exportImages(): Promise<void> {
    if (busy.value || disposed) return
    busy.value = true
    const controller = new AbortController()
    imageExportController = controller
    imageExportProgress.value = { completed: 0, total: 0 }
    const desktop = desktopActive.value
    const source = captureBackupSource(controller, desktop), { repository, check } = source
    const pause = (milliseconds: number) => new Promise<void>(resolve => {
      const finish = () => { window.clearTimeout(timer); controller.signal.removeEventListener('abort',finish); resolve() }
      const timer = window.setTimeout(finish,milliseconds)
      controller.signal.addEventListener('abort',finish,{ once:true })
      if (controller.signal.aborted) finish()
    })
    let saved = 0
    let failed = 0
    let completed = 0
    onFlash('正在整理作品图片…')
    try {
      check()
      if (desktop && nativeImageExport) {
        const message = await exportArtworkImages(controller.signal, value => { if (!disposed) imageExportProgress.value = value })
        if (!disposed) onFlash(message)
        return
      }
      check()
      for await (const { entries, total } of backupImagePages(desktop,controller.signal)) for (const record of entries) {
        imageExportProgress.value = { completed, total }
        check()
        try {
          const blob = record.blob instanceof Blob ? record.blob : (record.id ? await (desktop ? repository.getImage(record.id, controller.signal) : readWebBackupImage(record.id)) : null)
          // Storage reads may not be abortable. Never download their late result after cancellation.
          check()
          if (!blob) failed++
          else {
            // A download URL retains its bytes until the browser grace period
            // expires. Apply backpressure instead of revoking a live download.
            while (imageDownloadUrls.size && (downloadBytes + blob.size > 64 * 1024 * 1024 || imageDownloadUrls.size >= 8)) {
              check()
              await pause(250)
            }
            check()
            const url = URL.createObjectURL(blob)
            let anchor: HTMLAnchorElement | undefined
            let started = false
            try {
              anchor = document.createElement('a')
              anchor.href = url
              anchor.download = buildArtworkFileName({
                title: record.name, timestamp: record.created_at, id: record.id,
                ext: blob.type === 'image/svg+xml' ? 'svg' : (blob.type || 'image/png').split('/')[1] || 'png',
              })
              document.body.appendChild(anchor)
              anchor.click()
              started = true
              saved++
            } finally {
              try { anchor?.remove() } finally {
                // Failed setup releases immediately; successful downloads retain their existing grace period.
                if (started && !disposed) { downloadBytes += blob.size; imageDownloadUrls.set(url, { timer: window.setTimeout(() => releaseImageUrl(url), 60_000), bytes: blob.size }) }
                else URL.revokeObjectURL(url)
              }
            }
          }
        } catch { if (!controller.signal.aborted) failed++ }
        if (controller.signal.aborted) break
        imageExportProgress.value = { completed: ++completed, total }
        // Inline blobs and cached reads must yield to the Cancel button between downloads.
        if (completed < total) await pause(0)
      }
      if (!disposed) {
        if (controller.signal.aborted) onFlash(`已停止后续导出；已开始下载 ${saved} 张，浏览器中已开始的下载无法撤销`)
        else if (failed) onFlash(`已开始下载 ${saved} 张；${failed} 张读取或下载失败，请重试`)
        else onFlash(saved
          ? `已开始下载 ${saved} 张作品图片（浏览器可能询问「允许下载多个文件」）`
          : '没有找到可导出的图片')
      }
    } catch (e) {
      if (!disposed) {
        if (controller.signal.aborted) onFlash(`已停止后续导出；已开始下载 ${saved} 张，浏览器中已开始的下载无法撤销`)
        else {
          console.error('export images failed', e)
          const message = e instanceof Error && e.message ? e.message : String(e ?? '').trim()
          onFlash('导出图片失败：' + (message || '请检查浏览器存储'))
        }
      }
    } finally {
      source.release()
      imageExportController = null
      imageExportProgress.value = null
      busy.value = false
    }
  }

  return { imageExportProgress, exportImages, cancelExport, nativeImageExport }
}
