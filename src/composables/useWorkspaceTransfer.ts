import { galleryBackupsText as t } from '@/i18n/galleryBackups'
import { onScopeDispose, ref, type Ref } from 'vue'
import { workspaceRequest } from '@/api/workspace'
import type { BackupExportProgress } from '@/utils/backupExport'
import { buildArtworkFileName } from '@/utils/artworkDownload'
import { artworkRepository } from '@/storage/artworkRepository'
import { imgCount, imgPage } from '@/platform/web/imageStore'
import { readWebBackupImage } from '../platform/web/profileBackupSource'
import { exportArtworkImages, workspaceBackupActive } from '../platform/desktop/backupActions'
import { onDesktopRuntime } from '../platform/desktop/runtime'
import { imageMediaSession } from '../platform/imageMediaSession'
import { hostApi } from '@/platform/desktop/hostApi'

/** Each backup operation retains its source until its own completion or cancellation. */
export function captureBackupSource(controller: AbortController, desktop: boolean) {
  const repository = artworkRepository, session = imageMediaSession()
  const checkOwner = () => {
    if (repository !== artworkRepository || session !== imageMediaSession() || desktop !== workspaceBackupActive())
      controller.abort(new Error(t('sourceChanged')))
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
        || page.nextCursor !== null && typeof page.nextCursor !== 'string') throw new Error(t('invalidExportPage'))
      revision = page.revision
      if (cursor === null) { if (!Number.isSafeInteger(page.total) || page.total! < 0) throw new Error(t('invalidExportCount')); total = page.total! }
      yield { entries: page.items.map(row => ({ id: row.imageId, name: row.title, created_at: row.timestamp ?? '' })), total }
      if (page.nextCursor !== null && cursor !== null && page.nextCursor <= cursor) throw new Error(t('stalledCursor'))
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
    onFlash(t('collectingImages'))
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
        if (controller.signal.aborted) onFlash(t('stoppedDownloads', { count: saved }))
        else if (failed) onFlash(t('failedDownloads', { saved, failed }))
        else onFlash(saved
          ? t('startedDownloads', { count: saved })
          : t('nothingToExport'))
      }
    } catch (e) {
      if (!disposed) {
        if (controller.signal.aborted) onFlash(t('stoppedDownloads', { count: saved }))
        else {
          console.error('export images failed', e)
          const message = e instanceof Error && e.message ? e.message : String(e ?? '').trim()
          onFlash(t('exportFailed') + (message || t('checkStorage')))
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
