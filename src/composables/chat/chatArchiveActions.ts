import { chatProfile } from '@/storage/chatProfile'
import { chatResetRevision } from '@/storage/chatMaintenance'
import {
  archiveCounts, mergeArchiveIntoHistory, normalizeChatArchive, registerArchivedChatBranches,
} from '@/utils/chatArchive'
import { withChatTurn } from './chatWindowHelpers'
import type { ChatMessage, ChatState } from './chatStorageState'
import type { useChatArchiveStorage } from './chatArchiveStorage'
import { tComposablesChat } from '@/i18n/composablesChat'
import { tComposablesChatLazy } from '@/i18n/composablesChatLazy'

export async function importChatArchive(text: string, characters: string[], state: ChatState, access: {
  current: () => boolean
  canWrite: () => boolean
  archiveStorage: ReturnType<typeof useChatArchiveStorage>
  saveArchive: () => Promise<boolean>
  save: () => boolean
}): Promise<number> {
  if (!access.current() || !access.canWrite()) throw new Error(tComposablesChatLazy('chatStateChangedReselectArchive'))
  const incoming = normalizeChatArchive(JSON.parse(text), characters)
  await access.archiveStorage.refresh()
  if (!access.current() || !access.canWrite()) throw new Error(tComposablesChatLazy('chatStateChangedReselectArchive'))
  const before = archiveCounts(access.archiveStorage.archive.value, characters)
  for (const [char, messages] of Object.entries(incoming.archived)) access.archiveStorage.add(char, messages, true)
  if (!await access.saveArchive() || !access.current()) throw new Error(tComposablesChatLazy('archiveNotSavedRetry'))
  if (registerArchivedChatBranches(state, Object.keys(incoming.archived)) && !access.save()) throw new Error(tComposablesChatLazy('archiveSavedBranchesPending'))
  await chatProfile.flush()
  const after = archiveCounts(access.archiveStorage.archive.value, characters)
  return Object.keys(after).reduce((sum, id) => sum + Math.max(0, after[id] - (before[id] || 0)), 0)
}

/** Restoring live history shares the writer with replies and story edits. */
export async function restoreChatArchive(access: {
  current: () => boolean
  refresh: () => boolean
  readArchive: () => Promise<ChatMessage[]>
  history: () => ChatMessage[]
  replaceHistory: (history: ChatMessage[]) => void
  save: () => boolean
}): Promise<number> {
  const reset = chatResetRevision(), runtime = chatProfile.active()
  const current = () => access.current() && reset === chatResetRevision() && runtime === chatProfile.active()
  const refresh = () => {
    if (!current() || !access.refresh() || !current()) throw new Error(tComposablesChat('storyChangedReimportArchive'))
  }
  let added = 0
  await withChatTurn(async () => {
    refresh()
    const archived = await access.readArchive()
    refresh()
    if (!archived.length) return
    const history = access.history()
    const merged = mergeArchiveIntoHistory(history, archived)
    added = merged.length - history.length
    if (JSON.stringify(merged) !== JSON.stringify(history)) {
      // Keep the complete history and the source archive; a later trim deduplicates it.
      access.replaceHistory(merged)
      const restoring = access.history()
      if (!access.save()) {
        if (access.history() === restoring) access.replaceHistory(history)
        throw new Error(tComposablesChatLazy('mergedChatNotSaved'))
      }
    }
    // save() publishes synchronously before this await. The existing profile
    // outbox owns confirmation and retry; a failed flush retains retryable state.
    await chatProfile.flush()
    if (!current()) throw new Error(tComposablesChat('storyChangedReimportArchive'))
  }, () => { throw new Error(tComposablesChatLazy('chatBusyWaitBeforeMerge')) })
  return added
}
