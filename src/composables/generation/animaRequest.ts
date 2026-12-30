import { kreaStylesFromState, kreaStyleFields } from '@/utils/kreaStyleSelection'
import type { CharKey } from '@/types/prompt'
import type { DrawSubject } from '@/utils/popularContent'
import type { ModelProfile } from '@/utils/promptPolicy'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import type { AnimaGenerationState, AnimaOption, ComfyNodeReadiness } from '@/types/anima'
import {
  type AnimaStatusResponse, type AnimaRequest, ANIMA_LORA_BY_CHARACTER,
  ANIMA_CHARACTER_BY_CHARACTER,
} from './animaSessionContract'
import { tComposablesGeneration } from '@/i18n/composablesGeneration'

interface BuildAnimaRequestInput {
  subject: DrawSubject; char: CharKey; state: AnimaGenerationState
  profile: ModelProfile | null; prompt: string; negative: string
  multiCast?: boolean
}

/** Same reason in the action bar and at request admission; never swap the selected base model. */
export function popularAnimaIssue(characterId: string, state: Pick<AnimaGenerationState, 'family' | 'modelId' | 'loras'> & { models?: AnimaOption[] },
  noLora: boolean, nativeNoLora: boolean): string {
  if (!noLora) return tComposablesGeneration('arPopularNoLora')
  const selected = state.models?.find(model => model.id === state.modelId)
  const binding = nativeNoLora ? null : endfieldAnimaBinding(characterId, state.family, selected ?? state.modelId)
  if (!binding && !nativeNoLora && endfieldAnimaBinding(characterId, state.family)) {
    return tComposablesGeneration('arPopularLoraIncompatible')
  }
  return binding && !state.loras.some(lora => lora.id === binding.loraId && lora.available !== false)
    ? tComposablesGeneration('arMissingCharLora') : ''
}

/** Workbench and companion share model/profile/character admission; chat never supplies these bindings. */
export function buildAnimaRequest(input: BuildAnimaRequestInput): AnimaRequest {
  const { subject, char, state, profile } = input
  if (!profile || profile.engine !== state.family || profile.model_id !== state.modelId) throw new Error(tComposablesGeneration('arMissingModelProfile'))
  const selected = state.models.find(model => model.id === state.modelId)
  const capabilities = resolveDrawCapabilities(state.family, profile, selected?.capabilities ?? null)
  const popular = subject.kind === 'popular'
  if (!popular && char === 'triad' && !capabilities.dualCharacter) throw new Error(tComposablesGeneration('arDualUnsupported'))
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
    if (!capabilities.noLora) throw new Error(tComposablesGeneration('arMultiCastNoLora'))
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  if (!popular && char === 'none') {
    if (!capabilities.noLora) throw new Error(tComposablesGeneration('arNoCharUnsupported'))
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const nativeNoLora = isNoLoraNativeAnimaModel(selected ?? { id: state.modelId, capabilities })
  if (popular) {
    const issue = popularAnimaIssue(subject.characterId, state, capabilities.noLora, nativeNoLora)
    if (issue) throw new Error(issue)
    const binding = nativeNoLora ? null : endfieldAnimaBinding(subject.characterId, state.family, selected ?? state.modelId)
    return { ...settings, loraId: binding?.loraId ?? null, loraStrength: binding ? state.loraStrength : null, character: binding?.character ?? null }
  }
  const charKey = char === 'nene' || char === 'natsume' ? char : null
  if (charKey && (state.characterLoraEnabled === false || nativeNoLora)) {
    if (!capabilities.noLora) throw new Error(tComposablesGeneration('arNoLoraUnsupported'))
    return { ...settings, loraId: null, loraStrength: null, character: null }
  }
  const expected = charKey ? ANIMA_LORA_BY_CHARACTER[charKey] : ''
  if (capabilities.lora && capabilities.characterIdentity && charKey
    && (state.loraId !== expected || !state.loras.some(lora => lora.id === expected && lora.available !== false))) throw new Error(tComposablesGeneration('arLoraNotDiscovered'))
  return { ...settings, loraId: capabilities.lora ? state.loraId : null, loraStrength: capabilities.lora ? state.loraStrength : null,
    character: capabilities.characterIdentity && charKey ? ANIMA_CHARACTER_BY_CHARACTER[charKey] : null }
}

/** Built-in strategy ships with the worker; no per-recipe files to prepare. */
function nativeTeaCacheReady(model: AnimaOption | null | undefined): boolean {
  return model?.capabilities?.teaCache === true && model.teaCacheProfile?.readiness === 'builtin'
}

export function nativeAnimaRequestBlocker(models: AnimaOption[], request: Partial<AnimaRequest>): string | null {
  const model = models.find(model => model.id === request.modelId)
  const composition = request.sketchControl || request.regions?.length
  if (request.sketchControl && model?.capabilities?.sketchControl !== true) return model?.capabilities?.sketchControlStatus?.reason || tComposablesGeneration('arSketchNotReady')
  if (request.regions?.length && model?.capabilities?.regionalPrompting !== true) return tComposablesGeneration('arRegionsUnsupported')
  if (composition && request.hiresFix) return tComposablesGeneration('arCompositionNoHires')
  if (composition && request.teaCache !== false) return tComposablesGeneration('arCompositionNoTeaCache')
  if (request.hiresFix && model?.capabilities?.hires !== true) return tComposablesGeneration('arNativeNoHires')
  if (request.hiresOnly && model?.zeroPython && model.capabilities?.hiresOnly !== true) {
    return tComposablesGeneration('arNativeNoHiresOnly')
  }
  if (request.hiresFix && request.hiresUpscaler === '2x-AnimeSharpV2_MoSR_Sharp' && !model?.capabilities?.hiresUpscalers?.includes('2x-AnimeSharpV2_MoSR_Sharp')) {
    return tComposablesGeneration('arAnimeSharpMissing')
  }
  if (request.hiresFix && request.hiresUpscaler === '4xNomos2_hq_mosr' && !model?.capabilities?.hiresUpscalers?.includes('4xNomos2_hq_mosr')) {
    return tComposablesGeneration('arMosrMissing')
  }
  if (request.hiresFix && request.hiresUpscaler === 'seedvr2-7b-int8' && !model?.capabilities?.hiresUpscalers?.includes('seedvr2-7b-int8')) {
    return tComposablesGeneration('arSeedVr2Missing')
  }
  if (request.hiresFix && request.hiresUpscaler === 'Remacri' && !model?.capabilities?.hiresUpscalers?.includes('Remacri')) {
    return tComposablesGeneration('arRemacriMissing')
  }
  if (request.hiresFix && request.hiresUpscaler === '4x-UltraSharp' && !model?.capabilities?.hiresUpscalers?.includes('4x-UltraSharp')) {
    return tComposablesGeneration('arUltraSharpMissing')
  }
  if (request.teaCache && !nativeTeaCacheReady(model)) {
    return tComposablesGeneration('arTeaCacheMissing')
  }
  return null
}

const optionalSetupNote = () => tComposablesGeneration('arOptionalSetupNote')
export function automaticMaskBlocker(state: Pick<AnimaGenerationState, 'provider' | 'automaticMaskAvailable' | 'automaticMaskStatus' | 'managedStartAvailable'>): string | null {
  if (state.automaticMaskAvailable === true) return null
  if (state.provider === 'native') return tComposablesGeneration('arNativeAutoMaskMissing')
  const nodes = state.automaticMaskStatus
  if (state.provider === 'comfy' && state.managedStartAvailable === true && nodes?.state === 'unknown') return null
  return nodes?.state === 'missing'
    ? tComposablesGeneration('arMaskNodesMissing', { nodes: nodes.missing.join('、'), note: optionalSetupNote() })
    : tComposablesGeneration('arMaskNodesUnknown')
}

function kreaNodeMessage(nodes: ComfyNodeReadiness | undefined, managed: boolean): string | null {
  if (!nodes || nodes.state === 'ready') return null
  return nodes.state === 'missing'
    ? tComposablesGeneration('arKreaNodesMissing', { nodes: nodes.missing.join('、'), note: optionalSetupNote() })
    : tComposablesGeneration('arKreaNodesUnknown', { hint: managed ? tComposablesGeneration('arKreaManagedHint') : tComposablesGeneration('arKreaManualHint') })
}

/** File presence, a running server and optional-node registration are distinct evidence. */
export function backendReadiness(data: AnimaStatusResponse, model: AnimaOption | undefined, family: 'anima' | 'krea2', modelCount: number, loraCount: number): Partial<AnimaGenerationState> {
  const provider = data.provider === 'native' ? 'native' : 'comfy'
  const nodes: ComfyNodeReadiness | undefined = provider === 'comfy' && family === 'krea2'
    ? model?.nodeReadiness ?? { state: 'unknown', required: ['ConditioningKrea2Rebalance', 'ComfyUI-Krea2T-Enhancer'], missing: [] } : undefined
  const online = data.online === true && model?.available === true && (!nodes || nodes.state === 'ready')
  const managedStartAvailable = provider === 'comfy' && data.managedStartAvailable === true && model?.available === true && nodes?.state !== 'missing' && (data.online !== true || !nodes || nodes.state === 'ready')
  const familyLabel = family === 'krea2' ? 'Krea 2' : 'Anima'
  const automaticMaskStatus = provider === 'comfy' ? data.capabilities?.automaticMaskStatus : undefined
  const automaticMaskAvailable = family === 'anima' && (model?.capabilities?.automaticMask ?? data.capabilities?.automaticMask) === true
  const superRes = data.hires?.superResModel
  const autoHiresModel = superRes === null ? null : typeof superRes === 'string' && superRes.trim() ? superRes : undefined
  const nativeDetails = provider !== 'native' ? '' : family === 'anima'
    ? tComposablesGeneration('arNativeAnimaDetails', {
        mask: automaticMaskAvailable ? tComposablesGeneration('arNativeMaskReady') : tComposablesGeneration('arNativeMaskMissing'),
        teaCache: nativeTeaCacheReady(model) ? tComposablesGeneration('arTeaCacheReady') : tComposablesGeneration('arTeaCacheMissingShort'),
        hires: model?.capabilities?.hires ? tComposablesGeneration('arHiresSupported') : tComposablesGeneration('arHiresUnsupported'),
      })
    : tComposablesGeneration('arNativeKreaDetails')
  const checkMsg = kreaNodeMessage(nodes, managedStartAvailable) ?? (online
    ? tComposablesGeneration('arStatusOnline', { family: familyLabel, state: provider === 'native' ? tComposablesGeneration('arStateFilesReady') : tComposablesGeneration('arStateOnline'), models: modelCount, loras: loraCount, details: nativeDetails })
    : managedStartAvailable ? tComposablesGeneration('arStatusManaged', { family: familyLabel }) : model?.unavailableReason || tComposablesGeneration('arStatusUnavailable', { family: familyLabel, backend: provider === 'native' ? tComposablesGeneration('arBackendNative') : 'ComfyUI' }))
  return { online, managedStartAvailable, provider, automaticMaskAvailable, automaticMaskStatus, autoHiresModel: family === 'anima' ? autoHiresModel : null, checkMsg }
}
