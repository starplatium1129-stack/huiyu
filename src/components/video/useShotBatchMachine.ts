import { useTrackedTask } from '@/composables/useTaskCenter'
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import { cancelVideoBatch, concatVideoBatch, fetchVideoBatch, type CreateVideoBatchInput, type VideoBatch, type VideoQuality } from '@/api/videoApi'
import { observeAcceptedRuntimeVideoBatch, prepareRuntimeVideoRetry } from '@/api/videoRequests'
import { ApiClientError } from '@/api/client'
import { CONCAT_READ_INTERVAL_MS, CONCAT_READ_TIMEOUT_MS, concatNeedsReadback, readPendingConcat } from '@/api/videoConcatReadback'
import { hasRuntimeTasks, isRuntimeTaskId } from '@/api/runtimeTasks'
import { useVideoRequest, videoRequestSettled, watchVideoDiscard } from '@/composables/video/useVideoRequest'
import { VIDEO_BATCH_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { flushVideoWrites } from '@/storage/videoDraftStorage'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { useVideoStore, type ShotSubmissionRecord } from '@/stores/videoStore'
import type { ShotDraft } from './shotListTypes'
import type { ShotCastRef } from './useReferenceCards'
import { dispatchTransition } from '@/utils/stateMachine'
import { initialStudioQueueState, isQueueWrite, ownsQueueCommand, ownsQueueView, transitionStudioQueue, type QueueCommand, type StudioQueueEvent } from '@/utils/studioQueueState'
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic'

interface ShotBatchMachineDeps {
  shots: Ref<ShotDraft[]>
  identityCard: Ref<string>
  aspectRatio: Ref<VideoBatch['aspectRatio']>
  quality: Ref<VideoQuality>
  recipe: ComputedRef<Pick<CreateVideoBatchInput, 'steps' | 'h3Decoder'>>
  recipeIssue: ComputedRef<string>
  linkLastFrame: Ref<boolean>
  shotReferences: (shot: ShotCastRef) => string[] | undefined
  referencesReady: (shot: ShotCastRef) => boolean
  h3Ready: ComputedRef<boolean>
  online: ComputedRef<boolean>
  inputsBusy?: ComputedRef<boolean>
  batchError: Ref<string>
  onSubmitting: (targets: ShotDraft[]) => Promise<string[]>
  onSubmissionRejected: (targets: ShotDraft[]) => Promise<void>
  onSubmitted: (tokens: string[], batchId?: string) => Promise<void>
}

/** Admission and row provenance survive presentation changes; reads never submit. */
export function useShotBatchMachine(deps: ShotBatchMachineDeps) {
  const { shots, identityCard, aspectRatio, quality, linkLastFrame, shotReferences, h3Ready, online, batchError } = deps
  const batch = ref<VideoBatch | null>(null)
  const operations = shallowRef(initialStudioQueueState)
  const submitting = computed(() => operations.value.type === 'submitting')
  const cancelling = computed(() => operations.value.type === 'cancelling')
  const retrying = computed(() => operations.value.type === 'retrying')
  const restoringConcat = ref(false)
  const missingConcat = computed(() => {
    const value = batch.value
    return value?.status === 'done' && isRuntimeTaskId(value.id) && !value.concatAvailable
      && (value.concatStage === 'processing' || value.concatStage === 'available')
  })
  const concating = computed(() => operations.value.type === 'exporting' || restoringConcat.value)
  const batchReading = computed(() => operations.value.type === 'recovering')
  function dispatch(event: StudioQueueEvent) {
    return dispatchTransition('shot-queue', transitionStudioQueue(operations.value, event), next => { operations.value = next }, { dev: import.meta.env?.DEV })
  }
  function showBatch(value: VideoBatch | null) {
    batch.value = value
    dispatch({ type: 'observe', status: value?.status === 'running' ? 'running' : value?.needsReview || value?.unknown ? 'unverified'
      : value?.status === 'done' ? 'succeeded' : value?.status ?? 'idle' })
  }
  const ownsTrackedTask = ref(false)
  const unboundTaskStatus = ref<'interrupted' | 'failed' | 'cancelled'>('interrupted')
  const batchReadError = ref(''), batchReadRetryable = ref(false)
  const submission = useVideoRequest('batch', VIDEO_BATCH_REQUEST_DRAFT_KEY, async draft => {
    const tokens = Array.isArray(draft.details?.tokens) ? draft.details.tokens.filter((token): token is string => typeof token === 'string') : []
    await deps.onSubmitted(tokens)
  }), videoStore = useVideoStore(), pageOwner = tempResultOwner()
  const legacyVerified = ref(false), reconnectTarget = ref('')
  const shotSubmissions = new WeakMap<ShotDraft, ShotSubmissionRecord>()
  let pollTimer = 0, disposed = false, pageActive = true
  let readRequest: AbortController | null = null
  let concatReadback: AbortController | undefined
  let concatDeadline = 0
  let admitted: { key: string; id: string; session: string } | undefined
  function check() {
    submission.check()
    if (!sameTempResultOwner(pageOwner)) throw new Error(t('batchWorkspaceChanged'))
    if (videoStore.shotsBatchIssue) throw new Error(videoStore.shotsBatchIssue)
  }
  watchVideoDiscard(batch, check)
  function stopReads() {
    restoringConcat.value = false
    window.clearTimeout(pollTimer)
    readRequest?.abort(); readRequest = null
    const state = operations.value
    if (state.type === 'recovering') dispatch({ type: 'settle', ticket: state.ticket })
  }
  function beginOperation(command: QueueCommand) {
    if (disposed) return
    const state = operations.value
    if (isQueueWrite(state)) {
      // An accepted request can be explicitly cancelled from the task center
      // while the first response is still pending. That fence owns a new ticket.
      if (command !== 'cancelling' || !submission.request.value || (state.type !== 'submitting' && state.type !== 'retrying')
        || !dispatch({ type: 'supersedeForCancel', ticket: state.ticket })) return
    } else {
      stopReads()
      if (!dispatch({ type: 'begin', command })) return
    }
    const next = operations.value
    if (!('ticket' in next)) return
    batchReadError.value = ''; batchReadRetryable.value = false
    return next.ticket
  }
  const batchActive = computed(() => operations.value.status === 'running')
  const batchRecoveryPending = computed(() => Boolean(reconnectTarget.value || submission.pending.value || videoStore.shotsBatchIssue
    || videoStore.shotsBatch && !legacyVerified.value || batch.value?.needsReview))
  const batchSelectionPending = computed(() => Boolean(reconnectTarget.value && reconnectTarget.value !== batch.value?.id))
  const canSubmit = computed(() => shots.value.length > 0 && shots.value.every(shot => shot.prompt.trim().length >= 8 && shot.prompt.trim().length <= 4000 && (!shot.imageId || shot.imageName) && deps.referencesReady(shot))
    && !submitting.value && !batchRecoveryPending.value && !deps.inputsBusy?.value && !retrying.value && !cancelling.value && !concating.value
    && h3Ready.value && online.value && !deps.recipeIssue.value && !batchActive.value
    && shots.value.every(shot => !shot.seedText.trim() || Number.isSafeInteger(Number(shot.seedText)) && Number(shot.seedText) >= 0 && Number(shot.seedText) <= 0x7fffffff))
  const canConcat = computed(() => Boolean(batch.value && !batch.value.resultDiscarded && !batchRecoveryPending.value && batch.value.progress.succeeded >= 2 && !batch.value.concatAvailable && batch.value.status === 'done'))
  const progressPercent = computed(() => Math.min(100, Math.round(((batch.value?.progress.succeeded || 0) + (batch.value?.progress.failed || 0)) / Math.max(1, batch.value?.progress.total || 0) * 100)))
  const requestPending = submission.pending
  // A newer inbox receipt can withdraw the pending output between reads.
  watch(missingConcat, missing => {
    if (missing || batchSelectionPending.value) return
    if (restoringConcat.value) stopReads()
    if (batchReadRetryable.value && !batchReading.value) {
      reconnectTarget.value = ''; batchReadError.value = ''; batchReadRetryable.value = false
    }
  })
  function getShotSubmission(shot: ShotDraft) { const value = shotSubmissions.get(shot); return value ? { ...value } : undefined }
  function restoreShotSubmission(shot: ShotDraft, value: ShotSubmissionRecord | undefined) {
    if (value?.batchId && Number.isSafeInteger(value.shotIndex) && value.shotIndex >= 0) shotSubmissions.set(shot, { ...value })
  }
  function submittedIndex(index: number) {
    const value = shots.value[index] && shotSubmissions.get(shots.value[index])
    return value?.batchId === batch.value?.id ? value!.shotIndex : -1
  }
  function serverShot(index: number) { return batch.value?.resultDiscarded ? null : batch.value?.shots[submittedIndex(index)] ?? null }
  async function adopt(value: VideoBatch) {
    check()
    const owned = submission.request.value
    if (!owned || owned.taskId !== value.id) return
    const details = owned.details
    if (details?.retrySource) {
      const source = details.retrySource as { batchId: string }
      if (value.id !== source.batchId) batchError.value = t('batchRetryKeptInTaskCenter')
      return
    }
    if (details?.adopted === true) return
    const tokens = Array.isArray(details?.tokens) ? details.tokens.filter((token): token is string => typeof token === 'string') : []
    await deps.onSubmitted(tokens, value.id)
    if (submission.request.value?.key === owned.key && submission.request.value?.taskId === value.id) {
      await submission.confirmAdoption()
    }
  }
  function healthy(value: VideoBatch) {
    return value.status === 'running' && !value.unknown && !value.needsReview && !value.upstreamSettled
  }
  function rememberAdmission(value: VideoBatch, session: string) {
    const owned = submission.request.value
    // A confirmed receipt plus completed adoption is the earliest safe point
    // to observe by ID. The original key still owns recovery and cancellation.
    admitted = session === imageMediaSession() && owned?.transport === 'runtime' && owned.taskId === value.id
      && isRuntimeTaskId(value.id) && owned.details?.adopted === true && !owned.details.retrySource && healthy(value)
      ? { key: owned.key, id: value.id, session } : undefined
  }
  async function recoverRequest(signal: AbortSignal): Promise<VideoBatch | null> {
    if (!submission.request.value) { check(); return null }
    const value = await submission.observe(signal)
    if (!value || !('shots' in value)) throw new Error(t('batchRequestWrongTaskType'))
    await adopt(value)
    return value
  }
  async function submitBatch() {
    if (disposed || !pageActive || !canSubmit.value) return
    const ticket = beginOperation('submitting')
    if (!ticket) return
    ownsTrackedTask.value = false
    showBatch(null); unboundTaskStatus.value = 'interrupted'
    const targets = shots.value.slice()
    const controller = new AbortController(), mediaSession = imageMediaSession()
    const stopRuntime = onRuntimeChange(() => { if (mediaSession !== imageMediaSession()) controller.abort(new Error(t('batchFrameConnectionChanged'))) })
    batchError.value = ''
    ownsTrackedTask.value = true
    try {
      check()
      const input = { modelId: 'minimax-h3', aspectRatio: aspectRatio.value, quality: quality.value, ...deps.recipe.value, linkLastFrame: linkLastFrame.value,
        shots: targets.map(shot => ({ prompt: [identityCard.value.trim(), shot.prompt.trim()].filter(Boolean).join('\n'), dialogue: shot.dialogue.trim() || undefined,
          shotSize: shot.shotSize || undefined, camera: shot.camera, motion: shot.motion, duration: shot.duration,
          seed: shot.seedText.trim() ? Number(shot.seedText) : undefined, image: shot.imageName || undefined, references: shotReferences(shot) })) }
      const tokens = await deps.onSubmitting(targets)
      controller.signal.throwIfAborted()
      check()
      if (disposed || !pageActive || !ownsQueueView(operations.value, ticket)) return
      if (videoStore.shotsBatch) { videoStore.clearShotsBatch(); await flushVideoWrites() }
      if (disposed || !pageActive || !ownsQueueView(operations.value, ticket)) return
      const value = await submission.submit(input, controller.signal, undefined, { tokens })
      if (!('shots' in value)) throw new Error(t('batchRequestTypeMismatch'))
      // Adoption must finish even after a deep link changes the displayed batch,
      // unless cancellation or unmount already superseded this ticket.
      if (!ownsQueueCommand(operations.value, ticket)) return
      await adopt(value)
      rememberAdmission(value, mediaSession)
      targets.forEach((shot, shotIndex) => shotSubmissions.set(shot, { batchId: value.id, shotIndex }))
      if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) { showBatch(value); ownsTrackedTask.value = true }
    } catch (error) {
      if ((ownsQueueCommand(operations.value, ticket) || disposed) && !submission.pending.value) { await deps.onSubmissionRejected(targets); unboundTaskStatus.value = 'failed' }
      if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) { batchError.value = error instanceof Error ? error.message : t('batchReceiptPendingReview'); batchReadRetryable.value = true; batchReadError.value = batchError.value }
    } finally { stopRuntime(); dispatch({ type: 'settle', ticket }); schedulePoll() }
  }
  function needsPoll() {
    return reconnectTarget.value || submission.pending.value || batchActive.value
      || batch.value?.status === 'paused' && !batch.value.resultDiscarded
  }
  function schedulePoll() {
    window.clearTimeout(pollTimer)
    if (disposed || !pageActive || readRequest || submitting.value || retrying.value || cancelling.value || concating.value) return
    if (needsPoll()) pollTimer = window.setTimeout(() => { if (needsPoll()) void readBatch() }, 3000)
  }
  async function readBatch() {
    if (disposed || !pageActive || readRequest || submitting.value || retrying.value || cancelling.value || operations.value.type === 'exporting') return
    if (!dispatch({ type: 'begin', command: 'recovering' }) || !('ticket' in operations.value)) return
    const ticket = operations.value.ticket, controller = new AbortController()
    readRequest = controller
    try {
      check()
      const current = () => !disposed && pageActive && !controller.signal.aborted && ownsQueueView(operations.value, ticket)
      const owned = submission.request.value
      const session = imageMediaSession()
      let recovered: VideoBatch | null = null
      if (admitted && owned?.key === admitted.key && owned.taskId === admitted.id && session === admitted.session
        && batch.value?.id === admitted.id && !reconnectTarget.value && healthy(batch.value)) {
        try {
          const value = await observeAcceptedRuntimeVideoBatch(owned, controller.signal)
          if (!current()) return
          check()
          if (value && session === imageMediaSession() && healthy(value)) recovered = value
        } catch (error) {
          if (!current()) return
          if (!(error instanceof ApiClientError && (error.status === 404 || error.status === 410 || error.code === 'RUNTIME_EPOCH_CHANGED'))) throw error
        }
      }
      if (!recovered && submission.pending.value) {
        admitted = undefined
        recovered = await recoverRequest(controller.signal)
        if (current() && recovered) rememberAdmission(recovered, session)
      }
      if (disposed || controller.signal.aborted || !ownsQueueView(operations.value, ticket)) return
      const source = submission.request.value?.details?.retrySource as { batchId?: string } | undefined
      const id = reconnectTarget.value || batch.value?.id || source?.batchId || recovered?.id || submission.request.value?.taskId || videoStore.shotsBatch?.batchId
      if (!id) return
      let value = recovered?.id === id ? recovered : (await fetchVideoBatch(id, controller.signal)).batch
      if (disposed || controller.signal.aborted || !ownsQueueView(operations.value, ticket)) return
      check(); submission.update(value)
      if (value.retrySource) {
        if (value.retrySource.batchId === value.id) throw new Error(t('batchRetrySourceUnknown'))
        value = (await fetchVideoBatch(value.retrySource.batchId, controller.signal)).batch
        if (disposed || controller.signal.aborted || !ownsQueueView(operations.value, ticket)) return
        check(); batchError.value = t('batchShowingOriginalRetryInTasks')
      }
      if (disposed || controller.signal.aborted || !ownsQueueView(operations.value, ticket)) return
      legacyVerified.value = !videoStore.shotsBatch || value.id === videoStore.shotsBatch.batchId && videoRequestSettled(value)
      // The runtime settles the shots before encoding. Reopening during that
      // checkpoint owns only a bounded read of the same batch, never a POST.
      const following = restoringConcat.value && batch.value?.id === value.id
      showBatch(value); reconnectTarget.value = ''; batchReadError.value = ''; batchReadRetryable.value = false
      ownsTrackedTask.value = true
      restoringConcat.value = false
      if (missingConcat.value && !submission.pending.value && value.upstreamSettled && !value.needsReview && !value.unknown) {
        if (value.concatStage === 'available') throw new Error(t('batchConcatMissingFile'))
        if (!following) concatDeadline = performance.now() + CONCAT_READ_TIMEOUT_MS
        if (performance.now() < concatDeadline) restoringConcat.value = true
        else {
          batchReadError.value = t('batchConcatTimeout')
          batchReadRetryable.value = true
        }
      } else if (following && value.status === 'done' && !value.needsReview && value.concatStage === 'none'
        && !value.concatAvailable && value.shots.some(shot => shot.resultAvailable)) {
        batchReadError.value = t('batchConcatNotProduced')
      }
    } catch (error) {
      if (disposed || controller.signal.aborted || !ownsQueueView(operations.value, ticket)) return
      batchReadError.value = error instanceof Error ? error.message : t('batchReadFailedRetained')
      if (missingConcat.value && batch.value && !batchSelectionPending.value) {
        reconnectTarget.value = batch.value.id
        if (error instanceof ApiClientError && (error.status === 404 || error.status === 410)) {
          batchReadError.value = t('batchNotFoundDuringConcat')
        }
      }
      restoringConcat.value = false
      batchReadRetryable.value = true
    } finally {
      if (readRequest === controller) {
        readRequest = null
        dispatch({ type: 'settle', ticket })
        if (restoringConcat.value) {
          pollTimer = window.setTimeout(() => { if (restoringConcat.value) void readBatch() }, CONCAT_READ_INTERVAL_MS)
        } else if (!batchReadError.value) schedulePoll()
      }
    }
  }
  async function cancelBatch(original = false) {
    if (cancelling.value || !original && batchSelectionPending.value || !batch.value && !submission.request.value) return
    const ticket = beginOperation('cancelling')
    if (!ticket) return
    admitted = undefined
    if (!original || !batch.value || submission.request.value?.taskId === batch.value.id) ownsTrackedTask.value = true
    try {
      check()
      const owned = submission.request.value
      const value = owned && (original || !batch.value || owned.taskId === batch.value?.id) ? await submission.cancel()
        : batch.value ? (await cancelVideoBatch(batch.value.id)).batch : null
      check()
      if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) {
        if (value && 'shots' in value && (!batch.value || value.id === batch.value.id)) showBatch(value)
        if (!value) {
          reconnectTarget.value = ''; batchReadError.value = ''; batchError.value = t('batchCancelRecorded')
          if (!batch.value) unboundTaskStatus.value = 'cancelled'
        }
      }
    } catch (error) { if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) batchError.value = error instanceof Error ? error.message : t('batchCancelPendingConfirm') }
    finally { dispatch({ type: 'settle', ticket }); schedulePoll() }
  }
  async function retryIndices(indices: number[]) {
    if (!batch.value || batch.value.resultDiscarded || batchActive.value || retrying.value || cancelling.value || concating.value || batchRecoveryPending.value || !indices.length) return
    const ticket = beginOperation('retrying')
    if (!ticket) return
    const id = batch.value.id
    batchError.value = ''
    ownsTrackedTask.value = true
    try {
      check()
      if (isRuntimeTaskId(id) !== hasRuntimeTasks()) throw new Error(t('batchRetryConnectionRequired'))
      const prepared = isRuntimeTaskId(id) ? await prepareRuntimeVideoRetry(id, indices) : { input: { indices }, context: undefined }
      check()
      // The inbox may have removed the source during the retry's preparatory read.
      if (disposed || !pageActive || !ownsQueueView(operations.value, ticket) || batch.value?.id !== id || batch.value.resultDiscarded) return
      const value = await submission.submit(prepared.input, new AbortController().signal, prepared.context, { retrySource: { batchId: id, indices } })
      if (!('shots' in value)) throw new Error(t('batchRetryTypeMismatch'))
      if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) {
        if (value.id === id) showBatch(value)
        else batchError.value = t('batchRetryKeptInTaskCenter')
      }
    } catch (error) {
      if (!disposed && pageActive && ownsQueueView(operations.value, ticket)) {
        batchError.value = error instanceof Error ? error.message : t('batchRetryReceiptPending')
        batchReadError.value = batchError.value; batchReadRetryable.value = true
      }
    } finally { dispatch({ type: 'settle', ticket }); schedulePoll() }
  }
  async function retryShotAt(index: number) {
    const position = submittedIndex(index), value = batch.value?.shots[position]
    if (value && ['failed', 'cancelled'].includes(value.status)) await retryIndices([position + 1])
  }
  async function retryAllFailed() {
    await retryIndices(batch.value?.shots.flatMap((shot, index) => ['failed', 'cancelled'].includes(shot.status) ? [index + 1] : []) || [])
  }
  async function concatBatch() {
    if (!batch.value || !canConcat.value || concating.value || retrying.value || cancelling.value) return
    const ticket = beginOperation('exporting')
    if (!ticket) return
    const id = batch.value.id
    ownsTrackedTask.value = true
    batchError.value = ''
    const controller = new AbortController()
    concatReadback = controller
    const current = () => !disposed && ownsQueueView(operations.value, ticket) && batch.value?.id === id
    try {
      check()
      let value: VideoBatch | null
      try { value = (await concatVideoBatch(id)).batch }
      catch (error) {
        if (!current() || !isRuntimeTaskId(id) || !concatNeedsReadback(error)) throw error
        // The desktop action can outlive its HTTP reply. Observe only the
        // original batch; never replay the POST on transport failure.
        value = await readPendingConcat(async signal => {
          check()
          const result = (await fetchVideoBatch(id, signal)).batch
          check()
          return result
        }, controller.signal)
      }
      if (!current()) return
      check()
      if (!value) throw new Error(t('batchConcatUnconfirmed'))
      submission.update(value)
      showBatch(value)
    } catch (error) { if (current()) batchError.value = error instanceof Error ? error.message : t('batchConcatUnconfirmedRead') }
    finally { if (concatReadback === controller) concatReadback = undefined; dispatch({ type: 'settle', ticket }); if (pageActive) void readBatch() }
  }
  async function reconnectBatch(id = '') {
    if (id && id !== batch.value?.id && id !== submission.request.value?.taskId) trackedTask?.detachBinding()
    ownsTrackedTask.value = false
    admitted = undefined
    concatReadback?.abort(); stopReads(); dispatch({ type: 'detach' })
    reconnectTarget.value = id
    batchReadError.value = ''; batchReadRetryable.value = false
    await readBatch()
  }
  onDeactivated(() => { pageActive = false; admitted = undefined; ownsTrackedTask.value = false; if (!concating.value) dispatch({ type: 'detach' }); stopReads() })
  onActivated(() => { pageActive = true; void readBatch() })
  onBeforeUnmount(() => { disposed = true; pageActive = false; ownsTrackedTask.value = false; concatReadback?.abort(); stopReads(); dispatch({ type: 'dispose' }) })
  const trackedTask = useTrackedTask(() => {
    const current = submitting.value ? null : batch.value
    const unconfirmed = !current ? batchRecoveryPending.value : current.needsReview
      || missingConcat.value
      || submission.pending.value && submission.request.value?.taskId === current.id
    return { kind: 'video', title: t('batchTaskTitle'), backend: current ? { kind: 'video-batch', id: current.id } : undefined,
      route: current ? '/video-studio?mode=shots&batch=' + encodeURIComponent(current.id) : '/video-studio?mode=shots',
      resultRoute: current && !current.resultDiscarded ? '/video-studio?mode=shots&batch=' + encodeURIComponent(current.id) : undefined,
      status: submitting.value || retrying.value || concating.value || current?.status === 'running' ? 'running' : !current ? unboundTaskStatus.value : unconfirmed ? 'interrupted'
        : batchError.value || current.status === 'paused' || current.progress.failed ? 'failed' : current.status === 'cancelled' ? 'cancelled' : 'succeeded',
      progress: unconfirmed ? null : progressPercent.value, message: batchReadError.value || batchError.value }
  }, { get cancel() { return concating.value ? undefined : cancelBatch }, get retry() { return !batchRecoveryPending.value && !batch.value?.resultDiscarded && batch.value?.progress.failed ? retryAllFailed : undefined } },
  () => ownsTrackedTask.value || concating.value)
  return { batch, batchReadError, batchReading, batchReadRetryable, batchRecoveryPending, batchSelectionPending, requestPending,
    submitting, cancelling, concating, retrying, batchActive, canSubmit, canConcat, progressPercent, serverShot, getShotSubmission, restoreShotSubmission,
    submitBatch, cancelBatch: () => cancelBatch(), cancelOriginalRequest: () => cancelBatch(true), retryShotAt, retryAllFailed, concatBatch, reconnectBatch }
}
