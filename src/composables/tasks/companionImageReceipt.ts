import { tComposablesMedia } from '@/i18n/composablesMedia'
import { ref } from 'vue'
import type { TaskSummary } from '@/api/runtimeTasks'
import { assertRuntimeTaskSession, desktopRuntimeIdentity, hasRuntimeTaskSession, runtimeTaskDraftSlot } from '@/platform/desktop/runtime'
import { readImageRequestDraft, type ImageRequestDraft } from '@/storage/imageRequestDraft'
import { assertRequestOwner } from '@/storage/requestDraft'
import { companionImageReceipt } from '@/stores/runtimeTaskState'
import { COMPANION_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'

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
    throw new Error(tComposablesMedia('taskReceiptMismatch'))
}

export const companionImageStopped = (task: TaskSummary) => task.upstreamSettled && task.recoveryState === 'normal'
  && (task.status === 'cancelled' || task.status === 'failed') && !task.resultRefs.length
