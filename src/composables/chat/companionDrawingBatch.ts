import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import { ApiClientError } from '@/api/client'
import { changeCompanionDrawingItem, companionDrawingBatch, readCompanionDrawingPrompt, type CompanionBatch } from '@/api/companionDrawingApi'
import { hasRuntimeTasks, runtimeTaskDraftSlot } from '@/platform/desktop/runtime'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { assertRequestOwner, clearRequestDraft, newRequestDraft, readRequestDraft, writeRequestDraft, type RequestDraft } from '@/storage/requestDraft'
import { COMPANION_DRAWING_BATCH_KEY } from '@/utils/storageKeys'
import { abortableTask } from '@/utils/abortableTask'
import { parseCompanionChatImages } from '@/utils/chatStorageSchema'
import { archiveTaskResult } from '@/composables/tasks/taskArtwork'
import type { CompanionToolContext } from './companionChatTools'
import type { CompanionToolResult } from './executeCompanionTool'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

// This name is carried into saved room backgrounds. Locale changes must not
// change image metadata; the drawing card formats a separate display caption.
export function batchResultImageName(number: number, sceneTitle: string, original: boolean): string {
  return (original ? tComposablesCompanionLazy('batchImageLabelOriginal', { index: number, scene: sceneTitle }) : tComposablesCompanionLazy('batchImageLabel', { index: number, scene: sceneTitle })).slice(0, 240)
}

interface BatchDraft extends RequestDraft {
  character: string
  branch: string
  input: Record<string, unknown>
}

let busy = false

/** The gateway retains the batch results, but the legacy gallery has its own media store. */
async function archiveLegacyCompanionBatch(batch: CompanionBatch, signal: AbortSignal): Promise<CompanionBatch> {
  if (hasRuntimeTasks()) return batch
  const jobs = []
  for (const job of batch.jobs) {
    signal.throwIfAborted()
    if (job.status !== 'succeeded' || !job.taskId) {
      jobs.push(job)
      continue
    }
    try {
      const artwork = await archiveTaskResult(job.taskId, 0, undefined, signal)
      jobs.push({ ...job, imageId: artwork.image_id, historyId: String(artwork.id) })
    } catch {
      signal.throwIfAborted()
      jobs.push({ ...job, historyId: undefined })
    }
  }
  return { ...batch, jobs }
}

function readBatchDraft(slot: string): BatchDraft | null {
  const draft = readRequestDraft(slot)
  if (!draft) return null
  if (typeof draft.character !== 'string' || typeof draft.branch !== 'string'
    || !draft.input || typeof draft.input !== 'object' || Array.isArray(draft.input)) {
    throw new Error(tComposablesCompanionLazy('batchRecordUnreadable'))
  }
  return draft as unknown as BatchDraft
}

export async function acknowledgeCompanionBatch(id: string) {
  const slot = runtimeTaskDraftSlot(COMPANION_DRAWING_BATCH_KEY)
  const draft = readBatchDraft(slot)
  if (draft?.key !== id) return
  assertRequestOwner(draft, true)
  await clearRequestDraft(slot, draft)
}

export async function generateCompanionDrawingBatch(args: Record<string, unknown>, context: CompanionToolContext,
  { background = false } = {}): Promise<CompanionToolResult> {
  const slot = runtimeTaskDraftSlot(COMPANION_DRAWING_BATCH_KEY)
  if (busy) throw new Error(tComposablesCompanionLazy('batchBusyProcessingPrev'))
  if (background && !context.onDrawingBatch) throw new Error(tComposablesCompanionLazy('batchNoSaveEntry'))
  const { action = 'generate', ...input } = args
  if (action !== 'generate' && action !== 'preview' && action !== 'resume' && action !== 'cancel') throw new Error(tComposablesCompanionLazy('batchInvalidAction'))
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30 * 60_000)])
  signal.throwIfAborted()
  busy = true
  let draft: BatchDraft | null = null
  let cancellation: ReturnType<typeof companionDrawingBatch> | undefined
  const checkOwner = (original: BatchDraft) => {
    if (slot !== runtimeTaskDraftSlot(COMPANION_DRAWING_BATCH_KEY)) throw new Error(tComposablesCompanionLazy('batchWorkspaceChanged'))
    assertRequestOwner(original, true)
  }
  const stop = () => {
    if (context.signal.reason !== 'user-cancel' || !draft?.submitted || cancellation) return
    const original = draft
    cancellation = Promise.resolve().then(() => {
      checkOwner(original)
      return companionDrawingBatch(original.key, 'DELETE')
    })
    void cancellation.catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    draft = readBatchDraft(slot)
    const recovering = !!draft
    if (draft) {
      checkOwner(draft)
      if (draft.character !== context.character || draft.branch !== context.branch) {
        throw new Error(tComposablesCompanionLazy('batchReturnToOriginalBranch'))
      }
    } else {
      if (action !== 'generate' && action !== 'preview') return { ok: false, output: tComposablesCompanionLazy('batchNonePending') }
      draft = { ...newRequestDraft(true), character: context.character, branch: context.branch,
        input: { ...input, preview: action === 'preview' } }
      await writeRequestDraft(slot, draft)
    }
    signal.throwIfAborted()
    checkOwner(draft)
    const id = draft.key
    let batch = recovering ? await companionDrawingBatch(id, 'GET', signal) : null
    if (action === 'cancel') batch = await companionDrawingBatch(id, 'DELETE', signal)
    else if (action === 'resume' && batch?.state === 'paused') batch = await companionDrawingBatch(id, 'PATCH', signal)
    if (!batch) {
      context.report(recovering ? tComposablesCompanionLazy('batchCheckingPrev') : tComposablesCompanionLazy('batchPreparingRecipe'))
      if (!draft.submitted) {
        draft = { ...draft, submitted: true }
        await writeRequestDraft(slot, draft)
      }
      signal.throwIfAborted()
      checkOwner(draft)
      try {
        // A lost response can replay only the frozen input under the original ID.
        batch = await companionDrawingBatch(id, 'POST', signal, draft.input)
      } catch (error) {
        if (!signal.aborted && error instanceof ApiClientError && error.responseBody?.submissionNotAccepted === true) {
          await clearRequestDraft(slot, draft)
        }
        throw error
      }
    }
    if (batch) await context.onDrawingBatch?.(id)
    if (background && batch) {
      // onDrawingBatch 持久化原对话之后才释放冻结的提交记录。
      signal.throwIfAborted(); checkOwner(draft)
      await acknowledgeCompanionBatch(id)
      return { ok: true, drawingBatchId: id, output: recovering ? tComposablesCompanionLazy('batchRecoveredNotSubmitted') : '' }
    }
    while (batch?.state === 'running' || batch?.state === 'cancelling') {
      const done = batch.jobs.filter(job => ['succeeded', 'failed', 'cancelled'].includes(job.status)).length
      context.report(batch.state === 'cancelling' ? tComposablesCompanionLazy('batchStoppingImages') : tComposablesCompanionLazy('localDrawProgress', { done, total: batch.jobs.length }))
      await abortableTask(() => new Promise<void>(resolve => setTimeout(resolve, 2000)), signal)
      checkOwner(draft)
      batch = await companionDrawingBatch(id, 'GET', signal)
    }
    if (!batch) throw new Error(tComposablesCompanionLazy('batchReceiptUnavailable'))
    signal.throwIfAborted()
    checkOwner(draft)
    if (batch.state === 'draft') {
      const output = tComposablesCompanionLazy('batchPlanReady')
      return { ok: true, output, drawingBatchId: id }
    }
    batch = await archiveLegacyCompanionBatch(batch, signal)
    checkOwner(draft)
    const images = parseCompanionChatImages(batch.jobs.filter(job => job.status === 'succeeded').map(job => ({
      path: `/api/tasks/v1/${job.taskId}/results/0`,
      name: tComposablesCompanionLazy('batchVariantLabel', { scene: job.sceneTitle, index: job.variant + 1 }).slice(0, 240),
      taskId: job.taskId, imageId: job.imageId, artworkId: job.historyId,
    })))
    const failures = [...new Set(batch.jobs.map(job => job.error).filter(Boolean))].join('；')
    const paused = batch.state === 'paused'
    const status = paused ? tComposablesCompanionLazy('batchPausedStatus', { detail: batch.error || tComposablesCompanionLazy('batchCheckOriginalResume') })
      : batch.state === 'cancelled' ? tComposablesCompanionLazy('batchStoppedStatus') : ''
    const saved = images.filter(image => image.artworkId).length
    const archive = saved === images.length ? tComposablesCompanionLazy('batchArchiveAllSaved')
      : tComposablesCompanionLazy('batchArchivePartialSaved', { saved })
    const output = (recovering && (action === 'generate' || action === 'preview') ? tComposablesCompanionLazy('batchCheckedPrevNotSubmitted') : '')
      + (images.length ? tComposablesCompanionLazy('batchGeneratedSummary', { done: images.length, total: batch.jobs.length, archive }) : tComposablesCompanionLazy('batchNoImagesReturned'))
      + status + (failures ? tComposablesCompanionLazy('batchPartialFailures', { failures }) : '')
    if (!images.length && !paused) await clearRequestDraft(slot, draft)
    return { ok: images.length > 0, output, images, ...(!paused ? { drawingBatchId: id } : {}) }
  } catch (error) {
    if (signal.aborted) {
      stop()
      if (draft && !draft.submitted) await clearRequestDraft(slot, draft)
      if (cancellation) await cancellation
      if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
        throw new Error(tComposablesCompanionLazy('batchWaitTimedOut'))
      }
    }
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    busy = false
  }
}

export const drawingBatchActive = (batch: CompanionBatch | null) => batch?.state === 'running' || batch?.state === 'cancelling'

export function useCompanionDrawingCard(batchId: string) {
  const root = ref<HTMLElement>()
  const batch = shallowRef<CompanionBatch | null>(null)
  const editor = shallowRef<{ index: number; revision: number; prompt: string } | null>(null)
  const error = ref('')
  const busyCard = ref(false)
  const loading = ref(true)
  const visible = ref(false)
  let observer: IntersectionObserver | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let reading: AbortController | undefined
  let action: AbortController | undefined
  let active = true

  function stopReading() {
    clearTimeout(timer)
    reading?.abort()
    reading = undefined
  }
  function follow() {
    clearTimeout(timer)
    if (active && visible.value && !document.hidden && !busyCard.value && drawingBatchActive(batch.value)) {
      timer = setTimeout(() => { void reload() }, 2000)
    }
  }
  async function reload() {
    if (!active || !visible.value || document.hidden || busyCard.value) return
    stopReading()
    const current = reading = new AbortController()
    try {
      const latest = await companionDrawingBatch(batchId, 'GET', current.signal)
      if (current.signal.aborted) return
      batch.value = latest
      error.value = latest ? '' : tComposablesCompanionLazy('batchCardUnavailable')
      if (latest && !drawingBatchActive(latest) && latest.jobs.some(job => job.status === 'succeeded')) {
        const archived = await archiveLegacyCompanionBatch(latest, current.signal)
        if (reading === current && !current.signal.aborted) batch.value = archived
      }
    } catch (reason) {
      if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : tComposablesCompanionLazy('batchProgressUnavailable')
    } finally {
      if (reading === current) {
        reading = undefined
        loading.value = false
        if (!error.value) follow()
      }
    }
  }
  async function act(operation: (signal: AbortSignal) => Promise<void>) {
    if (busyCard.value || !active) return false
    stopReading()
    const current = action = new AbortController()
    busyCard.value = true
    error.value = ''
    try {
      await operation(current.signal)
      return !current.signal.aborted
    } catch (reason) {
      if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : tComposablesCompanionLazy('batchActionUnconfirmed')
      return false
    } finally {
      if (action === current) {
        action = undefined
        busyCard.value = false
        if (!error.value) follow()
      }
    }
  }
  async function control(method: 'PATCH' | 'DELETE') {
    await act(async signal => {
      const latest = await companionDrawingBatch(batchId, method, signal)
      signal.throwIfAborted()
      batch.value = latest
      editor.value = null
    })
  }
  async function edit(index: number) {
    return act(async signal => {
      const latest = await readCompanionDrawingPrompt(batchId, index, signal)
      signal.throwIfAborted()
      if (latest) editor.value = { index, ...latest }
    })
  }
  async function update(index: number, operation: 'edit' | 'rerun', prompt?: string) {
    const expectedRevision = prompt !== undefined ? editor.value?.revision : batch.value?.revision
    if (expectedRevision === undefined) return false
    return act(async signal => {
      const latest = await changeCompanionDrawingItem(batchId, index, { operation, expectedRevision, prompt }, signal)
      signal.throwIfAborted()
      batch.value = latest
      editor.value = null
    })
  }
  function onVisibility() {
    if (document.hidden) stopReading()
    else void reload()
  }
  watch([visible, runtimeResourceIdentity], ([isVisible, owner], [, previousOwner]) => {
    if (owner !== previousOwner) {
      action?.abort()
      action = undefined
      busyCard.value = false
      batch.value = null
      editor.value = null
      error.value = ''
      loading.value = true
    }
    if (isVisible) void reload()
    else stopReading()
  })
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibility)
    observer = new IntersectionObserver(entries => {
      visible.value = entries.some(entry => entry.isIntersecting)
    }, { rootMargin: '160px' })
    if (root.value) observer.observe(root.value)
  })
  onActivated(() => { active = true; void reload() })
  onDeactivated(() => { active = false; stopReading() })
  onBeforeUnmount(() => {
    active = false
    observer?.disconnect()
    stopReading()
    action?.abort()
    document.removeEventListener('visibilitychange', onVisibility)
  })
  return { root, batch, editor, error, busy: busyCard, loading, reload, control, edit, update }
}
