import { flushProfileWrites, profileLocalStorage, writeProfileLocal } from '@/platform/web/profileStorage'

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
