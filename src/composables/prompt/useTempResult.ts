import { runtimeFetch } from '../../platform/runtimeUrl.ts'
import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { usePromptBuilderStore, HistoryEntry } from '../../stores/promptBuilderStore.ts'
import type { DrawEngine } from '../../storage/settingsRepository.ts'
import type { AnimaResult, AnimaResultContext } from '../../types/anima.ts'
import type { useAnimaSession } from '../generation/useAnimaSession.ts'
import type { useLegacySdTasks } from '../generation/useLegacySdTasks.ts'
import { hasRuntimeTasks, isRuntimeTaskId } from '../../platform/desktop/runtime.ts'
import { artworkRepository, type ArtworkRepository } from '../../storage/artworkRepository.ts'
import { ArtworkSaveSupersededError, type ArtworkCommitIdentity, type GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { captureAnimaArtworkInput } from '@/application/artwork/animaArtworkInput'
import { registerMigrationArtworkSource } from '@/platform/web/migrationBarrier'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { createImageReadSlot } from '@/utils/imageMedia'
import type { ResultRestoreOwner } from '../generation/animaSessionContract'
import {
  readTempResult,
  tempResultOwner, resolveTempResultOwner, sameTempResultOwner,
  type TempResultRecord,
  type TempResultOwner,
} from '../../utils/tempResult.ts'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>
type SaveIntent = { url: string; input: GeneratedArtworkInput; repository: ArtworkRepository; owner: TempResultOwner;
  prepared?: ArtworkCommitIdentity; markerStable?: boolean; source?: PendingAnimaSource;
  binding?: { beforeAppend(pending: ArtworkCommitIdentity): Promise<void> };
  admission?: SaveIntent['binding']; flight?: Promise<HistoryEntry | null> }
export type PendingAnimaSource = { key: string; result: AnimaResult; context: AnimaResultContext | null;
  repository: ArtworkRepository; owner?: TempResultOwner; intent?: SaveIntent }
// A failed temporary capture is still the only copy. Page disposal cannot
// authorize migration or discard the same save intent that a remount can resume.
const pendingAnimaSources = new Map<string, PendingAnimaSource>()
let releaseAnimaSource: (() => void) | undefined
function updateAnimaSource() {
  if (pendingAnimaSources.size) releaseAnimaSource ??= registerMigrationArtworkSource(() => pendingAnimaSources.size > 0)
  else { releaseAnimaSource?.(); releaseAnimaSource = undefined }
}
function settleAnimaSource(source?: PendingAnimaSource) {
  if (source && pendingAnimaSources.get(source.key) === source) pendingAnimaSources.delete(source.key)
  updateAnimaSource()
}
let tempMutation = 0
const restoreReads = createImageReadSlot()

export interface TempResultDeps {
  pb: PromptBuilderStore
  sd: ReturnType<typeof useLegacySdTasks>
  drawEngine: Ref<DrawEngine>
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  displayResultUrl: ComputedRef<string>
  displayResultSeed: ComputedRef<number | null>
  generationBusy: ComputedRef<boolean>
  livePrompt: ComputedRef<string>
  negativePrompt: ComputedRef<string>
  legacyResultFields: () => Partial<HistoryEntry>
  /** F3 冻结上下文（SD 路径由 usePromptSdQueue 写入；Anima 读会话 state）。 */
  resultContext: Ref<AnimaResultContext | null>
  autoSaveToGallery: Ref<boolean>
  onResultRetained(result: AnimaResult): Promise<void>
  onResultDiscarded(result: AnimaResult): Promise<void>
  setDrawEngine: (engine: DrawEngine, options?: { restoreExistingResult?: boolean }) => void
}

/**
 * 绘图页「未入册成片」临时缓冲（2026-09-06 体验报告 F2）。
 *
 * 生命周期契约：
 * - 直出成片保留媒体及当前资料草稿指针；未确认入册身份不得被新图覆盖；
 * - 入册成功（自动或手动「保存快照」）→ 清除；用户点「清除」→ 清除；
 * - 离页/刷新后回页 → restoreTempResult 重建舞台结果（Anima 含完整元数据）。
 *
 * 同时收编「舞台结果 ↔ 作品册条目」锚点（displayedResultHistoryId）与手动
 * 入册动作（原 saveHistory），让「这张图入没入册」有单一事实来源。
 */
export function useTempResult(deps: TempResultDeps) {
  const { pb, sd } = deps

  /** 舞台当前结果对应的作品册条目 id（null=尚未入册；原 P1-14 inpaint 锚点）。 */
  const displayedResultHistoryId = ref<string | number | null>(null)
  const savingResult = ref(false)
  let resultRevision = 0
  let generationRevision = 0
  let disposed = false
  let attached = true, publishingRestore = false
  let restoreController: AbortController | null = null
  function stopRestore() { restoreController?.abort(); restoreController = null }
  let saveIntent: SaveIntent | null = null
  let legacyResultUrl = '', legacyRecord: TempResultRecord | null = null
  const ownedSources = new Set<string>()
  let generationRuntimeOwned = hasRuntimeTasks(), generationPending = false
  let generationRepository = artworkRepository, generationOwner: TempResultOwner | undefined
  let releaseGenerationSource: (() => void) | undefined
  const sourceFor = (url: string) => [...pendingAnimaSources.values()].find(source => source.result.url === url)
  async function handoffSource(source?: PendingAnimaSource) {
    if (source) await deps.onResultRetained(source.result)
    settleAnimaSource(source)
  }
  function retainAnimaSource(result: AnimaResult, context: AnimaResultContext | null) {
    let source = [...pendingAnimaSources.values()].find(item => item.result.blob === result.blob)
    if (!source) {
      source = { key: result.url, result: { ...result, metadata: freeze(result.metadata) }, context: freeze(context),
        repository: generationRepository, owner: generationOwner }
      pendingAnimaSources.set(source.key, source); updateAnimaSource()
    }
    ownedSources.add(source.key)
    legacyResultUrl = result.url
    if (source.repository !== artworkRepository) throw new Error(tComposablesPrompt('trRepoChangedSaveOrig'))
    source.owner ??= tempResultOwner()
    return source
  }
  const sourcePartial = (source: PendingAnimaSource): Omit<TempResultRecord, 'imageId' | 'savedAt'> => {
    const metadata = source.result.metadata
    return { engine: metadata.engine, prompt: metadata.prompt, negative: metadata.negative, seed: metadata.seed,
      size: `${metadata.width}x${metadata.height}`, animaMetadata: metadata, context: source.context }
  }
  watch(deps.displayResultUrl, () => {
    if (!publishingRestore) stopRestore()
    resultRevision += 1
    displayedResultHistoryId.value = null
    releaseSaveIntent()
    legacyResultUrl = ''; legacyRecord = null
  }, { flush: 'sync' })
  // An empty canvas still belongs to the new attempt, including after failure
  // or cancellation. A late startup restore must not replace that attempt.
  watch(deps.generationBusy, busy => {
    if (busy) {
      stopRestore()
      generationRevision += 1; generationRuntimeOwned = hasRuntimeTasks()
      generationRepository = artworkRepository; generationOwner = undefined
      try { generationOwner = tempResultOwner() } catch { /* Hold until the original source can be identified. */ }
      if (!generationRuntimeOwned) {
        generationPending = true
        releaseGenerationSource ??= registerMigrationArtworkSource(() => generationPending)
      }
    } else queueMicrotask(() => {
      // Completion publishes phase before calling onResult. Let that same stack
      // register its Blob first; failure/cancellation only retires the busy guard.
      if (!deps.generationBusy.value) { generationPending = false; releaseGenerationSource?.(); releaseGenerationSource = undefined }
    })
  }, { flush: 'sync', immediate: true })
  onDeactivated(() => { attached = false; stopRestore() })
  onActivated(() => { attached = true })
  onScopeDispose(() => {
    disposed = true; stopRestore(); resultRevision += 1; releaseSaveIntent(); legacyRecord = null
    generationPending = false; releaseGenerationSource?.(); releaseGenerationSource = undefined
  }, true)
  function releaseSaveIntent() {
    const intent = saveIntent; saveIntent = null
    if (!intent?.prepared || intent.markerStable || intent.input.pendingCommit
      || intent.source && pendingAnimaSources.has(intent.source.key)) return
    try {
      const retained = readTempResult(), alias = intent.prepared.entry.image_id!
      if (retained?.imageId !== alias && retained?.pendingCommit?.entry.image_id !== alias)
        void intent.repository.deleteImage(alias).catch(() => {})
    } catch { /* A pointer that cannot be read may still own this media. */ }
  }
  function ownsResult(url: string) {
    const revision = resultRevision
    return () => !disposed && revision === resultRevision && deps.displayResultUrl.value === url
  }
  const storedResultUrl = ref('')
  const resultTemporary = computed(() => Boolean(deps.displayResultUrl.value && storedResultUrl.value === deps.displayResultUrl.value))

  /** 舞台徽章：有结果时如实标注入册状态（未入册的其实已在临时缓冲）。 */
  const resultArchived = computed<boolean | null>(() =>
    deps.displayResultUrl.value ? displayedResultHistoryId.value !== null : null)

  /** 替换式写入：先读旧记录，新记录落稳后回收旧 blob（不炸主链路）。 */
  async function captureTemp(partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>, blob: Blob, url = deps.displayResultUrl.value, current = ownsResult(url)) {
    if (legacyResultUrl !== url && hasRuntimeTasks() && (isRuntimeTaskId(partial.animaMetadata?.id || '') || (sd.resultUrl.value === url && sd.resultTaskId?.value))) {
      if (current()) storedResultUrl.value = url
      return
    }
    if (!current()) return
    const mutation = ++tempMutation, source = sourceFor(url), repository = source?.repository ?? artworkRepository
    try {
      const owner = source?.owner ?? tempResultOwner(), snapshot = freeze(partial)
      if (repository !== artworkRepository || !sameTempResultOwner(owner)) throw new Error(tComposablesPrompt('trOtherSourceRestore'))
      if (source) source.owner ??= owner
      const { captureTempResult } = await import('./tempResultOperations')
      await captureTempResult({ partial: snapshot, blob, repository, owner }, {
        current: () => mutation === tempMutation && current() && repository === artworkRepository && sameTempResultOwner(owner),
        pending: () => source?.intent?.prepared, durable: () => handoffSource(source), flash: message => pb.flash(message),
        publish: record => { storedResultUrl.value = url; legacyResultUrl = url; legacyRecord = record },
      })
    } catch (error) {
      console.warn('[temp-result] capture failed', error)
      if (current()) pb.flash(tComposablesPrompt('trSaveFailedKeepCanvas'))
    }
  }

  /** Acknowledged archive/discard clears the pointer before releasing owned temp media. */
  async function releaseTemp(saved?: HistoryEntry, discard = false) {
    const record = readTempResult(), repository = artworkRepository
    if (!discard && (storedResultUrl.value && storedResultUrl.value !== deps.displayResultUrl.value
      || record?.pendingCommit && (!saved || String(record.pendingCommit.entry.id) !== String(saved.id)))) return
    const owner = record ? resolveTempResultOwner(record) : tempResultOwner()
    const revision = tempMutation, archived = saved ? { image_id: saved.image_id } : undefined
    const { releaseTempResult } = await import('./tempResultOperations')
    await releaseTempResult({ record, repository, owner, revision, saved: archived }, {
      mutation: () => tempMutation, claim: () => ++tempMutation, cleared: () => { storedResultUrl.value = '' },
    })
  }

  /** 舞台当前结果的 F3 冻结上下文（Anima 在会话 state，SD 在 resultContext ref）。 */
  function currentContext(): AnimaResultContext | null {
    return deps.drawEngine.value !== 'sd'
      ? (deps.animaState.value.resultContext ?? null)
      : deps.resultContext.value
  }

  function matchingLegacy(url: string, metadataId?: string, prompt?: string): TempResultRecord | null {
    const stored = readTempResult()
    return stored && (legacyResultUrl === url && legacyRecord?.imageId === stored.imageId
      || stored.animaMetadata && metadataId && stored.animaMetadata.id === metadataId && stored.prompt === prompt) ? stored : null
  }
  function createSaveIntent(input: GeneratedArtworkInput, url: string, current: () => boolean,
    partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>, record: TempResultRecord | null,
    repository = artworkRepository, owner = record ? resolveTempResultOwner(record) : tempResultOwner()): SaveIntent {
    const source = sourceFor(url)
    const intent: SaveIntent = { input, url, repository, owner, source }
    if (source) source.intent = intent
    if (input.taskId) return intent
    input.pendingCommit = record?.pendingCommit
    input.beforeAppend = pending => {
      // Each flight pins its mounted observer. A remount can bind the next
      // attempt, but cannot authorize an earlier await belonging to a dead view.
      const admission = intent.admission
      if (!admission) throw new ArtworkSaveSupersededError(false)
      return admission.beforeAppend(pending)
    }
    bindSaveIntent(intent, url, current, partial, record)
    return intent
  }
  function bindSaveIntent(intent: SaveIntent, url: string, current: () => boolean,
    partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>, record: TempResultRecord | null) {
    const { repository, owner } = intent, capturedMutation = tempMutation
    intent.url = url
    intent.binding = { beforeAppend: async pending => {
      intent.prepared = pending
      const { admitTempResultSave } = await import('./tempResultOperations')
      await admitTempResultSave(pending, { repository, owner, url, partial, record, capturedMutation }, {
        current, mutation: () => tempMutation, claim: () => ++tempMutation, storedUrl: () => storedResultUrl.value,
        retainedSource: () => Boolean(intent.source && pendingAnimaSources.get(intent.source.key) === intent.source),
        markerStable: () => { intent.markerStable = true }, durable: () => handoffSource(intent.source),
        publish: published => { storedResultUrl.value = url; legacyResultUrl = url; legacyRecord = published },
      })
    } }
  }
  function commitIntent(intent: SaveIntent) {
    if (!sameTempResultOwner(intent.owner) || intent.repository !== artworkRepository) throw new Error(tComposablesPrompt('trRepoIdentityChanged'))
    if (intent.flight) return intent.flight
    intent.admission = intent.binding
    return intent.flight = pb.commitHistoryEntry(intent.input, intent.repository).then(saved => {
      if (saved) settleAnimaSource(intent.source)
      return saved
    }).finally(() => { intent.flight = undefined; intent.admission = undefined })
  }

  /** Anima/Krea 直出成功：按偏好入册或落临时缓冲（原 onAnimaResult 内联块下沉）。 */
  const freeze = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  async function handleAnimaResult(result: AnimaResult) {
    const url = result.url, current = ownsResult(url)
    try {
      const source = !generationRuntimeOwned || sourceFor(url)
        ? retainAnimaSource(result, deps.animaState.value.resultContext ?? null) : undefined
      const autoSave = deps.autoSaveToGallery.value
      const record = matchingLegacy(url, result.metadata.id, result.metadata.prompt)
      const repository = source?.repository ?? artworkRepository, owner = source?.owner ?? (record ? resolveTempResultOwner(record) : tempResultOwner())
      if (!sameTempResultOwner(owner) || repository !== artworkRepository) throw new Error(tComposablesPrompt('trSourceChangedSaveOrig'))
      const active = () => current() && repository === artworkRepository && sameTempResultOwner(owner)
      const runtimeTaskId = !source && !record && legacyResultUrl !== url && hasRuntimeTasks() && isRuntimeTaskId(result.metadata.id) ? result.metadata.id : undefined
      if (!autoSave) {
        if (current()) displayedResultHistoryId.value = null
        if (runtimeTaskId) { storedResultUrl.value = url; return }
      }
      const captured = { ...result, metadata: freeze(result.metadata) }
      const context = freeze(source ? source.context : deps.animaState.value.resultContext ?? null)
      const input = { result: captured, current: active, context, autoSave,
        artwork: captureAnimaArtworkInput(captured, context, { story: String(pb.story || '').trim(), scene: pb.sceneId }, runtimeTaskId) }
      const { handleAnimaResultAction } = await import('./tempResultOperations')
      await handleAnimaResultAction(input, { pb, displayedResultHistoryId, captureTemp, releaseTemp,
        commitResult: async entry => {
          if (!active()) return null
          if (!saveIntent || saveIntent.url !== url) saveIntent = source?.intent ?? createSaveIntent(entry, url, active,
            { engine: captured.metadata.engine, prompt: captured.metadata.prompt, negative: captured.metadata.negative, seed: captured.metadata.seed,
              size: `${captured.metadata.width}x${captured.metadata.height}`, animaMetadata: captured.metadata, context }, record, repository, owner)
          const intent = saveIntent
          const saved = await commitIntent(intent)
          if (saved && saveIntent === intent) saveIntent = null
          return saved
        } })
    } catch (error) {
      console.warn('[temp-result] completion capture failed', error)
      if (current()) pb.flash(tComposablesPrompt('trMigrationPaused'))
    }
  }

  /** 手动「保存快照」（原 saveHistory 下沉）：入册成功即释放临时缓冲。 */
  async function saveCurrentResult() {
    if (savingResult.value || displayedResultHistoryId.value !== null) return
    savingResult.value = true
    try {
      const url = deps.displayResultUrl.value
      if (!url) { pb.flash(tComposablesPrompt('trNoResultToSave')); return }
      const current = ownsResult(url)
      const cached = sourceFor(url)
      if ((!saveIntent || saveIntent.url !== url) && cached?.intent) {
        saveIntent = cached.intent
        bindSaveIntent(saveIntent, url, current, sourcePartial(cached), matchingLegacy(url, cached.result.metadata.id, cached.result.metadata.prompt))
      }
      if (!saveIntent || saveIntent.url !== url) {
        const stored = readTempResult()
        const engine = deps.drawEngine.value
        const animaResult = engine !== 'sd' ? cached?.result ?? deps.animaState.value.result : null
        const record = matchingLegacy(url, animaResult?.metadata.id, animaResult?.metadata.prompt)
        if (stored?.pendingCommit && !record) { pb.flash(tComposablesPrompt('trPendingCommitRestoreFirst')); return }
        if (record && legacyRecord && record.imageId !== legacyRecord.imageId) throw new Error(tComposablesPrompt('trPointerChanged'))
        const repository = cached?.repository ?? artworkRepository, owner = cached?.owner ?? (record ? resolveTempResultOwner(record) : tempResultOwner())
        if (repository !== artworkRepository || !sameTempResultOwner(owner)) throw new Error(tComposablesPrompt('trSourceChangedSaveOrig'))
        if (cached) cached.owner ??= owner
        const frozen = freeze(cached ? cached.context : currentContext())
        const taskId = !record && legacyResultUrl !== url && hasRuntimeTasks()
          ? engine === 'sd' ? sd.resultTaskId?.value : isRuntimeTaskId(animaResult?.metadata.id || '') ? animaResult?.metadata.id : undefined : undefined
        let input: GeneratedArtworkInput
        if (engine !== 'sd') {
          if (!animaResult) { pb.flash(tComposablesPrompt('trOutputExpired')); return }
          input = captureAnimaArtworkInput(animaResult, frozen, {}, taskId)
        } else {
          const snapshot = freeze({
            taskId, context: frozen, seed: deps.displayResultSeed.value ?? undefined,
            ...deps.legacyResultFields(), story: frozen?.story,
            scene: frozen ? (frozen.sceneId ?? null) : undefined, parentId: frozen?.parentId,
            // Follow the submitted recipe, never edits made while fetching its image.
            prompt: sd.resultPrompt.value || frozen?.history?.prompt || deps.livePrompt.value,
            negative: frozen?.history?.negative ?? deps.negativePrompt.value,
          })
          const response = await runtimeFetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) })
          const contentType = response.headers.get('content-type') || ''
          if (!response.ok || !contentType.startsWith('image/')) {
            pb.flash(tComposablesPrompt('trOutputResponseInvalid'))
            return
          }
          input = { ...snapshot, blob: await response.blob() }
        }
        if (!input.blob.size) { pb.flash(tComposablesPrompt('trOutputExpired')); return }
        if (!current()) return
        const partial = freeze({ engine, prompt: input.prompt, negative: input.negative ?? '', seed: input.seed ?? null,
          size: input.size || '', animaMetadata: animaResult?.metadata ?? null, context: frozen })
        saveIntent = createSaveIntent(input, url, current, partial, record, repository, owner)
      }
      const intent = saveIntent
      if (!intent) return
      // Start persistence now: compatibility defaults and the first repository
      // are captured before loading completion UI. Observe rejection immediately.
      const outcome = commitIntent(intent).then(entry => ({ entry }), error => ({ error }))
      const { finishManualTempSave } = await import('./tempResultOperations')
      await finishManualTempSave(outcome, {
        current: () => current() && intent.repository === artworkRepository && sameTempResultOwner(intent.owner),
        pb, displayedResultHistoryId, releaseTemp,
        forget: () => { if (saveIntent === intent) saveIntent = null },
      })
    } catch (e) { if (!disposed && deps.displayResultUrl.value) pb.flash(tComposablesPrompt('trArchiveFailedKeepCanvas')); console.warn(e) }
    finally { savingResult.value = false }
  }

  /**
   * 回页找回上次未入册的成片（F1/F2 交汇）。只在画布为空时调用；
   * 返回是否发生了恢复（调用方据此提示）。
   */
  async function restoreTempResult(owner: ResultRestoreOwner): Promise<boolean> {
    stopRestore()
    if (!attached || owner.signal.aborted || !owner.current() || deps.displayResultUrl.value || deps.generationBusy.value) return false
    const emptyCurrent = ownsResult(''), revision = generationRevision, repository = artworkRepository, session = imageMediaSession()
    const controller = new AbortController()
    restoreController = controller
    const signal = AbortSignal.any([owner.signal, controller.signal, AbortSignal.timeout(120_000)])
    let publishedCurrent: (() => boolean) | undefined
    const current = () => attached && !signal.aborted && owner.current() && (publishedCurrent ?? emptyCurrent)()
      && revision === generationRevision && !deps.generationBusy.value && repository === artworkRepository && session === imageMediaSession()
    try {
      return await restoreReads.read(async signal => {
        const active = () => !signal.aborted && current()
        const publish = (url: string, adopt: () => void) => {
          if (!active()) return false
          publishingRestore = true
          try { adopt(); publishedCurrent = ownsResult(url); return true }
          finally { publishingRestore = false }
        }
        let restoreActions: typeof import('./tempResultOperations')
        try { restoreActions = await import('./tempResultOperations') }
        catch { if (active()) pb.flash(tComposablesPrompt('trRecoveryModuleFailed')); return false }
        if (!active()) return false
        const candidates = [...pendingAnimaSources.values()].filter(source => source.repository === repository
          && (!source.owner || sameTempResultOwner(source.owner)))
        const source = candidates.at(-1)
        if (source) {
          source.owner ??= tempResultOwner()
          const restored = await restoreActions.restorePendingAnimaSource(source, deps, {
            signal, publish, current: () => active() && source.repository === artworkRepository && Boolean(source.owner && sameTempResultOwner(source.owner)),
            retained: () => pendingAnimaSources.get(source.key) === source,
            adopt: () => { candidates.forEach(candidate => ownedSources.add(candidate.key)) },
            bind: cached => {
              legacyResultUrl = cached.result.url
              if (cached.intent) {
                saveIntent = cached.intent
                bindSaveIntent(saveIntent, cached.result.url, ownsResult(cached.result.url), sourcePartial(cached),
                  matchingLegacy(cached.result.url, cached.result.metadata.id, cached.result.metadata.prompt))
              }
            },
            capture: cached => captureTemp(sourcePartial(cached), cached.result.blob, cached.result.url, ownsResult(cached.result.url)),
          })
          if (restored !== null) return restored
        }
        return restoreActions.restoreUnarchivedResult(deps, storedResultUrl, { signal, current: active, publish },
          (record, url) => { legacyResultUrl = url; legacyRecord = record })
      }, { signal, current }) ?? false
    } catch (error) { if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('trSourceCheckFailed')); return false }
    finally { if (restoreController === controller) restoreController = null }
  }

  /** 用户显式「清除」舞台结果：临时缓冲一并丢弃（显式丢弃优于一切恢复）。 */
  function discardTemp() {
    stopRestore()
    const animaResult = deps.drawEngine.value !== 'sd' ? deps.animaState.value.result : null
    let legacy = legacyResultUrl === deps.displayResultUrl.value
    try { legacy ||= Boolean(matchingLegacy(deps.displayResultUrl.value, animaResult?.metadata.id, animaResult?.metadata.prompt)) }
    catch { legacy = true }
    const taskId = !legacy && hasRuntimeTasks() ? deps.drawEngine.value === 'sd' ? sd.resultTaskId?.value : animaResult?.metadata.id : undefined
    resultRevision += 1
    if (animaResult) void deps.onResultDiscarded(animaResult)
      .catch(() => pb.flash(tComposablesPrompt('trClearRequestPending')))
    ownedSources.forEach(key => settleAnimaSource(pendingAnimaSources.get(key)))
    ownedSources.clear()
    releaseSaveIntent(); legacyRecord = null; legacyResultUrl = ''
    void releaseTemp(undefined, true).catch(() => pb.flash(tComposablesPrompt('trTempClearPendingRetry')))
    if (taskId && isRuntimeTaskId(taskId)) void import('@/api/runtimeTasks').then(api => api.markRuntimeTask(taskId, 'discarded'))
      .catch(() => pb.flash(tComposablesPrompt('trClearInboxUnsynced')))
  }

  return {
    displayedResultHistoryId,
    resultArchived,
    savingResult,
    resultTemporary,
    handleAnimaResult,
    saveCurrentResult,
    restoreTempResult,
    discardTemp,
  }
}
