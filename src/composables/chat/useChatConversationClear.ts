import { computed, onScopeDispose, ref, type Ref } from 'vue'
import { chatProfile } from '@/storage/chatProfile'
import { withChatTurn } from './chatWindowHelpers'
import { confirmAction } from '@/composables/useConfirm'
import type { useChatStorage } from './useChatStorage'
import { tComposablesChat } from '@/i18n/composablesChat'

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
  const clearLabel = computed(() => clearBusy.value ? tComposablesChat('confirmingClear') : tComposablesChat('newConversation'))
  let alive = true
  const confirmation = new AbortController()
  onScopeDispose(() => { alive = false; confirmation.abort() })

  async function clearCharacterConversation() {
    if (!alive || clearBusy.value || options.isBusy()) return
    const character = activeChar.value, branch = storage.branchId(character)
    if (!storage.canWrite() || !storage.messages(character).length) return
    const viewingTarget = () => alive && activeChar.value === character && storage.branchId(character) === branch
    clearBusy.value = true
    try {
      const confirmed = await confirmAction({
        title: tComposablesChat('clearCurrentChatTitle'),
        message: tComposablesChat('clearCurrentChatMessage'),
        confirmLabel: tComposablesChat('clearCurrentChatConfirm'), danger: true, signal: confirmation.signal,
      })
      if (!confirmed || !viewingTarget()) return
      await withChatTurn(async () => {
        if (!viewingTarget() || options.isBusy()) return
        const mids = storage.messages(character).map(message => message.mid).filter(Boolean)
        if (!storage.clear(character)) {
          options.notice(tComposablesChat('clearNotFinishedCheckStorage'), 'warning', 0)
          return
        }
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
        await chatProfile.flush()
      }, () => {
        if (viewingTarget()) options.notice(tComposablesChat('otherWindowReplyingClearLater'), 'info')
      })
    } catch {
      if (viewingTarget()) options.notice(tComposablesChat('clearUnreceivedCheckStorage'), 'warning', 0)
    } finally { clearBusy.value = false }
  }

  return { clearBusy, clearLabel, clearCharacterConversation }
}
