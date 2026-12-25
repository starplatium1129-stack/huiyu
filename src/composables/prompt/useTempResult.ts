import { computed, onActivated, onDeactivated, onScopeDispose, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { usePromptBuilderStore, HistoryEntry } from '../../stores/promptBuilderStore.ts'
import type { DrawEngine } from '../../storage/settingsRepository.ts'
import type { AnimaResult, AnimaResultContext } from '../../types/anima.ts'
import type { useAnimaSession } from '../generation/useAnimaSession.ts'
import { hasRuntimeTasks, isRuntimeTaskId } from '../../platform/desktop/runtime.ts'
import type { GeneratedArtworkInput } from '@/application/artwork/artworkSaveInput'
import { captureAnimaArtworkInput } from '@/application/artwork/animaArtworkInput'
import { createImageReadSlot } from '@/utils/imageMedia'
import type { ResultRestoreOwner } from '../generation/animaSessionContract'
import type { TempResultRecord } from '../../utils/tempResult.ts'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>
const restoreReads = createImageReadSlot()
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

export interface TempResultDeps {
  pb: PromptBuilderStore
  drawEngine: Ref<DrawEngine>
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  displayResultUrl: ComputedRef<string>
  displayResultSeed: ComputedRef<number | null>
  generationBusy: ComputedRef<boolean>
  autoSaveToGallery: Ref<boolean>
  onResultRetained(result: AnimaResult): Promise<void>
  onResultDiscarded(result: AnimaResult): Promise<void>
  setDrawEngine: (engine: DrawEngine, options?: { restoreExistingResult?: boolean }) => void
}

/**
 * 绘图页「未入册成片」临时缓冲（2026-09-06 体验报告 F2）。
 *
 * 生命周期：
 * - 直出成片按自动入册偏好入册或写入临时缓冲；
 * - 入册成功或用户点「清除」→ 清除临时缓冲；
 * - 离页/刷新后回页 → restoreTempResult 重建舞台结果。
 */
export function useTempResult(deps: TempResultDeps) {
  const { pb } = deps

  /** 舞台当前结果对应的作品册条目 id（null=尚未入册；原 P1-14 inpaint 锚点）。 */
  const displayedResultHistoryId = ref<string | number | null>(null)
  const savingResult = ref(false)
  const storedResultUrl = ref('')
  let resultRevision = 0
  let generationRevision = 0
  let disposed = false
  let attached = true
  let publishingRestore = false
  let restoreController: AbortController | null = null
  let legacyResultUrl = ''

  function stopRestore() {
    restoreController?.abort()
    restoreController = null
  }

  function ownsResult(url: string) {
    const revision = resultRevision
    return () => !disposed && revision === resultRevision && deps.displayResultUrl.value === url
  }

  watch(deps.displayResultUrl, () => {
    if (!publishingRestore) stopRestore()
    resultRevision += 1
    displayedResultHistoryId.value = null
    legacyResultUrl = ''
  }, { flush: 'sync' })

  watch(deps.generationBusy, busy => {
    if (busy) {
      stopRestore()
      generationRevision += 1
    }
  }, { flush: 'sync', immediate: true })

  onDeactivated(() => { attached = false; stopRestore() })
  onActivated(() => { attached = true })
  onScopeDispose(() => {
    disposed = true
    stopRestore()
    resultRevision += 1
  }, true)

  const resultTemporary = computed(() => Boolean(deps.displayResultUrl.value && storedResultUrl.value === deps.displayResultUrl.value))
  const resultArchived = computed<boolean | null>(() =>
    deps.displayResultUrl.value ? displayedResultHistoryId.value !== null : null)

  function currentContext(): AnimaResultContext | null {
    return deps.animaState.value.resultContext ?? null
  }

  function resultPartial(result: AnimaResult, context: AnimaResultContext | null): Omit<TempResultRecord, 'imageId' | 'savedAt'> {
    return {
      engine: result.metadata.engine,
      prompt: result.metadata.prompt,
      negative: result.metadata.negative,
      seed: result.metadata.seed,
      size: `${result.metadata.width}x${result.metadata.height}`,
      animaMetadata: result.metadata,
      context,
    }
  }

  /** 替换式写入临时缓冲并回收旧 blob。 */
  async function captureTemp(
    partial: Omit<TempResultRecord, 'imageId' | 'savedAt'>,
    blob: Blob,
    url = deps.displayResultUrl.value,
    current = ownsResult(url),
  ) {
    if (legacyResultUrl !== url && hasRuntimeTasks() && isRuntimeTaskId(partial.animaMetadata?.id || '')) {
      if (current()) storedResultUrl.value = url
      return
    }
    if (!current()) return
    try {
      const { captureTempResult } = await import('./tempResultOperations')
      await captureTempResult({ partial: clone(partial), blob }, {
        current,
        flash: message => pb.flash(message),
        publish: () => { storedResultUrl.value = url; legacyResultUrl = url },
      })
    } catch (error) {
      console.warn('[temp-result] capture failed', error)
      if (current()) pb.flash(tComposablesPrompt('trSaveFailedKeepCanvas'))
    }
  }

  /** 入册或显式丢弃后清除临时缓冲。 */
  async function releaseTemp(saved?: HistoryEntry, discard = false) {
    if (!discard && storedResultUrl.value && storedResultUrl.value !== deps.displayResultUrl.value) return
    const { releaseTempResult } = await import('./tempResultOperations')
    await releaseTempResult(saved ? { image_id: saved.image_id } : undefined, () => { storedResultUrl.value = '' })
  }

  /** Anima/Krea 直出成功：按偏好入册或落临时缓冲。 */
  async function handleAnimaResult(result: AnimaResult) {
    const url = result.url
    const current = ownsResult(url)
    const autoSave = deps.autoSaveToGallery.value
    const captured = { ...result, metadata: clone(result.metadata) }
    const context = clone(currentContext())
    const runtimeTaskId = legacyResultUrl !== url && hasRuntimeTasks() && isRuntimeTaskId(captured.metadata.id)
      ? captured.metadata.id : undefined

    if (!autoSave) {
      if (current()) displayedResultHistoryId.value = null
      if (runtimeTaskId) { storedResultUrl.value = url; return }
      await captureTemp(resultPartial(captured, context), captured.blob, url, current)
      await deps.onResultRetained(captured).catch(() => {})
      return
    }

    try {
      if (!captured.blob.size) throw new Error(tComposablesPrompt('trEmptyOutput'))
      const artwork = captureAnimaArtworkInput(captured, context, { story: String(pb.story || '').trim(), scene: pb.sceneId }, runtimeTaskId)
      const saved = await pb.commitHistoryEntry(artwork)
      if (!saved) throw new Error(tComposablesPrompt('trGalleryWriteFailed'))
      if (current()) {
        displayedResultHistoryId.value = saved.id
        try { await releaseTemp(saved); pb.flash(tComposablesPrompt('trAutoSaved')) }
        catch { pb.flash(tComposablesPrompt('trAutoSavedClearPending')) }
      }
      await deps.onResultRetained(captured).catch(() => {})
    } catch (e) {
      console.warn('anima direct autosave failed', e)
      if (!current()) return
      pb.flash(tComposablesPrompt('trAutoSaveFailedKeepTemp'))
      await captureTemp(resultPartial(captured, context), captured.blob, url, current)
      await deps.onResultRetained(captured).catch(() => {})
    }
  }

  /** 手动「保存快照」：入册成功即释放临时缓冲。 */
  async function saveCurrentResult() {
    if (savingResult.value || displayedResultHistoryId.value !== null) return
    savingResult.value = true
    try {
      const url = deps.displayResultUrl.value
      if (!url) { pb.flash(tComposablesPrompt('trNoResultToSave')); return }
      const current = ownsResult(url)
      const animaResult = deps.animaState.value.result
      if (!animaResult) { pb.flash(tComposablesPrompt('trOutputExpired')); return }
      const taskId = legacyResultUrl !== url && hasRuntimeTasks() && isRuntimeTaskId(animaResult.metadata.id || '')
        ? animaResult.metadata.id : undefined
      const input: GeneratedArtworkInput = captureAnimaArtworkInput(animaResult, clone(currentContext()), {}, taskId)
      if (!input.blob.size) { pb.flash(tComposablesPrompt('trOutputExpired')); return }
      if (!current()) return
      const saved = await pb.commitHistoryEntry(input)
      if (!saved) {
        if (current()) pb.flash(tComposablesPrompt('trArchiveFailedKeepCanvas'))
        return
      }
      if (current()) {
        displayedResultHistoryId.value = saved.id
        try { await releaseTemp(saved) }
        catch { pb.flash(tComposablesPrompt('trArchivedTempClearPending')); return }
        pb.flash(tComposablesPrompt('trSavedLocalGallery'))
      }
    } catch (e) {
      if (!disposed && deps.displayResultUrl.value) pb.flash(tComposablesPrompt('trArchiveFailedKeepCanvas'))
      console.warn(e)
    } finally {
      savingResult.value = false
    }
  }

  /** 回页找回上次未入册的成片，仅在画布为空时调用。 */
  async function restoreTempResult(owner: ResultRestoreOwner): Promise<boolean> {
    stopRestore()
    if (!attached || owner.signal.aborted || !owner.current() || deps.displayResultUrl.value || deps.generationBusy.value) return false
    const emptyCurrent = ownsResult('')
    const revision = generationRevision
    const controller = new AbortController()
    restoreController = controller
    const signal = AbortSignal.any([owner.signal, controller.signal, AbortSignal.timeout(120_000)])
    let publishedCurrent: (() => boolean) | undefined
    const current = () => attached && !signal.aborted && owner.current()
      && (publishedCurrent ?? emptyCurrent)() && revision === generationRevision && !deps.generationBusy.value
    try {
      return await restoreReads.read(async readSignal => {
        const active = () => !readSignal.aborted && current()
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
        return restoreActions.restoreUnarchivedResult(
          deps,
          storedResultUrl,
          { signal: readSignal, current: active, publish },
          url => { legacyResultUrl = url },
        )
      }, { signal, current }) ?? false
    } catch (error) {
      if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('trSourceCheckFailed'))
      return false
    } finally {
      if (restoreController === controller) restoreController = null
    }
  }

  /** 用户显式「清除」舞台结果：临时缓冲一并丢弃。 */
  function discardTemp() {
    stopRestore()
    const animaResult = deps.animaState.value.result
    const isLegacy = legacyResultUrl === deps.displayResultUrl.value
    const taskId = !isLegacy && hasRuntimeTasks() ? animaResult?.metadata.id : undefined
    resultRevision += 1
    if (animaResult) {
      void deps.onResultDiscarded(animaResult).catch(() => pb.flash(tComposablesPrompt('trClearRequestPending')))
    }
    legacyResultUrl = ''
    void releaseTemp(undefined, true).catch(() => pb.flash(tComposablesPrompt('trTempClearPendingRetry')))
    if (taskId && isRuntimeTaskId(taskId)) {
      void import('@/api/runtimeTasks')
        .then(api => api.markRuntimeTask(taskId, 'discarded'))
        .catch(() => pb.flash(tComposablesPrompt('trClearInboxUnsynced')))
    }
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
