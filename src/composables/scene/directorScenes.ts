import { readKreaStyles, kreaStyleState } from '@/utils/kreaStyleSelection'
import type { UseDirectorPopularInput } from './useDirectorPopular'
import { parseGeneratedRecipe } from '@/utils/popularContent'
import type { AnimaGenerationState } from '@/types/anima'
import { endfieldAnimaBinding } from '@/utils/loraCatalog'
import { sceneDirectorSources } from '@/utils/promptPrimitives'
import { parseOutfitOverride } from '@/utils/wardrobeContent'
import { supportsDrawingSize } from '@/composables/generation/animaSessionContract'
import { computed, type Ref } from 'vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { Scene } from '@/types/scene'
import { tComposablesScene } from '@/i18n/composablesScene'

/** Apply the recorded engine before its settings; unsupported resources are reported explicitly. */
export function applyGeneratedSceneSettings(value: unknown, input: UseDirectorPopularInput): string[] {
  const recipe = parseGeneratedRecipe(value)
  input.pb.randomVariation = null
  const { pb, sd, animaState, patchAnimaState, setDrawEngine, applyModel } = input
  const parameters = recipe.parameters
  const notes: string[] = []
  const character = parameters.characterId || parameters.character
  if (!pb.isPopular && (character === 'nene' || character === 'natsume' || character === 'triad')) pb.setChar(character)
  setDrawEngine(recipe.engine, { silent: true })
  if (input.drawEngine.value !== recipe.engine) return [tComposablesScene('origEngineUnavailable')]
  // The saved prompt already contains the original manual input. Leaving a previous
  // scene's extra layers here would silently add different clothes/actions on reuse.
  pb.manualTags = new Set()
  pb.outfitOverride = parseOutfitOverride(parameters.outfitOverride)
  pb.visualDescription = ''
  pb.selections.emotion = [...(parameters.emotion || [])]
  // These recorded controls now belong to the selected generated scene.
  pb.restoreDirectorState(parameters, sceneDirectorSources())
  pb.sdParams.negativeCustom = ''
  pb.sdParams.negative = !!recipe.negative
  pb.markParamTouched('negative')
  const number = (value: unknown) => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined
  const modelId = parameters.model || parameters.checkpoint
  const savedSize = parameters.size?.replace('×', 'x')
  const size = savedSize && /^\d{3,4}x\d{3,4}$/.test(savedSize)
    && savedSize.split('x').every(part => Number(part) >= 512 && Number(part) <= 4096 && Number(part) % 8 === 0) ? savedSize : undefined
  if (savedSize && !size) notes.push(tComposablesScene('origSizeInvalid'))
  if (recipe.engine === 'sd') {
    if (modelId && (sd.models.value.includes(modelId) || sd.checkpoint.value === modelId)) {
      pb.sdModelName = modelId
      pb.applyModelProfile(modelId, { applySize: false })
    } else notes.push(modelId ? tComposablesScene('origCheckpointUnavailable', { modelId }) : tComposablesScene('noCheckpointRecorded'))
    if (size) { input.sdSize.value = size; pb.sdParams.size = size; pb.markParamTouched('size') }
    for (const key of ['cfg', 'steps', 'hiresScale', 'hiresSteps', 'hiresDenoise'] as const) {
      const value = number(parameters[key])
      if (value !== undefined) { pb.sdParams[key] = value; pb.markParamTouched(key) }
    }
    for (const key of ['sampler', 'scheduler', 'hiresUpscaler'] as const) {
      if (typeof parameters[key] === 'string') { pb.sdParams[key] = parameters[key]; pb.markParamTouched(key) }
    }
    for (const key of ['hiresFix', 'faceDetailer'] as const) {
      if (typeof parameters[key] === 'boolean') { pb.sdParams[key] = parameters[key]; pb.markParamTouched(key) }
    }
    const seed = number(parameters.seed)
    if (seed !== undefined) { pb.sdParams.seed = seed; pb.sdParams.seedLock = seed >= 0; pb.markParamTouched('seed'); pb.markParamTouched('seedLock') }
  } else {
    const model = animaState.value.models.find(item => item.id === modelId && item.family === recipe.engine && item.available !== false)
    if (modelId) {
      // applyModel records ownership of defaults, so the status refresh cannot reset a valid restored model's parameters.
      applyModel(modelId)
      if (!model) notes.push(tComposablesScene('origCheckpointUnconfirmed', { modelId }))
    } else notes.push(tComposablesScene('noCheckpointRecorded'))
    const patch: Partial<AnimaGenerationState> = { family: recipe.engine, styleLoraId: '' }
    if (size) {
      const [width, height] = size.split('x').map(Number)
      if (!supportsDrawingSize(model, size)) notes.push(tComposablesScene('origSizeUnsupported', { size }))
      patch.width = width; patch.height = height
    }
    for (const key of ['cfg', 'steps', 'hiresScale', 'hiresDenoise', 'loraStrength'] as const) {
      const value = number(parameters[key]); if (value !== undefined) patch[key] = value
    }
    for (const key of ['sampler', 'scheduler'] as const) if (typeof parameters[key] === 'string') patch[key] = parameters[key]
    if (typeof parameters.hiresFix === 'boolean') patch.hiresFix = parameters.hiresFix
    const seed = number(parameters.seed); if (seed !== undefined) patch.seed = seed >= 0 ? seed : null
    const binding = endfieldAnimaBinding(pb.isPopular && pb.subject.kind === 'popular' ? pb.subject.characterId : null, recipe.engine, patch.modelId ?? animaState.value.modelId)
    const loraId = pb.isPopular ? binding?.loraId : parameters.noLora === true ? undefined : parameters.loraId
    if (!pb.isPopular && (pb.char === 'nene' || pb.char === 'natsume') && recipe.engine === 'anima') {
      if (parameters.noLora === true) patch.characterLoraEnabled = false
      else if (loraId || parameters.noLora === false) patch.characterLoraEnabled = true
    }
    if (recipe.engine === 'anima' && loraId) {
      patch.loraId = loraId
      if (binding && parameters.loraStrength === undefined) patch.loraStrength = binding.loraStrength
      if (!animaState.value.loras.some(lora => lora.id === loraId && lora.available !== false)) notes.push(tComposablesScene('origCharLoraUnconfirmed'))
    } else patch.loraId = ''
    if (recipe.engine === 'krea2') {
      const styles = readKreaStyles(parameters)
      Object.assign(patch, kreaStyleState(styles), { kreaStyleRecipeId: parameters.kreaStyleRecipeId ?? '' })
      for (const row of styles) {
        if (!animaState.value.styleLoras.some(lora => lora.id === row.id && lora.available)) notes.push(tComposablesScene('origStyleLoraUnconfirmed', { id: row.id }))
      }
    }
    patchAnimaState(patch)
  }
  pb.setArtistStyleIds([...(parameters.artistStyleIds || [])])
  notes.push(tComposablesScene('promptRecompileNote'))
  return notes
}

interface DirectorDerivedInput {
  pb: ReturnType<typeof usePromptBuilderStore>
  hiddenSceneIds: Ref<Set<string>>
  sceneCollection: Ref<'core' | 'curated' | 'all'>
  sceneLimit: Ref<number>
  sdSize: Ref<string>
}

/**
 * 导演台派生状态：场景筛选、显存与分辨率风险提示。
 * 只做派生，不持有场景/UI/队列生命周期。
 */
export function useDirectorDerived(input: DirectorDerivedInput) {
  const { pb, hiddenSceneIds, sceneCollection, sceneLimit, sdSize } = input

  const personaCoreIds = computed(() => new Set(
    Array.isArray(pb.curation.personaCoreSceneIds)
      ? pb.curation.personaCoreSceneIds as string[]
      : Array.isArray(pb.curation.signatureSceneIds)
        ? pb.curation.signatureSceneIds as string[]
        : [],
  ))
  const curatedIds = computed(() => new Set(
    Array.isArray(pb.curation.curatedSceneIds) ? pb.curation.curatedSceneIds as string[] : [],
  ))
  const scenePools = computed(() => {
    const all: Scene[] = [], core: Scene[] = [], curated: Scene[] = []
    const hidden = hiddenSceneIds.value, coreIds = personaCoreIds.value, curatedSceneIds = curatedIds.value
    for (const scene of pb.filteredScenes) {
      if (hidden.has(scene.id)) continue
      all.push(scene)
      if (coreIds.has(scene.id)) core.push(scene)
      if (curatedSceneIds.has(scene.id)) curated.push(scene)
    }
    return { all, core, curated }
  })
  const availableScenes = computed(() => {
    // 搜索永远扫完整可用库，避免用户必须先猜场景属于哪一层。
    return scenePools.value[pb.sceneSearch.trim() ? 'all' : sceneCollection.value]
  })
  const visibleScenes = computed(() => availableScenes.value.slice(0, sceneLimit.value))
  const personaCoreCount = computed(() => scenePools.value.core.length)
  const curatedCount = computed(() => scenePools.value.curated.length)

  // ── 显存预算提示 ─────────────────────────────────────────────────────────
  const vramBudget = computed(() => {
    const [w, h] = sdSize.value.split('x').map(Number)
    const scale = pb.sdParams.hiresFix ? (pb.sdParams.hiresScale || 1.5) : 1
    const finalW = Math.round((w || 832) * scale)
    const finalH = Math.round((h || 1216) * scale)
    return { width: finalW, height: finalH, megapixels: (finalW * finalH) / 1_000_000 }
  })
  const vramLevel = computed(() => {
    const mp = vramBudget.value.megapixels
    // 16GB 显存下 SDXL：约 4MP 内稳，6MP 起偏紧
    if (mp > 6) return 'danger'
    if (mp > 4) return 'warn'
    return ''
  })
  const baseResolutionRisk = computed(() => {
    const [w, h] = sdSize.value.split('x').map(Number)
    const megapixels = ((w || 832) * (h || 1216)) / 1_000_000
    // SDXL is most coherent near its 1024^2 training buckets. This is unrelated to VRAM.
    if (megapixels > 1.8) return 'danger'
    if (megapixels > 1.5) return 'warn'
    return ''
  })
  const vramHint = computed(() => {
    const b = vramBudget.value
    const base = tComposablesScene('vramBase', { width: b.width, height: b.height, mp: b.megapixels.toFixed(1) })
    if (vramLevel.value === 'danger') return base + tComposablesScene('vramDanger')
    if (vramLevel.value === 'warn') return base + tComposablesScene('vramWarn')
    return base
  })
  const baseResolutionHint = computed(() => {
    const [w, h] = sdSize.value.split('x').map(Number)
    const megapixels = ((w || 832) * (h || 1216)) / 1_000_000
    const base = tComposablesScene('resBase', { width: w, height: h, mp: megapixels.toFixed(1) })
    if (baseResolutionRisk.value === 'danger') return base + tComposablesScene('resDanger')
    return base + tComposablesScene('resWarn')
  })
  const canUseFaceDetailer = computed(() => {
    const [w, h] = sdSize.value.split('x').map(Number)
    return pb.char !== 'triad' && !pb.sdParams.hiresFix && ((w || 832) * (h || 1216)) > 1_500_000
  })

  return {
    personaCoreIds,
    availableScenes,
    visibleScenes,
    personaCoreCount,
    curatedCount,
    vramLevel,
    baseResolutionRisk,
    vramHint,
    baseResolutionHint,
    canUseFaceDetailer,
  }
}
