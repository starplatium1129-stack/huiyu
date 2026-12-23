import { nextTick, type Ref } from 'vue'
import { chatProfile } from '@/storage/chatProfile'
import { canRegenerateChatMessage } from '@/utils/chatStorageSchema'
import { notifyChatPlayback } from '@/storage/chatWindowState'
import type { useChatStorage } from '@/composables/chat/useChatStorage'
import type { ChatStoryAction } from '@/types/companion'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export interface StoryActionOptions {
  storage: ReturnType<typeof useChatStorage>
  activeChar: Ref<string>
  busy: Ref<boolean>
  chatReady: Readonly<Ref<boolean>>
  regenerateMessage: (mid: string) => Promise<void>
  continueMessage: (mid: string) => Promise<void>
  stopVoice: () => void
  notice: (message: string, kind?: string) => void
  scrollBottom: () => void
}

export async function editChatStory(options: StoryActionOptions, action: ChatStoryAction, context: {
  character: string
  branch: string
  current: () => boolean
  ownsOriginal: () => boolean
  acknowledge: (accepted: boolean) => boolean | void
}) {
  const { storage, activeChar, busy } = options
  const { character, branch, current, ownsOriginal, acknowledge } = context
  if (!current() || activeChar.value !== character || busy.value || !storage.refresh() || !ownsOriginal() || storage.branchId(character) !== branch) {
    acknowledge(false)
    if (current()) options.notice(tComposablesChatLazy('storyChangedReselectLatest'), 'info')
    return
  }
  const messages = storage.messages(character)
  if (action.kind === 'switch-branch' && action.branchId === branch) { acknowledge(true); return }
  const target = action.kind === 'switch-branch' ? undefined : messages.find(message => message.mid === action.messageId)
  if (action.kind !== 'switch-branch' && !target) { acknowledge(false); return }
  if (action.kind === 'regenerate' && (!options.chatReady.value || !canRegenerateChatMessage(messages, action.messageId))) { acknowledge(false); return }
  if (action.kind === 'continue' && (!options.chatReady.value || target !== messages.at(-1) || target!.role !== 'assistant' || !target!.content.trim())) { acknowledge(false); return }
  if (action.kind === 'edit' && !action.content.trim()) { acknowledge(false); return }
  if (action.kind === 'select-variant' && (target!.role !== 'assistant'
    || !target!.variants?.some(variant => variant.mid === action.variantId))) { acknowledge(false); return }
  if (action.kind === 'select-variant' && target!.mid === action.variantId) { acknowledge(true); return }
  if (acknowledge(true) === false) return
  options.stopVoice()
  notifyChatPlayback()
  let changed = true, forked = false
  if (action.kind === 'switch-branch') changed = storage.switchBranch(character, action.branchId)
  else if (action.kind === 'edit') changed = storage.editMessage(character, target!.mid, action.content)
  else if (action.kind === 'delete') changed = storage.deleteMessage(character, target!.mid)
  else if (action.kind === 'truncate') changed = storage.truncateFrom(character, target!.mid)
  else if (action.kind !== 'continue') {
    if (action.kind === 'fork' || target !== messages.at(-1)) {
      changed = Boolean(storage.forkBranch(character, target!.mid))
      forked = changed
    }
    if (changed && action.kind === 'select-variant') changed = storage.selectVariant(character, target!.mid, action.variantId)
  }
  if (!changed) { options.notice(tComposablesChatLazy('storyActionNotSaved'), 'warning'); return }
  await chatProfile.flush()
  if (!current() || activeChar.value !== character) return
  if (action.kind === 'regenerate') await options.regenerateMessage(target!.mid)
  else if (action.kind === 'continue') await options.continueMessage(target!.mid)
  else options.notice(
    forked ? tComposablesChatLazy('storyForked')
      : action.kind === 'switch-branch' ? tComposablesChatLazy('storySwitched')
        : action.kind === 'edit' ? tComposablesChatLazy('messageSaved')
          : action.kind === 'delete' ? tComposablesChatLazy('messageDeleted')
            : action.kind === 'truncate' ? tComposablesChatLazy('truncatedBeforeMessage')
              : tComposablesChatLazy('replyAlternativeSwitched'),
    'info',
  )
  if (action.kind === 'regenerate' || action.kind === 'continue' || forked) { await nextTick(); if (current()) options.scrollBottom() }
}
