import { settingsRepository, type SettingDefinition } from './settingsRepository'
import { LOCAL_SETUP_DRAFT_KEY } from '../utils/storageKeys'
import { flushProfileWrites, profileLocalStorage, writeProfileLocal } from '@/platform/web/profileStorage'

import type { SetupDraft } from '../types/setupDraft'
export type { SetupDraft } from '../types/setupDraft'

export const LOCAL_SETUP_DRAFT_SETTING: SettingDefinition<SetupDraft> = {
  key: LOCAL_SETUP_DRAFT_KEY,
  parse(raw) {
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const draft = value as Record<string, unknown>
    if (typeof draft.workspace !== 'string' || typeof draft.modelId !== 'string' || typeof draft.chatId !== 'string'
      || typeof draft.drawing !== 'boolean' || typeof draft.loras !== 'boolean'
      || !['', 'comfy-nvidia', 'comfy-cu126', 'comfy-amd'].includes(String(draft.environment))
      || !['llama-cuda', 'llama-vulkan'].includes(String(draft.llamaEnvironment))) return null
    return draft as unknown as SetupDraft
  },
  serialize: value => JSON.stringify(value),
}
export function readSetupDraft(workspace: string): SetupDraft | null {
  const draft = settingsRepository.get(LOCAL_SETUP_DRAFT_SETTING)
  return draft?.workspace === workspace ? draft : null
}

const modelKey = (workspace: string) => 'aics-model-draft-inference-model-' + encodeURIComponent(workspace)

export function savedSetupModel(workspace: string) {
  return profileLocalStorage.getItem(modelKey(workspace))
}

export async function saveSetupModel(workspace: string, modelId: string) {
  await writeProfileLocal(modelKey(workspace), modelId).confirm()
}

/** Finish the selected model and all already-admitted edits before a desktop restart. */
export async function flushSetupBeforeRestart(workspace: string, modelId: string) {
  if (workspace && modelId) await saveSetupModel(workspace, modelId)
  await flushProfileWrites()
}
