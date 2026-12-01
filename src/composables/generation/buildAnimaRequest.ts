import { kreaStylesFromState, kreaStyleFields } from '@/utils/kreaStyleSelection'
import type { AnimaGenerationState } from '@/types/anima'
import type { CharKey } from '@/types/promptHistory'
import type { DrawSubject } from '@/utils/popularContent'
import type { ModelProfile } from '@/utils/promptPolicy'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { ANIMA_LORA_BY_CHARACTER, ANIMA_CHARACTER_BY_CHARACTER, type AnimaRequest } from './animaSessionContract'

export interface BuildAnimaRequestInput {
  subject: DrawSubject; char: CharKey; state: AnimaGenerationState
  profile: ModelProfile | null; prompt: string; negative: string
  multiCast?: boolean
}

/** Workbench and companion share model/profile/character admission; chat never supplies these bindings. */
export function buildAnimaRequest(input: BuildAnimaRequestInput): AnimaRequest {
  const { subject, char, state, profile } = input
  if (!profile || profile.engine !== state.family || profile.model_id !== state.modelId) throw new Error('当前底模没有匹配的模型 profile，已拒绝生成')
  const selected = state.models.find(model => model.id === state.modelId)
  const capabilities = resolveDrawCapabilities(state.family, profile, selected?.capabilities ?? null)
  const popular = subject.kind === 'popular'
  if (!popular && char === 'triad' && !capabilities.dualCharacter) throw new Error('当前绘图路径暂不支持旧双角色配置，请重新选择单个角色')
  const settings = {
    prompt: input.prompt, negative: input.negative, profileId: profile.id || '', modelId: state.modelId,
    width: state.width, height: state.height, steps: state.steps, cfg: state.cfg,
    ...(state.family === 'anima' ? { sampler: state.sampler, scheduler: state.scheduler } : {}),
    ...(state.seed == null ? {} : { seed: state.seed }),
    ...(state.family === 'krea2' ? kreaStyleFields(kreaStylesFromState(state)) : {}),
    hiresFix: Boolean(state.hiresFix), hiresScale: state.hiresScale, hiresDenoise: state.hiresDenoise, hiresUpscaler: state.hiresUpscaler,
    hiresSteps: state.hiresSteps, hiresCfg: state.hiresCfg,
    ...(capabilities.teaCache ? {
      teaCache: state.provider === 'native' ? state.teaCache : state.teaCache !== false, teaCacheThresh: state.teaCacheThresh,
    } : {}),
  }
  if (input.multiCast && state.family === 'anima') {
    if (!capabilities.noLora) throw new Error('同框创作需要支持无角色 LoRA 的 Anima 底模')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  if (!popular && char === 'none') {
    if (!capabilities.noLora) throw new Error('当前底模不支持无角色创作，请选择支持无 LoRA 的底模')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const nativeNoLora = isNoLoraNativeAnimaModel(selected ?? { id: state.modelId, capabilities })
  if (popular) {
    if (!capabilities.noLora) throw new Error('当前底模不支持无 LoRA 热门角色创作')
    const binding = nativeNoLora ? null : endfieldAnimaBinding(subject.characterId, state.family, state.modelId)
    if (!binding && !nativeNoLora && endfieldAnimaBinding(subject.characterId, state.family)) throw new Error('当前底模不兼容终末地角色 LoRA，请选择标准 Anima 底模或 Anima 2.9B')
    if (binding && !state.loras.some(lora => lora.id === binding.loraId && lora.available !== false)) throw new Error('终末地角色 LoRA 尚未安装，请先准备模型文件')
    return { ...settings, loraId: binding?.loraId ?? null, loraStrength: binding ? state.loraStrength : null, character: binding?.character ?? null }
  }
  const charKey = char === 'nene' || char === 'natsume' ? char : null
  if (charKey && (state.characterLoraEnabled === false || nativeNoLora)) {
    if (!capabilities.noLora) throw new Error('当前底模不支持无角色 LoRA，请更换底模或启用角色 LoRA')
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const expected = charKey ? ANIMA_LORA_BY_CHARACTER[charKey] : ''
  if (capabilities.lora && capabilities.characterIdentity && charKey
    && (state.loraId !== expected || !state.loras.some(lora => lora.id === expected && lora.available !== false))) throw new Error('角色 LoRA 尚未从服务端白名单发现，请先准备模型文件')
  return { ...settings, loraId: capabilities.lora ? state.loraId : null, loraStrength: capabilities.lora ? state.loraStrength : null,
    character: capabilities.characterIdentity && charKey ? ANIMA_CHARACTER_BY_CHARACTER[charKey] : null }
}
