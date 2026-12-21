import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { imageTaskMessage, type ImageTask } from '@/api/runtimeTasks'
import { TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { useImageTaskSession } from '@/composables/tasks/useImageTaskSession'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { readTaskRequestDraft } from '@/storage/taskRequestDraft'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { artworkRepository } from '@/storage/artworkRepository'
import { clearRequestDraft } from '@/storage/requestDraft'
import { VIDEO_REFERENCE_IMAGE_REQUEST_KEY as slot } from '@/utils/storageKeys'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
import { REFERENCE_TAG, referenceIdentity, type ReferenceRecipe } from './videoReferenceRecipe'
import { checkReference, readReferences, referenceEntry, saveReference, type ReferenceEntry } from './referenceLibrary'

/** Old activation snapshots may contain a browser job. Only the verified
 * migration of this exact source can query it, and only by explicit action. */
function migratedReceipt(owner: ReturnType<typeof tempResultOwner>) {
  if (owner.kind !== 'workspace') return
  const bootstrap = getDesktopRuntime().bootstrap
  if (!bootstrap?.runtime?.workspace?.activeMigrationId) return
  try {
    const saved = readTaskRequestDraft(slot)
    if (saved?.transport === 'direct' && saved.kind === 'anima' && saved.owner.kind === 'web'
      && saved.owner.origin === bootstrap.sourceOrigin && saved.owner.sourceProfileId
      && saved.owner.sourceProfileId === bootstrap.sourceProfileId) return { ...saved, owner }
  } catch { /* Normal restore reports unreadable records without releasing them. */ }
}

/** One independent image receipt. Never use the drawing canvas or video submission slot. */
export function useVideoReferenceRequest(options: {
  revision(): number
  append(entry: ReferenceEntry, validated: Blob): Promise<void>
}) {
  const owner = tempResultOwner(), media = imageMediaSession(), repository = artworkRepository
  const lifetime = new AbortController(), signal = lifetime.signal
  const issue = ref(''), notice = ref(''), blocked = ref(false), busy = ref(false), cancelling = ref(false)
  const history = shallowRef<ReferenceEntry[]>([]), historyIssue = ref(''), loading = ref(false)
  let reading: AbortController | undefined, active: Promise<void> | undefined
  let serial = 0
  let autoFill: { key: string; revision: number } | undefined
  function check() {
    signal.throwIfAborted()
    if (sameTempResultOwner(owner) && media === imageMediaSession() && repository === artworkRepository) return
    issue.value = t('refReqWorkspaceChanged')
    blocked.value = true; history.value = []
    lifetime.abort()
    throw new Error(issue.value)
  }
  const stop = onRuntimeChange(() => { try { check() } catch { /* The old session is closed. */ } })
  onScopeDispose(() => { stop(); lifetime.abort() })

  const recoverDirect = migratedReceipt(owner)
  const session = useImageTaskSession({ slot, recoverDirect, kinds: ['anima'], family: 'anima', signal, check,
    readSignal: () => reading ? AbortSignal.any([signal, reading.signal]) : signal, onCancel: cancel,
    validate(task: ImageTask) {
      const request = session.request.value, mark = referenceIdentity(request?.context?.history)
      if (!request || !mark || task.kind !== 'anima' || task.requestKey !== request.key
        || task.metadata.id && task.metadata.id !== task.taskId && !task.runtimeTask
        || task.input.modelId && task.input.modelId !== request.input.modelId)
        throw new Error(t('refReqReceiptMismatch'))
    },
  })
  const pending = computed(() => !!session.request.value)
  const progress = computed(() => {
    const label = referenceIdentity(session.request.value?.context?.history)?.label
    const statusText = session.task.value ? imageTaskMessage(session.task.value) : t('refReqConfirming')
    if (label && statusText) return t('refReqProgressWithLabel', { label, message: statusText })
    return label || statusText
  })
  function restore() {
    try {
      const request = session.restore()
      if (request && (!request.submitted || !referenceIdentity(request.context?.history))) throw new Error(t('refReqIncomplete'))
      if (recoverDirect) {
        notice.value = t('refReqMigratedNotice')
        return false
      }
      return !!request
    } catch (error) {
      blocked.value = true; issue.value = message(error); return true
    }
  }
  function message(error: unknown) { return error instanceof Error ? error.message : t('refReqUnavailableFallback') }

  async function refresh() {
    const read = ++serial
    loading.value = true; historyIssue.value = ''
    try {
      check()
      const items = await readReferences(repository, signal)
      check()
      if (serial === read) history.value = items
    } catch (error) {
      if (!signal.aborted && serial === read) historyIssue.value = t('refReqHistoryReadFailed', { error: message(error) })
    } finally { if (serial === read) loading.value = false }
  }

  async function fill(entry: ReferenceEntry, revision: number, validated?: Blob) {
    check()
    const blob = await checkReference(entry, repository, signal, validated).catch(error => {
      if (!signal.aborted) history.value = history.value.filter(item => item.id !== entry.id)
      throw error
    })
    check()
    if (revision !== options.revision()) { notice.value = t('refReqSelectionChanged'); return }
    await options.append(entry, blob)
    check()
    notice.value = t('refReqAddedToEnd', { name: entry.name })
  }

  async function reuse(entry: ReferenceEntry) {
    if (busy.value || cancelling.value || blocked.value) return
    busy.value = true; issue.value = ''; notice.value = ''
    try { await fill(entry, options.revision()) }
    catch (error) { if (!signal.aborted) issue.value = message(error) }
    finally { busy.value = false }
  }

  async function finish() {
    check()
    const owned = session.request.value, task = session.task.value
    if (!owned) return
    if (!task || !session.settled.value) throw new Error(t('refReqStillPending'))
    if (task.status !== 'succeeded') {
      await session.release()
      if (task.status === 'cancelled') notice.value = t('refReqCancelled')
      else issue.value = imageTaskMessage(task)
      return
    }
    const marker = referenceIdentity(owned.context?.history)
    if (!owned.context || !marker || !task.resultAvailable) throw new Error(t('refReqResultNotReady'))
    const { record, validated } = await saveReference(task, owned.context, repository, signal, check)
    check()
    const entry = referenceEntry(record)
    if (!entry || entry.key !== marker.key) throw new Error(t('refReqArchiveMismatch'))
    await session.release()
    check()
    history.value = [entry, ...history.value.filter(item => item.id !== entry.id)]
    if (loading.value) void refresh()
    notice.value = t('refReqSavedToHistory')
    if (autoFill?.key === owned.key && autoFill.revision === options.revision() && !cancelling.value && entry.matchesProvider)
      await fill(entry, autoFill.revision, validated)
  }

  async function run(recipe?: ReferenceRecipe, key?: string) {
    if (blocked.value || busy.value || cancelling.value || (recipe ? pending.value : !pending.value)) return
    const reader = reading = new AbortController()
    busy.value = true; issue.value = ''; notice.value = ''
    active = (async () => {
      try {
        check()
        if (recipe) {
          if (!key || !recipe.provider || recipe.issue) throw new Error(t('refReqConfirmInputs'))
          const { characterId, outfitId, viewId, provider, label } = recipe
          const context = { ...(recipe.studio ? { char: characterId } : { characterId }), outfitId,
            history: { sceneTitle: label, tags: [REFERENCE_TAG], manual_tags: recipe.accepted, outfitExplicit: true,
              videoReference: { version: 1, key, label, characterId, outfitId, viewId, provider } } }
          const revision = options.revision()
          try { await session.submit('anima', recipe.input, context, undefined, () => reader.signal.aborted) }
          finally {
            if (!reader.signal.aborted && session.request.value) autoFill = { key: session.request.value.key, revision }
          }
        }
        reader.signal.throwIfAborted()
        const task = session.task.value
        if (!session.settled.value || task?.status === 'succeeded' && !task.resultAvailable) {
          try { await session.observe() }
          catch (error) { if (!session.settled.value) throw error }
        }
        reader.signal.throwIfAborted()
        await finish()
      } catch (error) {
        const request = session.request.value
        if (error instanceof TaskSubmissionRejected && error.requestKey === request?.key) {
          await clearRequestDraft(slot, request)
          session.request.value = null
        }
        if (!signal.aborted && !reader.signal.aborted) issue.value = message(error)
      }
    })().catch(error => { if (!signal.aborted) issue.value = message(error) })
    try { await active } finally { busy.value = false; reading = undefined; active = undefined }
  }

  async function cancel() {
    if (!pending.value || cancelling.value || session.settled.value || blocked.value) return
    cancelling.value = true; issue.value = ''; notice.value = ''
    try {
      autoFill = undefined
      reading?.abort()
      await active
      check()
      if (!session.request.value || !await session.cancel()) notice.value = t('refReqCancelled')
      else if (session.settled.value) await finish()
      else notice.value = t('refReqCancelRequested')
    } catch (error) { if (!signal.aborted) issue.value = message(error) }
    finally { cancelling.value = false }
  }

  // Failure to read or archive a confirmed result is not an unresolved submission.
  // Let the user stop retrying archival without deleting the original output.
  async function stopArchiving() {
    if (blocked.value || busy.value || cancelling.value || !pending.value || !session.settled.value) return
    busy.value = true
    try {
      check()
      await session.release()
      issue.value = ''; notice.value = t('refReqStoppedArchiving')
    } catch (error) { if (!signal.aborted) issue.value = message(error) }
    finally { busy.value = false }
  }

  return { signal, check, busy, stopArchiving, recoveringDirect: !!recoverDirect, blocked, cancelling, pending, settled: session.settled, progress, issue, notice,
    history, historyIssue, loading, refresh, reuse, run, cancel, restore }
}
