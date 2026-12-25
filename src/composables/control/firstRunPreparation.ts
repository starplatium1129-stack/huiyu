import { inferenceSetupApi, voiceSetupApi } from '@/api/inferenceSetupApi'
import { localSetupApi } from '@/api/localSetupApi'
import type { FirstRunPlan } from '@/api/firstRunApi'
import { tComposablesControl } from '@/i18n/composablesControl'

export async function prepareRequired(plan: FirstRunPlan, kind: 'image' | 'voice') {
  const before = await localSetupApi.getOperation()
  if (before.operation?.status === 'running') throw new Error(tComposablesControl('frControlBusy'))
  if (kind === 'image') {
    await inferenceSetupApi.prepareEngine({
      workspacePath: plan.workspace,
      modelId: plan.image.id,
      reviewed: true,
      planId: plan.image.planId,
    })
  } else {
    if (plan.voice.id !== 'gpt-sovits-native') throw new Error(tComposablesControl('frVoiceManifestChanged'))
    await voiceSetupApi.prepare({
      workspacePath: plan.workspace,
      engine: plan.voice.id,
      reviewed: true,
      planId: plan.voice.planId,
    })
  }
}
