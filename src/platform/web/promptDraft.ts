import { profileLocalStorage, writeProfileLocal } from './profileStorage.ts'
import type { PromptBuilderDraft } from '../../utils/promptBuilderPersistence'

const key = 'aics_pb_last_draft'

// Keep the raw snapshot as the compare token during asynchronous scene restoration.
export const readPromptDraft = () => profileLocalStorage.getItem(key)
export const writePromptDraft = (draft: PromptBuilderDraft) => writeProfileLocal(key, JSON.stringify(draft))
