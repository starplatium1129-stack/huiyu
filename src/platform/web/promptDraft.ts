import { profileLocalStorage, profileRuntimeActive, subscribeProfileKey, writeProfileLocal } from './profileStorage.ts'
import type { PromptBuilderDraft } from '../../utils/promptBuilderPersistence'

const key = 'aics_pb_last_draft'

// Keep the raw snapshot as the compare token during asynchronous scene restoration.
export const readPromptDraft = () => profileLocalStorage.getItem(key)

// The native storage event skips the writing tab. A debounced edit can finish
// after leaving the workbench, while the home page is already back on screen.
const localWrites = new Set<() => void>()
export function subscribePromptDraft(changed: () => void) {
  const stop = subscribeProfileKey(key, changed)
  localWrites.add(changed)
  return () => { localWrites.delete(changed); stop() }
}

export function writePromptDraft(draft: PromptBuilderDraft) {
  const receipt = writeProfileLocal(key, JSON.stringify(draft))
  if (!profileRuntimeActive()) for (const changed of localWrites) queueMicrotask(changed)
  return receipt
}
