import type { Ref } from 'vue'
import type { HistoryEntry } from '../../stores/promptBuilderStore'
import type { TempResultDeps } from './useTempResult'
import type { ResultRestoreOwner } from '../generation/animaSessionContract'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import type { TaskSummary } from '../../../types/tasks'
import { artworkRepository } from '@/storage/artworkRepository'
import { withArtworkStaging } from '@/storage/artworkSession'
import {
  clearTempResult,
  readTempResult,
  writeTempResultDurable,
  type TempResultRecord,
} from '@/utils/tempResult'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

interface TempRestoreObserver extends ResultRestoreOwner {
  publish(url: string, adopt: () => void): boolean
}

/** 将未入册成片写入本地图片存储与临时指针，并回收被替换的旧图。 */
export async function captureTempResult(
  input: { partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>; blob: Blob },
  observer: { current(): boolean; publish(record: TempResultRecord): void; flash(message: string): void },
) {
  return withArtworkStaging(async () => {
    if (!observer.current()) return
    let imageId = ''
    try {
      let previous: TempResultRecord | null = null
      try { previous = readTempResult() } catch { /* 损坏的旧指针允许被新成片覆盖 */ }
      imageId = await artworkRepository.putImage(input.blob)
      if (!observer.current()) {
        void artworkRepository.deleteImage(imageId).catch(() => {})
        return
      }
      const record: TempResultRecord = { ...input.partial, imageId, savedAt: Date.now() }
      await writeTempResultDurable(record)
      if (!observer.current()) return
      observer.publish(record)
      if (previous && previous.imageId !== imageId) {
        void artworkRepository.deleteImage(previous.imageId).catch(() => {})
      }
    } catch (error) {
      if (imageId) void artworkRepository.deleteImage(imageId).catch(() => {})
      console.warn('[temp-result] capture failed', error)
      if (observer.current()) observer.flash(tComposablesPrompt('trSaveFailedKeepCanvas'))
    }
  })
}

/** 清除临时成片指针并回收不再被引用的临时图片。 */
export async function releaseTempResult(
  saved?: Pick<HistoryEntry, 'image_id'>,
  onCleared?: () => void,
) {
  let record: TempResultRecord | null = null
  try { record = readTempResult() } catch { /* 仍清除损坏的临时指针 */ }
  await clearTempResult()
  onCleared?.()
  if (record && record.imageId !== saved?.image_id) {
    void artworkRepository.deleteImage(record.imageId).catch(() => {})
  }
}

/** The reader owns an unpublished URL; the receiving image session owns it after handoff. */
function publishBlob(blob: Blob, deps: TempResultDeps, observer: TempRestoreObserver, adopt: (url: string) => void) {
  const url = URL.createObjectURL(blob)
  const handedOff = () => deps.animaState.value.result?.url === url
  try {
    return observer.publish(url, () => adopt(url)) && handedOff() ? url : ''
  } finally { if (!handedOff()) URL.revokeObjectURL(url) }
}

/** Loaded only to recover an empty canvas, with the visit and media owner supplied by its caller. */
export async function restoreUnarchivedResult(
  deps: TempResultDeps,
  storedResultUrl: Ref<string>,
  observer: TempRestoreObserver,
  adoptLegacy: (url: string) => void,
): Promise<boolean> {
  const { pb } = deps, { signal, current } = observer
  if (!current()) return false
  signal.throwIfAborted()
  if (hasRuntimeTasks()) {
    const { readRuntimeTaskPage, getRuntimeTask, runtimeResultPath, fetchRuntimeResult } = await import('@/api/runtimeTasks')
    if (!current()) return false
    let summary: TaskSummary | undefined, before: number | undefined, through: number | undefined
    do {
      const page = await readRuntimeTaskPage('inbox', { before, through, signal }).catch(() => null)
      if (!page || !current()) return false
      summary = page.items.find(item => ['anima', 'creative'].includes(item.kind) && item.resultState === 'available' && !['saved', 'discarded'].includes(item.deliveryState))
      before = page.nextCursor ?? undefined; through = page.throughRevision
    } while (!summary && before !== undefined)
    if (summary) {
      const task = await getRuntimeTask(summary.taskId, signal).catch(() => null)
      if (!task || !current()) return false
      const blob = await fetchRuntimeResult(runtimeResultPath(task), signal, task).catch(() => null)
      if (!blob || !current()) return false
      const { runtimeImageMetadata, runtimeTaskResultContext } = await import('@/utils/runtimeTaskResult')
      if (!current()) return false
      const context = runtimeTaskResultContext(task)
      const url = publishBlob(blob, deps, observer, url => {
        const metadata = runtimeImageMetadata(task), previous = deps.animaState.value.result
        deps.patchAnimaState({ result: { url, blob, metadata }, job: metadata, resultContext: context, phase: 'succeeded', progress: 1, statusText: tComposablesPrompt('pwaRestoredUnarchived') })
        if (previous && previous.url !== url) URL.revokeObjectURL(previous.url)
        deps.setDrawEngine(task.kind === 'creative' ? 'krea2' : 'anima', { restoreExistingResult: true })
      })
      if (!url) return false
      storedResultUrl.value = url
      return true
    }
  }
  let record: TempResultRecord | null
  try { record = readTempResult() }
  catch (error) { if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('trIdentityCheckFailed')); return false }
  if (!record || record.engine === 'sd' || !current()) return false
  let blob: Blob | null = null
  try { blob = await artworkRepository.getImage(record.imageId, signal) }
  catch { if (current()) pb.flash(tComposablesPrompt('trReadFailedRestoreWorkspace')); return false }
  if (!current()) return false
  if (!blob || !blob.size) { pb.flash(tComposablesPrompt('trOrigUnavailableKept')); return false }
  if (!record.animaMetadata) { pb.flash(tComposablesPrompt('trMetaIncompleteKept')); return false }
  const url = publishBlob(blob, deps, observer, url => {
    const originChar = record.context?.char
    if (originChar === 'nene' || originChar === 'natsume' || originChar === 'triad') pb.setChar(originChar)
    const metadata = record.animaMetadata!, previous = deps.animaState.value.result
    deps.patchAnimaState({
      result: { url, blob, metadata }, job: metadata, resultContext: record.context ?? null,
      phase: 'succeeded', progress: 1, statusText: tComposablesPrompt('trRecoveredUnarchived'), errorMsg: '', errorReport: null,
    })
    if (previous && previous.url !== url) URL.revokeObjectURL(previous.url)
    deps.setDrawEngine(record.engine === 'krea2' ? 'krea2' : 'anima', { restoreExistingResult: true })
  })
  if (!url) return false
  storedResultUrl.value = url
  adoptLegacy(url)
  if (current()) pb.flash(tComposablesPrompt('trRecoveredUnarchived'))
  return true
}
