import { assertRequestOwner, clearRequestDraft, writeRequestDraft } from '@/storage/requestDraft'
import { computed, ref, toRaw, type Ref } from 'vue'
import type { ApiClient } from '@/api/client'
import { AcceptedTaskTerminalError, TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { cancelDirectImageRequest, DirectRequestRejected } from '@/api/directImageApi'
import { hasRuntimeTasks } from '@/platform/desktop/runtime'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { readTempResult, sameTempResultOwner } from '@/utils/tempResult'
import { IMAGE_REQUEST_DRAFT_KEY } from '@/utils/storageKeys'
import { newImageRequestDraft, readImageRequestDraft, type ImageRequestDraft } from '@/storage/imageRequestDraft'
import type { AnimaGenerationState, AnimaPublicJob, AnimaResult } from '@/types/anima'
import type { TaskRecord } from '../../../types/tasks'
import { nativeAnimaRequestBlocker, automaticMaskBlocker } from './animaRequest'
import { animaRequestPayload, type AnimaRequest, type AnimaSessionOptions, type AnimaSubmission } from './animaSessionContract'
import { tComposablesGeneration } from '@/i18n/composablesGeneration'

const busy = (state: AnimaGenerationState) => ['submitting', 'running', 'cancelling'].includes(state.phase)
const STOP_REQUEST_TIMEOUT = 10_000
const STOP_CONFIRMATION_TIMEOUT = 30_000
/** Owns a single frozen request across page lifetimes; transports own acceptance/observation. */
export function useAnimaTask(options: AnimaSessionOptions, client: ApiClient, state: Ref<AnimaGenerationState>, view: {
  capture(overrides?: Partial<AnimaRequest>): AnimaSubmission | null
  patch(patch: Partial<AnimaGenerationState>): void
  stash(): void; discardStashed(): void
}) {
  const pending = ref<ImageRequestDraft | null>(null), storageError = ref('')
  let serial = 0, disposed = false, controller: AbortController | null = null
  let cancellation: Promise<void> | null = null
  let resultIdentityWrite: Promise<void> | null = null
  const completed = new WeakMap<Blob, AnimaSubmission>()
  const hasPending = computed(() => Boolean(pending.value || storageError.value))
  function restorePending() {
    try { pending.value = readImageRequestDraft(IMAGE_REQUEST_DRAFT_KEY); storageError.value = '' }
    catch (error) { storageError.value = error instanceof Error ? error.message : String(error) }
    if (pending.value && sameTempResultOwner(pending.value.owner)) options.activateResult(pending.value.submission.family)
    if (hasPending.value && !busy(state.value)) view.patch({ phase: 'failed', backendStatus: 'unknown', statusText: storageError.value || tComposablesGeneration('uatPendingKept'), errorMsg: '', errorReport: null })
    return hasPending.value
  }
  async function acknowledge(draft: ImageRequestDraft) {
    await clearRequestDraft(IMAGE_REQUEST_DRAFT_KEY, draft)
    if (pending.value?.key === draft.key) pending.value = null
  }
  async function acknowledgeResult(result: AnimaResult) {
    const draft = pending.value
    if (draft?.resultId === result.metadata.id) { await resultIdentityWrite; await acknowledge(draft) }
  }
  async function discardResult(result: AnimaResult) {
    const draft = pending.value
    if (draft?.resultId === result.metadata.id) await acknowledge(draft)
  }
  function resultSubmission(): AnimaSubmission | null {
    const result = state.value.result, submission = result && completed.get(toRaw(result.blob))
    return result && submission && Number.isSafeInteger(result.metadata.seed) && result.metadata.seed >= 0
      ? JSON.parse(JSON.stringify({ ...submission, request: { ...submission.request, seed: result.metadata.seed } })) as AnimaSubmission : null
  }
  async function generate(overrides: Partial<AnimaRequest> = {}, frozen?: AnimaSubmission, recoverOnly = false,
    confirmingStop?: { draft: ImageRequestDraft; receipt: TaskRecord | AnimaPublicJob }): Promise<void> {
    if (disposed || controller || !confirmingStop && busy(state.value)) return
    if (!confirmingStop) restorePending()
    if (storageError.value) { options.flash(storageError.value); return }
    let draft = confirmingStop?.draft ?? pending.value
    if (recoverOnly && !draft) { options.flash(tComposablesGeneration('uatNoPending')); return }
    // A read-only recovery must not submit an unsent preparation draft.
    if (recoverOnly && draft && !draft.submitted) { await cancel(); return }
    const submission = draft?.submission ?? (frozen ? JSON.parse(JSON.stringify({ ...frozen, request: { ...frozen.request, ...overrides } })) as AnimaSubmission : view.capture(overrides))
    if (!submission) return
    if (!draft && submission.context) submission.context.noLora = !submission.request.loraId
    const { request, family } = submission, runtime = hasRuntimeTasks()
    const receipt = confirmingStop?.receipt
    const provider = state.value.provider === 'native' ? 'native' : 'comfy'
    if (!draft) {
      if (frozen && family !== options.getFamily()) { options.flash(tComposablesGeneration('uatEngineChanged')); return }
      if (!state.value.online && !state.value.managedStartAvailable) { options.flash(tComposablesGeneration('uatServiceNotReady', { msg: state.value.checkMsg })); return }
      const blocker = state.value.provider === 'native' && nativeAnimaRequestBlocker(state.value.models, request)
        || request.maskPrompt && automaticMaskBlocker(state.value)
      if (blocker) { options.flash(blocker); return }
    }
    const requestSerial = ++serial, abort = new AbortController()
    controller = abort
    const current = () => !disposed && !abort.signal.aborted && requestSerial === serial
    const signal = confirmingStop ? AbortSignal.any([abort.signal, AbortSignal.timeout(STOP_CONFIRMATION_TIMEOUT)]) : abort.signal
    const canUpdateProgress = () => current() && !confirmingStop
      && !(state.value.phase === 'cancelling' && (cancellation || state.value.errorMsg))
    const resuming = Boolean(draft?.submitted)
    let restoreCurrent: (() => boolean) | undefined
    try {
      if (draft) {
        assertRequestOwner(draft, runtime)
        const retained = readTempResult()
        if (draft.resultId && retained?.animaMetadata?.id === draft.resultId) {
          const owner = options.getRestoreOwner(), restoreSignal = AbortSignal.any([abort.signal, owner.signal])
          restoreCurrent = () => current() && !restoreSignal.aborted && owner.current()
          if (!restoreCurrent()) return
          await acknowledge(draft)
          if (!restoreCurrent()) return
          const restored = await options.restoreResult({ signal: restoreSignal, current: restoreCurrent })
          if (!restoreCurrent() || !restored) return
          view.patch({ phase: state.value.result ? 'succeeded' : 'idle', backendStatus: undefined, statusText: tComposablesGeneration('uatRestoredTemp'), errorMsg: '', errorReport: null })
          return
        }
      }
      if (!confirmingStop) view.patch({ phase: 'submitting', backendStatus: undefined, statusText: resuming ? tComposablesGeneration('uatQueryingOrig') : tComposablesGeneration('uatPreparing'), progress: null, previewDataUrl: null, errorMsg: '', errorReport: null })
      const transport = await import('./animaImageTransport')
      if (!current()) return
      if (!resuming && isLocalStudioHost()) {
        view.patch({ statusText: tComposablesGeneration('uatReleasingVoice'), progressText: tComposablesGeneration('uatReleasingVoice'), progress: null })
        await client.request('/api/local-setup/llama', { method: 'DELETE', signal: abort.signal, timeoutMs: 15_000, validate: value => value.ok === true })
        if (!current()) return
        view.patch({ statusText: tComposablesGeneration('uatPreparing'), progressText: tComposablesGeneration('uatPreparing') })
      }
      if (!draft) {
        draft = { ...newImageRequestDraft(submission, runtime), submitted: true }
        pending.value = draft
        await writeRequestDraft(IMAGE_REQUEST_DRAFT_KEY, draft)
      } else if (!draft.submitted) {
        draft.submitted = true
        await writeRequestDraft(IMAGE_REQUEST_DRAFT_KEY, draft)
      }
      if (!current()) return
      view.stash()
      if (!confirmingStop) view.patch({ phase: 'submitting', backendStatus: undefined, job: null, currentNode: null, resultContext: null, progress: null, elapsedSeconds: 0,
        progressText: resuming ? tComposablesGeneration('uatQueryingOrigProgress') : tComposablesGeneration('uatSubmittingProgress'), statusText: resuming ? tComposablesGeneration('uatRestoringTask') : tComposablesGeneration('uatSubmittingTask'), errorMsg: '', errorReport: null })
      const owned = draft
      const onResult = async (result: AnimaResult) => {
        if (!current()) return
        completed.set(toRaw(result.blob), JSON.parse(JSON.stringify(submission)) as AnimaSubmission)
        if (runtime) {
          await acknowledge(owned)
        } else {
          owned.resultId = result.metadata.id
          const stable = writeRequestDraft(IMAGE_REQUEST_DRAFT_KEY, owned)
          resultIdentityWrite = stable
          void stable.catch(() => {})
        }
        if (current()) await options.onResult(result)
        if (!runtime) await resultIdentityWrite?.catch(() => {})
        if (current() && state.value.result?.url === result.url) view.patch({
          phase: 'succeeded', backendStatus: undefined,
          statusText: runtime ? tComposablesGeneration('aitCompletedInbox') : tComposablesGeneration('aitCompleted'),
          progressText: tComposablesGeneration('aitCompleted'),
        })
      }
      if (runtime) await transport.runRuntimeAnima({ input: animaRequestPayload(request), key: draft.key, resume: resuming,
        accepted: receipt && 'taskId' in receipt ? receipt : undefined,
        signal, family, context: submission.context, state, canUpdateProgress, isCurrent: () => current() && !signal.aborted,
        onSubmitting: () => {}, discardStashed: view.discardStashed, onResult })
      else await transport.runDirectAnima({ client, request, family, signal, current: () => current() && !signal.aborted, canUpdateProgress, requestKey: draft.key, resume: resuming,
        accepted: receipt && 'id' in receipt ? receipt : undefined,
        state, context: submission.context, patch: view.patch, discardStashed: view.discardStashed, onResult })
    } catch (error) {
      if (!current() || restoreCurrent && !restoreCurrent()) return
      const definitive = error instanceof DirectRequestRejected || error instanceof AcceptedTaskTerminalError
        || !resuming && error instanceof TaskSubmissionRejected && error.requestKey === draft?.key
      if (!definitive && !confirmingStop && cancellation && state.value.phase === 'cancelling') return
      if (definitive && draft) {
        try { await acknowledge(draft) } catch (failure) { if (current() && (!restoreCurrent || restoreCurrent())) options.flash(failure instanceof Error ? failure.message : String(failure)) }
      }
      const { imageFailurePatch } = await import('./animaImageTransport')
      if (!current() || restoreCurrent && !restoreCurrent()) return
      view.patch(error instanceof AcceptedTaskTerminalError && error.status === 'cancelled'
        ? { phase: 'cancelled', statusText: tComposablesGeneration('uatTaskCancelled'), previewDataUrl: null, errorMsg: '', errorReport: null }
        : { ...imageFailurePatch(error, hasPending.value ? confirmingStop ? tComposablesGeneration('uatStopUnconfirmedCheck') : tComposablesGeneration('uatOrigKeptRecheck') : tComposablesGeneration('uatFailed'), provider), previewDataUrl: null, ...(hasPending.value ? { backendStatus: 'unknown' } : {}) })
    } finally { if (controller === abort) controller = null }
  }
  async function cancelOnce() {
    const draft = pending.value
    if (!draft && !busy(state.value)) return
    if (!draft?.submitted) {
      const cancelledSerial = ++serial
      controller?.abort(); controller = null
      if (draft) {
        try { await acknowledge(draft) } catch { if (pending.value?.key === draft.key) pending.value = null }
      }
      if (!disposed && serial === cancelledSerial) view.patch({ phase: 'cancelled', backendStatus: undefined, statusText: tComposablesGeneration('uatPrepStopped'), errorMsg: '', errorReport: null })
      return
    }
    const currentSerial = serial
    const current = () => !disposed && serial === currentSerial && pending.value?.key === draft.key && !pending.value.resultId
    if (!current()) return
    const signal = AbortSignal.timeout(STOP_REQUEST_TIMEOUT)
    view.patch({ phase: 'cancelling', statusText: tComposablesGeneration('uatSendingStop'), progress: null, previewDataUrl: null, errorMsg: '' })
    try {
      const cancelRuntime = draft.transport === 'runtime' ? (await import('@/api/runtimeTasks')).cancelRuntimeTaskKey : undefined
      if (!current()) return
      const receipt = cancelRuntime ? await cancelRuntime(draft.key, signal) : await cancelDirectImageRequest(draft.submission.family, draft.key, runtimeResourceIdentity(), client, signal)
      if (!current()) return
      const confirmed = !receipt || receipt.status === 'cancelled' && receipt.upstreamSettled === true
        && ('recoveryState' in receipt ? receipt.recoveryState === 'normal' : receipt.unknown === false)
      const stoppedSerial = ++serial
      controller?.abort(); controller = null
      if (confirmed) {
        await acknowledge(draft)
        if (!disposed && serial === stoppedSerial) view.patch({ phase: 'cancelled', backendStatus: undefined, statusText: tComposablesGeneration('uatStoppedGen'), errorMsg: '', errorReport: null })
      } else {
        view.patch({ statusText: tComposablesGeneration('uatStopRecorded') })
        void generate({}, undefined, true, { draft, receipt })
      }
    } catch (error) {
      if (current()) {
        // Keep the frozen key for recovery; never auto-retry POST on uncertain cancel.
        serial++
        controller?.abort(); controller = null
        view.patch({ phase: 'failed', backendStatus: 'unknown', statusText: tComposablesGeneration('uatStopUnconfirmedCancel'), errorMsg: error instanceof Error ? error.message : String(error), errorReport: null })
      }
    }
  }
  function cancel() { return cancellation ??= cancelOnce().finally(() => { cancellation = null }) }
  function dispose() { disposed = true; serial++; controller?.abort(); controller = null }
  return { generate, recover: () => generate({}, undefined, true), restorePending, hasPending, acknowledgeResult, discardResult, resultSubmission, cancel, dispose }
}
