import { computed, onScopeDispose, ref, shallowReactive, watch, type Ref } from 'vue'
import { chatProfile } from '@/storage/chatProfile'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { withChatTurn } from './chatWindowHelpers'
import { confirmAction } from '@/composables/useConfirm'
import { CHAT_RESET_KEY } from '@/utils/storageKeys'
import type { useChatStorage } from './useChatStorage'
import { tComposablesChat } from '@/i18n/composablesChat'

interface ClearIntent { reset: string; revision: number; runtime: boolean }

/** Retrying a clear confirms its original queued write, never deletes newer messages. */
export function useChatConversationClear(options: {
  storage: ReturnType<typeof useChatStorage>
  activeChar: Ref<string>
  isBusy: () => boolean
  clearDraftInput: () => void
  clearAudio: (mids: string[]) => void
  onBranchCleared?: (character: string, branch: string) => void
  notice: (message: string, kind?: string, timeout?: number) => void
}) {
  const { storage, activeChar } = options
  const clearBusy = ref(false)
  const pending = shallowReactive(new Map<string, ClearIntent>())
  const key = (character: string, branch: string) => JSON.stringify([character, branch])
  const clearLabel = computed(() => clearBusy.value ? tComposablesChat('confirmingClear')
    : pending.has(key(activeChar.value, storage.branchId(activeChar.value))) ? tComposablesChat('retryConfirmClear') : tComposablesChat('newConversation'))
  let alive = true, visit = 0
  watch(activeChar, () => { visit++ }, { flush: 'sync' })
  const historyRevision = (character: string) => storage.state.historiesRevisions[character] ?? storage.state.historiesRevision
  const confirmation = new AbortController()
  function forgetSuperseded() {
    const reset = chatResetRevision()
    for (const [id, intent] of pending) if (intent.reset !== reset) pending.delete(id)
  }
  function onStorage(event: StorageEvent) { if (event.key === CHAT_RESET_KEY || event.key === null) forgetSuperseded() }
  window.addEventListener('storage', onStorage)
  onScopeDispose(() => { alive = false; confirmation.abort(); pending.clear(); window.removeEventListener('storage', onStorage) })

  async function clearCharacterConversation() {
    if (!alive || clearBusy.value || options.isBusy()) return
    const character = activeChar.value, branch = storage.branchId(character), id = key(character, branch)
    let intent = pending.get(id)
    // An explicit whole-chat reset supersedes an old retry, not a new clear request.
    if (intent && (intent.reset !== chatResetRevision() || intent.runtime !== chatProfile.active())) { pending.delete(id); return }
    if (!storage.canWrite() || (!intent && !storage.messages(character).length)) return
    const reset = chatResetRevision(), runtime = chatProfile.active(), expectedVisit = visit
    const selection = storage.state.conversations[character]?.selectionRevision
    const viewingTarget = () => alive && visit === expectedVisit && activeChar.value === character
      && storage.branchId(character) === branch && storage.state.conversations[character]?.selectionRevision === selection
    clearBusy.value = true
    try {
      if (!intent) {
        const confirmed = await confirmAction({
          title: tComposablesChat('clearCurrentChatTitle'),
          message: tComposablesChat('clearCurrentChatMessage'),
          confirmLabel: tComposablesChat('clearCurrentChatConfirm'), danger: true, signal: confirmation.signal,
        })
        if (!confirmed || !viewingTarget() || reset !== chatResetRevision() || runtime !== chatProfile.active()) return
      }
      await withChatTurn(async () => {
        if (!alive || options.isBusy() || !storage.refresh() || reset !== chatResetRevision() || runtime !== chatProfile.active()) return
        if (!intent) {
          if (!viewingTarget()) return
          const mids = storage.messages(character).map(message => message.mid).filter(Boolean)
          if (!storage.clear(character)) {
            options.notice(tComposablesChat('clearNotFinishedCheckStorage'), 'warning', 0)
            return
          }
          intent = { reset, revision: historyRevision(character), runtime }
          pending.set(id, intent)
          // Only acceptance clears the old input. Neither settlement nor retry touches new typing.
          options.clearDraftInput()
          storage.setDraft(character, '')
          options.clearAudio(mids)
          try {
            const [{ clearStorySummary }, { clearStoredChatSceneState }] = await Promise.all([
              import('@/utils/chatStorySummary'),
              import('@/utils/chatSceneState'),
            ])
            clearStorySummary(character, branch)
            clearStoredChatSceneState(character, branch)
            options.onBranchCleared?.(character, branch)
          } catch { /* Secondary branch metadata cleanup cannot roll back a committed clear. */ }
        }
        await chatProfile.flush()
        if (pending.get(id) !== intent) return
        if (!storage.refresh()) { forgetSuperseded(); return }
        pending.delete(id)
        if (reset !== chatResetRevision() || runtime !== chatProfile.active() || historyRevision(character) !== intent.revision) { forgetSuperseded(); return }
        if (viewingTarget()) options.notice(tComposablesChat('priorClearConfirmed'), 'info', 3000)
      }, () => {
        if (viewingTarget()) options.notice(tComposablesChat('otherWindowReplyingClearLater'), 'info')
      })
    } catch {
      if (reset !== chatResetRevision()) forgetSuperseded()
      else if (viewingTarget()) options.notice(intent
        ? tComposablesChat('clearUnconfirmedClickRetry')
        : tComposablesChat('clearUnreceivedCheckStorage'), 'warning', 0)
    } finally { clearBusy.value = false }
  }

  return { clearBusy, clearLabel, clearCharacterConversation, forgetSuperseded }
}
