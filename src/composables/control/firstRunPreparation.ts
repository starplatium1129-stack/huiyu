// Use the same journal IDs and recovery slots as the advanced setup panels.
// Disconnecting or closing the wizard never turns a lost receipt into a resubmission.
import { inferenceSetupApi, voiceSetupApi } from '@/api/inferenceSetupApi'
import { localSetupApi } from '@/api/localSetupApi'
import type { FirstRunPlan } from '@/api/firstRunApi'
import { readSetupRecovery, readVoiceSetupRecovery, saveSetupRecovery, saveVoiceSetupRecovery } from '@/storage/inferenceSetupRecovery'
import { tComposablesControl } from '@/i18n/composablesControl'

export async function prepareRequired(plan: FirstRunPlan, kind: 'image' | 'voice') {
  const ws = plan.workspace
  for (const type of ['image', 'voice'] as const) {
    const record = type === 'image' ? readSetupRecovery(ws) : readVoiceSetupRecovery(ws)
    if (!record) continue
    const old = await localSetupApi.getOperation(undefined, record.id)
    if (!old.operation || old.operation.id !== record.id || old.operation.status === 'running'
        || old.operation.workspacePath !== ws) throw new Error(tComposablesControl('frCheckPrevReceipt'))
    if (type === 'image' && readSetupRecovery(ws)?.id === record.id) await saveSetupRecovery(ws, null)
    if (type === 'voice') await saveVoiceSetupRecovery(ws, null, record.id)
  }
  const before = await localSetupApi.getOperation()
  if (before.operation?.status === 'running' || !before.runtimeId) throw new Error(tComposablesControl('frControlBusy'))
  const record = { workspace: ws, runtimeId: before.runtimeId, id: crypto.randomUUID() }
  if (kind === 'image') {
    await saveSetupRecovery(ws, record)
    const result = await inferenceSetupApi.prepareEngine({ operationId: record.id, workspacePath: ws, modelId: plan.image.id,
      reviewed: true, planId: plan.image.planId })
    if (result.operation.id !== record.id) throw new Error(tComposablesControl('frCheckOrigInstall'))
  } else {
    if (plan.voice.id !== 'gpt-sovits-native') throw new Error(tComposablesControl('frVoiceManifestChanged'))
    await saveVoiceSetupRecovery(ws, { ...record, engine: plan.voice.id, planId: plan.voice.planId, startedAt: Date.now() })
    const result = await voiceSetupApi.prepare({ operationId: record.id, workspacePath: ws, engine: plan.voice.id,
      reviewed: true, planId: plan.voice.planId })
    if (result.operation.id !== record.id) throw new Error(tComposablesControl('frCheckOrigInstall'))
  }
}
