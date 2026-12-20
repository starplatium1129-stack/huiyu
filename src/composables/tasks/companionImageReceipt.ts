import { taskReceiptText as t, sourceTaskReceiptText, type TaskReceiptMessageKey } from '@/i18n/taskReceipt'
import { computed, onScopeDispose, ref, toValue, watch } from 'vue'
import { cancelRuntimeTaskKey, getRuntimeTaskByKey, type TaskSummary } from '@/api/runtimeTasks'
import { assertRuntimeTaskSession, desktopRuntimeIdentity, hasRuntimeTaskSession, onDesktopRuntime, runtimeTaskDraftSlot } from '@/platform/desktop/runtime'
import { readImageRequestDraft, type ImageRequestDraft } from '@/storage/imageRequestDraft'
import { assertRequestOwner, clearRequestDraft } from '@/storage/requestDraft'
import { companionImageReceipt, runtimeTasks } from '@/stores/runtimeTaskState'
import { COMPANION_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'

class ReceiptError extends Error {
  readonly key: TaskReceiptMessageKey
  constructor(key: TaskReceiptMessageKey) { super(sourceTaskReceiptText(key)); this.key = key }
}
export const companionImageBusy = ref(false)
const kindFor = (draft: ImageRequestDraft): 'anima' | 'creative' => draft.submission.family === 'krea2' ? 'creative' : 'anima'

/** The owning window's frozen draft is authoritative, not the current character or a list page. */
function current() {
  if (!hasRuntimeTaskSession() || companionImageBusy.value) return null
  const slot = runtimeTaskDraftSlot(COMPANION_IMAGE_REQUEST_KEY)
  const draft = readImageRequestDraft(slot)
  if (!draft?.submitted || draft.resultId) return null
  assertRequestOwner(draft, true)
  return { slot, draft, kind: kindFor(draft), key: draft.key, identity: desktopRuntimeIdentity() }
}

export function syncCompanionImageReceipt() {
  try {
    const receipt = current()
    companionImageReceipt.value = receipt ? { key: receipt.key, kind: receipt.kind, identity: receipt.identity } : null
  } catch {
    // Unknown or foreign drafts stay untouched; never offer a command for them.
    companionImageReceipt.value = null
  }
}

export function checkCompanionImageTask(draft: ImageRequestDraft, task: TaskSummary) {
  assertRuntimeTaskSession(task)
  if (task.requestKey !== draft.key || task.kind !== kindFor(draft) || draft.resultId && draft.resultId !== task.taskId)
    throw new ReceiptError('mismatch')
}

export const companionImageStopped = (task: TaskSummary) => task.upstreamSettled && task.recoveryState === 'normal'
  && (task.status === 'cancelled' || task.status === 'failed') && !task.resultRefs.length
type Receipt = NonNullable<typeof companionImageReceipt.value>
function requireCurrent(receipt: Receipt) {
  const owned = current()
  if (!owned || owned.identity !== receipt.identity || owned.key !== receipt.key || owned.kind !== receipt.kind)
    throw new ReceiptError('changed')
  return owned
}

/** Only a durable cancellation fence or a confirmed terminal failure can release the draft.
 * A successful image still belongs to the chat writer until its own save is acknowledged. */
async function reconcileReceipt(receipt: Receipt, action: 'query' | 'cancel' | TaskSummary): Promise<TaskReceiptMessageKey> {
  requireCurrent(receipt)
  const task = action === 'cancel' ? await cancelRuntimeTaskKey(receipt.key)
    : action === 'query' ? await getRuntimeTaskByKey(receipt.key) : action
  const owned = requireCurrent(receipt)
  if (task) checkCompanionImageTask(owned.draft, task)
  if (task ? companionImageStopped(task) : action === 'cancel') {
    await clearRequestDraft(owned.slot, owned.draft)
    syncCompanionImageReceipt()
    return 'ended'
  }
  if (!task) return 'notFound'
  if (task.status === 'succeeded' && task.resultState === 'available') return 'originalImage'
  return task.cancelRequestedAt ? 'stopUnconfirmed' : 'originalTask'
}

// Keep the plain-text receipt used by existing callers in its original language.
export async function resolveCompanionImageReceipt(receipt: Receipt, action: 'query' | 'cancel' | TaskSummary) {
  return sourceTaskReceiptText(await reconcileReceipt(receipt, action))
}

export function useCompanionImageReceipt() {
  const info = ref<string | (() => string)>(''), feedback = computed(() => toValue(info.value)), action = ref<'query' | 'cancel' | ''>('')
  const known = computed(() => {
    const receipt = companionImageReceipt.value
    return receipt && runtimeTasks.value.find(task => task.requestKey === receipt.key && task.kind === receipt.kind)
  })
  const stop = onDesktopRuntime(syncCompanionImageReceipt)
  window.addEventListener('huiyu:profile-sync-complete', syncCompanionImageReceipt)
  onScopeDispose(() => { stop(); window.removeEventListener('huiyu:profile-sync-complete', syncCompanionImageReceipt) })
  async function run(command: 'query' | 'cancel' | TaskSummary) {
    const receipt = companionImageReceipt.value
    if (!receipt || action.value) return
    action.value = command === 'cancel' ? 'cancel' : 'query'
    info.value = ''
    try {
      const key = await reconcileReceipt(receipt, command)
      if (receipt.identity === desktopRuntimeIdentity()) info.value = () => t(key)
    } catch (error) {
      if (receipt.identity === desktopRuntimeIdentity()) info.value = error instanceof ReceiptError ? () => t(error.key) : error instanceof Error ? error.message : () => t('checkFailed')
    } finally { action.value = '' }
  }
  watch(() => companionImageReceipt.value?.identity, () => { info.value = '' })
  watch(known, task => { if (task && companionImageStopped(task)) void run(task) }, { immediate: true })
  return { receipt: companionImageReceipt, known, feedback, action, run }
}
