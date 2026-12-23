import type { VoiceSetupEngineId } from '@/api/inferenceSetupApi'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { settingsRepository, type SettingDefinition } from './settingsRepository'
import { LOCAL_SETUP_DRAFT_KEY } from '../utils/storageKeys'
import { flushProfileWrites, profileLocalStorage, writeProfileLocal } from '@/platform/web/profileStorage'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'

import type { SetupDraft, SetupOperationKind } from '../types/setupDraft'
export type { SetupDraft } from '../types/setupDraft'

export const setupOperationKind = (kind: unknown): kind is SetupOperationKind =>
  kind === 'prepare-environment' || kind === 'comfy-start' || kind === 'llama-start'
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
    const operation = draft.operation as Record<string, unknown> | undefined
    if (operation !== undefined && (!operation || typeof operation.id !== 'string' || !operation.id || !setupOperationKind(operation.kind))) return null
    return draft as unknown as SetupDraft
  },
  serialize: value => JSON.stringify(value),
}
export function readSetupDraft(workspace: string): SetupDraft | null {
  const draft = settingsRepository.get(LOCAL_SETUP_DRAFT_SETTING)
  return draft?.workspace === workspace ? draft : null
}
export function clearSetupOperation(workspace: string, id: string) {
  const draft = readSetupDraft(workspace)
  if (draft?.operation?.id === id) {
    delete draft.operation
    settingsRepository.set(LOCAL_SETUP_DRAFT_SETTING, draft)
  }
}

const key = (workspace: string) => 'aics-model-draft-inference-setup-' + encodeURIComponent(workspace)
const modelKey = (workspace: string) => 'aics-model-draft-inference-model-' + encodeURIComponent(workspace)
export interface SetupRecovery { id: string; workspace: string; runtimeId: string }
function readRecovery(storageKey: string) {
  const raw = profileLocalStorage.getItem(storageKey)
  if (!raw) return null
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || !('id' in value) || !('workspace' in value) || !('runtimeId' in value)
    || typeof value.id !== 'string' || !value.id || typeof value.workspace !== 'string'
    || !value.workspace || typeof value.runtimeId !== 'string' || !value.runtimeId) {
    throw new Error(tStorageRuntime('nativeRecoveryUnreadable'))
  }
  return { id: value.id, workspace: value.workspace, runtimeId: value.runtimeId, raw: value }
}
export function readSetupRecovery(workspace: string): SetupRecovery | null {
  const value = readRecovery(key(workspace))
  return value && { id: value.id, workspace: value.workspace, runtimeId: value.runtimeId }
}
export function saveSetupRecovery(workspace: string, value: SetupRecovery | null) {
  return storeRecovery(key(workspace), value)
}
/** Store only identity and workspace; never store request payloads or credentials. */
async function storeRecovery(storageKey: string, value: SetupRecovery | null) {
  const owner = tempResultOwner()
  await writeProfileLocal(storageKey, value ? JSON.stringify(value) : null).confirm()
  if (!sameTempResultOwner(owner)) throw new Error(tStorageRuntime('recoverySourceChanged'))
}

// A one-click voice preparation also selects an engine. A separate runner
// repair must never consume its receipt, even in the same workspace.
const voiceKey = (workspace: string) => 'aics-model-draft-voice-setup-' + encodeURIComponent(workspace)
export interface VoiceSetupRecovery extends SetupRecovery {
  engine: VoiceSetupEngineId
  planId: string
  startedAt?: number
}

export function readVoiceSetupRecovery(workspace: string): VoiceSetupRecovery | null {
  const record = readRecovery(voiceKey(workspace))
  if (!record) return null
  const { id, runtimeId, raw } = record
  if (record.workspace !== workspace || !('engine' in raw) || (raw.engine !== 'voxcpm2' && raw.engine !== 'gpt-sovits-native')
    || !('planId' in raw) || typeof raw.planId !== 'string' || !raw.planId
    || ('startedAt' in raw && (!Number.isSafeInteger(raw.startedAt) || Number(raw.startedAt) < 0))) {
    throw new Error(tStorageRuntime('voiceRecoveryUnreadable'))
  }
  return { id, workspace, runtimeId, engine: raw.engine, planId: raw.planId,
    startedAt: 'startedAt' in raw ? Number(raw.startedAt) : undefined }
}

export async function saveVoiceSetupRecovery(workspace: string, value: VoiceSetupRecovery | null, previousId?: string) {
  const current = readVoiceSetupRecovery(workspace)
  if (current?.id !== previousId || (value && value.workspace !== workspace)) {
    throw new Error(tStorageRuntime('voiceRecoveryChanged'))
  }
  await storeRecovery(voiceKey(workspace), value)
}

// The separately installed Irodori assets never select an engine. Keep its
// operation identity out of the old Vox/GPT preparation journal.
const irodoriKey = (workspace: string) => 'aics-model-draft-irodori-setup-' + encodeURIComponent(workspace)
export interface IrodoriSetupRecovery extends SetupRecovery { planId: string; startedAt?: number }

export function readIrodoriSetupRecovery(workspace: string): IrodoriSetupRecovery | null {
  const record = readRecovery(irodoriKey(workspace))
  if (!record) return null
  const { id, runtimeId, raw } = record
  if (record.workspace !== workspace || !('planId' in raw) || typeof raw.planId !== 'string' || !raw.planId
    || ('startedAt' in raw && (!Number.isSafeInteger(raw.startedAt) || Number(raw.startedAt) < 0))) {
    throw new Error(tStorageRuntime('irodoriRecoveryUnreadable'))
  }
  return { id, workspace, runtimeId, planId: raw.planId, startedAt: 'startedAt' in raw ? Number(raw.startedAt) : undefined }
}

export async function saveIrodoriSetupRecovery(workspace: string, value: IrodoriSetupRecovery | null, previousId?: string) {
  if (readIrodoriSetupRecovery(workspace)?.id !== previousId || (value && value.workspace !== workspace)) {
    throw new Error(tStorageRuntime('irodoriRecoveryChanged'))
  }
  await storeRecovery(irodoriKey(workspace), value)
}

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
