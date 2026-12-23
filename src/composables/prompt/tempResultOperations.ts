import type { Ref } from 'vue'
import type { HistoryEntry } from '../../stores/promptBuilderStore'
import type { AnimaResult, AnimaResultContext } from '../../types/anima'
import type { TempResultDeps, PendingAnimaSource } from './useTempResult'
import type { ResultRestoreOwner } from '../generation/animaSessionContract'
import {
  type GeneratedArtworkInput, ArtworkSaveSupersededError, type ArtworkCommitIdentity,
} from '@/application/artwork/artworkSaveInput'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import type { TaskSummary } from '../../../types/tasks'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { withArtworkStaging } from '@/storage/artworkSession'
import {
  clearTempResult, confirmTempResult,
  readTempResult,
  resolveTempResultOwner,
  sameTempResultOwner,
  writeTempResultDurable,
  type TempResultOwner,
  type TempResultRecord,
} from '@/utils/tempResult'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

interface TempRestoreObserver extends ResultRestoreOwner {
  publish(url: string, adopt: () => void): boolean
}

/** Media I/O belongs to the already requested completion, not route setup. */
export async function captureTempResult(input: {
  partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>; blob: Blob; repository: ArtworkRepository; owner: TempResultOwner
}, observer: {
  current(): boolean; pending(): ArtworkCommitIdentity | undefined; durable(): Promise<void>; publish(record: TempResultRecord): void; flash(message: string): void
}) {
  const { repository, owner } = input
  return withArtworkStaging(async () => {
    if (!observer.current()) return
    let imageId = ''
    try {
      const previous = readTempResult()
      if (previous?.pendingCommit) { observer.flash(tComposablesPrompt('trPendingCommitKept')); return }
      if (repository !== artworkRepository || !sameTempResultOwner(owner)) throw new Error(tComposablesPrompt('trOtherSourceRestore'))
      imageId = await repository.putImage(input.blob)
      if (!observer.current()) { void repository.deleteImage(imageId).catch(() => {}); return }
      const record = { ...input.partial, imageId, savedAt: Date.now(), owner, pendingCommit: observer.pending() }
      await writeTempResultDurable(record)
      const retained = readTempResult()
      if (retained?.imageId === imageId && retained.pendingCommit?.operationId === record.pendingCommit?.operationId
        && repository === artworkRepository && sameTempResultOwner(owner)) await observer.durable()
      if (!observer.current()) return
      observer.publish(record)
      if (previous && previous.imageId !== imageId) void repository.deleteImage(previous.imageId).catch(() => {})
    } catch (error) {
      if (imageId) {
        try {
          const retained = readTempResult()
          if (retained?.imageId !== imageId && retained?.pendingCommit?.entry.image_id !== imageId) void repository.deleteImage(imageId).catch(() => {})
        } catch { /* An unreadable pointer cannot prove that this alias is unreferenced. */ }
      }
      console.warn('[temp-result] capture failed', error)
      if (observer.current()) observer.flash(tComposablesPrompt('trSaveFailedKeepCanvas'))
    }
  })
}

/** The caller captured the pointer and authority before loading this action. */
export async function releaseTempResult(input: {
  record: TempResultRecord | null; repository: ArtworkRepository; owner: TempResultOwner; revision: number; saved?: Pick<HistoryEntry, 'image_id'>
}, state: { mutation(): number; claim(): number; cleared(): void }) {
  const { record, repository, owner, revision, saved } = input
  const latest = readTempResult()
  if (revision !== state.mutation() || repository !== artworkRepository || !sameTempResultOwner(owner)
    || latest?.imageId !== record?.imageId || latest?.pendingCommit?.operationId !== record?.pendingCommit?.operationId) return
  const mutation = state.claim()
  if (!clearTempResult()) throw new Error(tComposablesPrompt('trClearNotSaved'))
  await confirmTempResult()
  if (repository !== artworkRepository || !sameTempResultOwner(owner)) return
  if (mutation === state.mutation() && !readTempResult()) state.cleared()
  // Absence cannot prove that an admitted append worker has stopped. Normal
  // library/operation retention owns pending aliases even after explicit discard.
  const pendingAlias = record?.pendingCommit?.entry.image_id
  if (record && record.imageId !== saved?.image_id && !(record.pendingCommit && record.imageId === pendingAlias))
    void repository.deleteImage(record.imageId).catch(() => {})
}

/** One pinned flight supplies its own observer; later remounts cannot replace it. */
export async function admitTempResultSave(pending: ArtworkCommitIdentity, input: {
  repository: ArtworkRepository; owner: TempResultOwner; url: string; partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>;
  record: TempResultRecord | null; capturedMutation: number
}, state: {
  current(): boolean; mutation(): number; claim(): number; storedUrl(): string; retainedSource(): boolean;
  markerStable(): void; durable(): Promise<void>; publish(record: TempResultRecord | null): void
}) {
  const { repository, owner, record, url, partial, capturedMutation } = input
  const latest = readTempResult()
  const referenced = latest?.pendingCommit?.operationId === pending.operationId && latest.pendingCommit.entry.image_id === pending.entry.image_id
  const movedPointer = record ? latest?.imageId !== record.imageId : Boolean(latest && capturedMutation !== state.mutation())
  if (!state.current() || repository !== artworkRepository || !sameTempResultOwner(owner) || latest?.pendingCommit && !referenced
    || !referenced && movedPointer && state.storedUrl() !== url)
    throw new ArtworkSaveSupersededError(!referenced && !state.retainedSource())
  const mutation = state.claim()
  const retained = latest && state.storedUrl() === url ? latest : { ...partial, imageId: pending.entry.image_id!, savedAt: Date.now() }
  await writeTempResultDurable({ ...retained, owner, pendingCommit: pending })
  state.markerStable()
  const published = readTempResult()
  const stillReferenced = published?.pendingCommit?.operationId === pending.operationId && published.pendingCommit.entry.image_id === pending.entry.image_id
  if (stillReferenced && repository === artworkRepository && sameTempResultOwner(owner)) await state.durable()
  if (!state.current() || mutation !== state.mutation() || repository !== artworkRepository || !sameTempResultOwner(owner) || !stillReferenced)
    throw new ArtworkSaveSupersededError(!stillReferenced && !state.retainedSource())
  state.publish(published)
}

/** Persistence has already captured defaults and started before this action loads. */
export async function finishManualTempSave(outcome: Promise<{ entry: HistoryEntry | null } | { error: unknown }>, view: {
  pb: TempResultDeps['pb']; displayedResultHistoryId: Ref<string | number | null>;
  current(): boolean; releaseTemp(entry: HistoryEntry): Promise<void>; forget(): void
}) {
  const result = await outcome
  if ('error' in result) throw result.error
  const entry = result.entry
  if (!entry) { if (view.current()) view.pb.flash(tComposablesPrompt('trArchiveFailedKeepCanvas')); return }
  // A completed save belongs to the clicked image, not a newer canvas result.
  if (view.current()) {
    view.displayedResultHistoryId.value = entry.id
    try { await view.releaseTemp(entry) }
    catch { view.pb.flash(tComposablesPrompt('trArchivedTempClearPending')); view.forget(); return }
  }
  view.forget()
  if (view.current()) view.pb.flash(tComposablesPrompt('trSavedLocalGallery'))
}

interface ResultActionOwner {
  pb: TempResultDeps['pb']
  displayedResultHistoryId: Ref<string | number | null>
  captureTemp(partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>, blob: Blob, url: string, current: () => boolean): Promise<void>
  releaseTemp(saved?: HistoryEntry): Promise<void>
  commitResult(entry: GeneratedArtworkInput): Promise<HistoryEntry | null>
}
interface AnimaAutomaticInput {
  result: AnimaResult
  context: AnimaResultContext | null
  current: () => boolean
  artwork: GeneratedArtworkInput
  autoSave: boolean
}

/** Automatic completion actions load only after a result arrives. */
export async function handleAnimaResultAction(input: AnimaAutomaticInput, owner: ResultActionOwner) {
  const { result, current, context: frozen, autoSave } = input
  const { pb, displayedResultHistoryId, captureTemp, releaseTemp } = owner
  if (!autoSave) {
    if (current()) displayedResultHistoryId.value = null
    await captureTemp({
      engine: result.metadata.engine,
      prompt: result.metadata.prompt,
      negative: result.metadata.negative,
      seed: result.metadata.seed,
      size: `${result.metadata.width}x${result.metadata.height}`,
      animaMetadata: result.metadata,
      context: frozen,
    }, result.blob, result.url, current)
    return
  }
  try {
    if (!result.blob.size) throw new Error(tComposablesPrompt('trEmptyOutput'))
    const saved = await owner.commitResult(input.artwork)
    if (!saved) throw new Error(tComposablesPrompt('trGalleryWriteFailed'))
    if (current()) {
      displayedResultHistoryId.value = saved.id
      try { await releaseTemp(saved); pb.flash(tComposablesPrompt('trAutoSaved')) }
      catch { pb.flash(tComposablesPrompt('trAutoSavedClearPending')) }
    }
  } catch (e) {
    console.warn('anima direct autosave failed', e)
    if (!current()) return
    pb.flash(tComposablesPrompt('trAutoSaveFailedKeepTemp'))
    await captureTemp({
      engine: result.metadata.engine,
      prompt: result.metadata.prompt,
      negative: result.metadata.negative,
      seed: result.metadata.seed,
      size: `${result.metadata.width}x${result.metadata.height}`,
      animaMetadata: result.metadata,
      context: frozen,
    }, result.blob, result.url, current)
  }
}

/** The reader owns an unpublished URL; the receiving image session owns it after handoff. */
function publishBlob(blob: Blob, deps: TempResultDeps, observer: TempRestoreObserver, adopt: (url: string) => void) {
  const url = URL.createObjectURL(blob)
  const handedOff = () => deps.sd.resultUrl.value === url || deps.animaState.value.result?.url === url
  try {
    return observer.publish(url, () => adopt(url)) && handedOff() ? url : ''
  } finally { if (!handedOff()) URL.revokeObjectURL(url) }
}

/** Reuse session bytes and their save input; a new URL is only view ownership. */
export async function restorePendingAnimaSource(source: PendingAnimaSource, deps: TempResultDeps, observer: TempRestoreObserver & {
  retained(): boolean; adopt(): void;
  bind(source: PendingAnimaSource): void; capture(source: PendingAnimaSource): Promise<void>
}): Promise<boolean | null> {
  try {
    if (!observer.current()) return false
    // The outer read slot can stop its observer's wait, but must stay occupied
    // until this existing save really settles. Never abort or replace that save.
    if (source.intent?.flight) await source.intent.flight.catch(() => null)
    if (!observer.current()) return false
    observer.signal.throwIfAborted()
    if (!observer.retained()) return null
    const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
    const url = publishBlob(source.result.blob, deps, observer, url => {
      observer.adopt()
      const char = source.context?.char
      if (char === 'nene' || char === 'natsume' || char === 'triad') deps.pb.setChar(char)
      const previous = deps.animaState.value.result, result = { ...source.result, url }
      try {
        deps.patchAnimaState({
          result: { ...result, metadata: clone(result.metadata) },
          job: clone(result.metadata), resultContext: clone(source.context),
          phase: 'succeeded', progress: 1, statusText: '已找回尚未落稳的原图', errorMsg: '', errorReport: null,
        })
      } finally {
        if (deps.animaState.value.result?.url === url) {
          source.result = result
          if (previous && previous.url !== url) URL.revokeObjectURL(previous.url)
        }
      }
      deps.setDrawEngine(result.metadata.engine === 'krea2' ? 'krea2' : 'anima', { restoreExistingResult: true })
    })
    if (!url) return false
    observer.bind(source)
    // Publication has its own result owner. Losing this read's visit must not
    // interrupt the only Blob's already-authorized durable handoff.
    if (!source.intent) await observer.capture(source)
    if (observer.current()) deps.pb.flash(tComposablesPrompt('trRecoveredUnsettled'))
    return true
  } catch (error) {
    if (observer.current()) deps.pb.flash(error instanceof Error ? error.message : tComposablesPrompt('trSourceCheckFailed'))
    return false
  }
}

/** Loaded only to recover an empty canvas, with the visit and media owner supplied by its caller. */
export async function restoreUnarchivedResult(deps: TempResultDeps, storedResultUrl: Ref<string>, observer: TempRestoreObserver,
  adoptLegacy: (record: TempResultRecord, url: string) => void): Promise<boolean> {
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
      summary = page.items.find(item => ['generation', 'anima', 'creative'].includes(item.kind) && item.resultState === 'available' && !['saved', 'discarded'].includes(item.deliveryState))
      before = page.nextCursor ?? undefined; through = page.throughRevision
    } while (!summary && before !== undefined)
    if (summary) {
      const task = await getRuntimeTask(summary.taskId, signal).catch(() => null)
      if (!task || !current()) return false
      const blob = await fetchRuntimeResult(runtimeResultPath(task), signal, task).catch(() => null)
      if (!blob || !current()) return false
      const { runtimeImageMetadata, runtimeTaskRecipe, runtimeTaskResultContext } = await import('@/utils/runtimeTaskResult')
      if (!current()) return false
      const context = runtimeTaskResultContext(task), recipe = runtimeTaskRecipe(task)
      const url = publishBlob(blob, deps, observer, url => {
        if (task.kind === 'generation') {
          if (pb.isPopular) pb.setStudioSubject()
          if (context.char === 'nene' || context.char === 'natsume' || context.char === 'triad') pb.setChar(context.char)
          deps.sd.adoptResult(url, recipe.seed ?? null, recipe.prompt ?? '', task.taskId)
          deps.resultContext.value = context
          deps.setDrawEngine('sd', { restoreExistingResult: true })
        } else {
          const metadata = runtimeImageMetadata(task), previous = deps.animaState.value.result
          deps.patchAnimaState({ result: { url, blob, metadata }, job: metadata, resultContext: context, phase: 'succeeded', progress: 1, statusText: '已从收件箱找回结果' })
          if (previous && previous.url !== url) URL.revokeObjectURL(previous.url)
          deps.setDrawEngine(task.kind === 'creative' ? 'krea2' : 'anima', { restoreExistingResult: true })
        }
      })
      if (!url) return false
      storedResultUrl.value = url; return true
    }
  }
  let record: TempResultRecord | null, owner: TempResultOwner | undefined
  try { record = readTempResult(); if (record) owner = resolveTempResultOwner(record) }
  catch (error) { if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('trIdentityCheckFailed')); return false }
  if (!record || !current()) return false
  const repository = artworkRepository
  let blob: Blob | null = null
  try { blob = await repository.getImage(record.imageId, signal) }
  catch { if (current()) pb.flash(tComposablesPrompt('trReadFailedRestoreWorkspace')); return false }
  if (!current() || repository !== artworkRepository || !owner || !sameTempResultOwner(owner)) return false
  if (!blob || !blob.size) { pb.flash(tComposablesPrompt('trOrigUnavailableKept')); return false }
  if (record.engine !== 'sd' && !record.animaMetadata) { pb.flash(tComposablesPrompt('trMetaIncompleteKept')); return false }
  const samePointer = () => {
    const latest = readTempResult()
    return latest?.imageId === record.imageId && latest.savedAt === record.savedAt
      && latest.pendingCommit?.operationId === record.pendingCommit?.operationId
      && latest.pendingCommit?.entry.image_id === record.pendingCommit?.entry.image_id
  }
  if (!samePointer()) return false
  try { await writeTempResultDurable({ ...record, owner }) }
  catch { if (current()) pb.flash(tComposablesPrompt('trSourceUnsettledKept')); return false }
  if (!current() || repository !== artworkRepository || !sameTempResultOwner(owner) || !samePointer()) return false
  const url = publishBlob(blob, deps, observer, url => {
    if (record.engine === 'sd' && pb.isPopular) pb.setStudioSubject()
    const originChar = record.context?.char
    if (originChar === 'nene' || originChar === 'natsume' || originChar === 'triad') pb.setChar(originChar)
    if (record.engine === 'sd') {
      deps.sd.adoptResult(url, record.seed, record.prompt)
      deps.resultContext.value = record.context ?? null
      deps.setDrawEngine('sd', { restoreExistingResult: true })
    } else {
      const metadata = record.animaMetadata!, previous = deps.animaState.value.result
      deps.patchAnimaState({
        result: { url, blob, metadata }, job: metadata, resultContext: record.context ?? null,
        phase: 'succeeded', progress: 1, statusText: '已找回上次未入册的成片', errorMsg: '', errorReport: null,
      })
      if (previous && previous.url !== url) URL.revokeObjectURL(previous.url)
      deps.setDrawEngine(record.engine === 'krea2' ? 'krea2' : 'anima', { restoreExistingResult: true })
    }
  })
  if (!url) return false
  storedResultUrl.value = url; adoptLegacy({ ...record, owner }, url)
  if (current()) pb.flash(tComposablesPrompt('trRecoveredUnarchived'))
  return true
}
