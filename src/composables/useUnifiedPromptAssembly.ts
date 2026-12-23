import { studioPromptProfile } from '@/utils/studioPromptBuilder'
import { compositionTokens } from '@/utils/blueprintComposition'
import { sanitizeOutfitOverride, wardrobeTokens } from '@/utils/wardrobeContent'
import { computed, type Ref } from 'vue'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { STUDIO_PROMPT_SUBJECTS, SHOT, LIGHTING, COMPOSITION, COLOR_MOODS } from '@/config/promptConstants'
import {
  atmosphereBoostTokens, drawingAtmosphereBoosts, drawingStyleEra,
  stripEraConflictingNegative, stripPromptConflictingNegative, styleEraTokens,
} from '@/storage/styleEra'
import { artistStyleProse, artistTagsForEngine } from '@/config/artistStyles'
import {
  checkArtDirection, analyzeParts, mergeTokenText, resolveModelProfile, type PromptEngine,
  type PromptPart, applyFraming, assembleNegative, characterControlTokens, dedupeParts,
  enrichDualPrompt, formatPromptForProfile, isManualR18Tags, loraSpecText, normalizeKey,
  qualityPrefix, resolveLoraSpecs, sanitizePrompt, sceneSupportsCharacter, sceneTemplateText,
  splitBreaks, tokenize,
} from '@/utils/promptPolicy'
import { resolveDrawCapabilities } from '@/utils/drawCapabilities'
import { compilePromptRecipe, type PromptRecipe } from '@/utils/promptRecipe'
import { defaultOutfit, findBlueprint, findCharacter, findOutfit } from '@/utils/popularContent'
import { activeRandomVariation, variedPopularScene, variedStudioScene } from '@/utils/randomVariationContext'
import { supplementalReferenceCaption } from '@/utils/promptBuilderPersistence'
import { buildCastPlan, resolveBoundReference, studioCastOutfit } from '@/utils/promptCastPlan'
import { cleanCastNegative, cleanCastProse, isCustomCastOutfit } from '@/utils/promptCast'
import { withoutSuppressedOutfitTags, studioSceneWithOutfit } from '@/utils/outfitReplacement'
import { mossArtistTags } from '@/utils/mossPrompt'
import { referenceCharacterCount } from '@/application/artwork/interrogateLayout'
import { plainEnglish, renderCorePromptPlan as renderPromptPlan } from '@/utils/promptCompiler'
import type { PromptPreviewContext } from '@/utils/animaPromptOrder'
import type { PromptPlan } from '@/types/prompt'
import { tComposablesRoot } from '@/i18n/composablesRoot'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type StudioPromptState = Pick<PromptBuilderStore, 'activeScene' | 'artistStyleIds' | 'char' | 'characters' | 'charPrompt'
  | 'colorMood' | 'concise' | 'directorMode' | 'emotionPrompt' | 'loraMeta' | 'manualTags' | 'modelProfiles' | 'randomVariation'
  | 'sdModelName' | 'sdParams' | 'directorSources' | 'selections' | 'tags' | 'visualDescription' | 'sceneId' | 'subject' | 'referenceInput' | 'outfitOverride' | 'cast' | 'castLead' | 'popularCharacters'>

/** Studio identity and scene controls, including the tag parts used by saved SD recipes. */
function useStudioPromptInputs(
  pb: StudioPromptState,
  checkpoint: Readonly<Ref<string>>,
  engine: Readonly<Ref<PromptEngine>>,
  modelName: Readonly<Ref<string>>,
  selectedLoraId: Readonly<Ref<string>>,
  matureTokenSet: Readonly<Ref<Set<string>>>,
  colorMoodTokens: Readonly<Ref<string[]>>,
  artistTags: Readonly<Ref<string[]>>,
) {
  /** 当前引擎 + 模型对应的 profile，禁止跨引擎回退规则。 */
  const modelProfile = computed(() => {
    const base = resolveModelProfile(
      pb.modelProfiles,
      engine.value !== 'sd' ? modelName.value : (pb.sdModelName || checkpoint.value),
      engine.value,
    )
    if (!base || engine.value !== 'anima') return base
    const selected = pb.char === 'triad' || pb.char === 'none' ? '' : String(selectedLoraId.value || '')
    return studioPromptProfile(base, engine.value, selected ? { [pb.char]: selected } : {}, pb.loraMeta)
  })

  /** 当前引擎 + profile 的能力表（驱动 LoRA/negative/promptFormat 等判断）。 */
  const capabilities = computed(() => resolveDrawCapabilities(engine.value, modelProfile.value))

  /** 场景必须支持当前角色，否则不套用场景模板；若手动勾选了 R18 词条或触发词，自动提升为 R18 评级以解除负面拦截。 */
  const effectiveScene = computed(() => {
    const override = sanitizeOutfitOverride(pb.outfitOverride)
    const isManualR18 = isManualR18Tags([...withoutSuppressedOutfitTags(pb.manualTags, override), ...(override?.tokens || [])], matureTokenSet.value)
    const original = pb.activeScene
    const variation = activeRandomVariation(pb.randomVariation, pb, original)
    const scene = original && variation ? variedStudioScene(original, variation, pb) : original
    const supported = scene && sceneSupportsCharacter(scene, pb.char) ? scene : null
    if (!supported) {
      return isManualR18
        ? { id: 'custom_r18', title: tComposablesRoot('upaCustomR18'), rating: 'R18', mature: true, prompt: '', tags: [], negative: '' }
        : null
    }
    if (isManualR18 && supported.rating !== 'R18') {
      return { ...supported, rating: 'R18', mature: true }
    }
    return supported
  })

  const currentTraits = computed(() => {
    if (pb.char === 'none') return []
    const charDef = pb.characters.find(character =>
      character.id.includes(pb.char) || (character.lora?.name ?? '').toLowerCase().includes(pb.char),
    )
    // The catalog also carries popular-character string tags; this panel consumes structured studio traits.
    return charDef?.traits?.filter(trait => typeof trait !== 'string') ?? []
  })

  const loraIdByChar = computed<Record<string, string>>(() => {
    const result: Record<string, string> = {}
    const find = (key: string) =>
      pb.characters.find(character =>
        character.id.includes(key) || (character.lora?.name ?? '').toLowerCase().includes(key),
      )
    const nene = find('nene')
    const natsume = find('natsume')
    if (nene?.lora?.name) result.nene = nene.lora.name
    if (natsume?.lora?.name) result.natsume = natsume.lora.name
    if (nene?.lora?.name && natsume?.lora?.name) {
      result.triad = `${nene.lora.name}, ${natsume.lora.name}`
    }
    return result
  })

  /** Anima 只认视图传入的服务端 LoRA id；SD 用 characters.json 的正式模型名；无 LoRA 能力引擎为空。 */
  const controlLoraIds = computed<Record<string, string>>(() => {
    if (pb.char === 'none' || !capabilities.value.lora || !capabilities.value.characterIdentity) return {}
    if (engine.value !== 'anima') return loraIdByChar.value
    const selected = String(selectedLoraId.value || '')
    if (pb.char === 'triad' || !selected) return {}
    return { [pb.char]: selected }
  })

  /** SD LoRA 按场景显式 <lora:name:weight> 解析；Anima 的 LoRA 由固定工作流加载，不进 Prompt；无 LoRA 能力引擎为空。 */
  const loraSpecs = computed(() => {
    if (pb.char === 'none' || !capabilities.value.lora) return []
    if (engine.value === 'anima') {
      return pb.char !== 'triad' && controlLoraIds.value[pb.char]
        ? [{ name: controlLoraIds.value[pb.char], weight: Number(pb.loraMeta.find(meta => meta.id === controlLoraIds.value[pb.char] || meta.name === controlLoraIds.value[pb.char])?.strength?.default) || 0.85 }]
        : []
    }
    return resolveLoraSpecs(
      pb.char,
      effectiveScene.value,
      pb.loraMeta,
      loraIdByChar.value,
      { shot: pb.selections.shot, manualTags: pb.manualTags },
    )
  })

  const format = (text: string) => formatPromptForProfile(text, modelProfile.value, engine.value)
  /** 分块 parts：同序同类输出，供预览、健康检查与 SD 请求共用。 */
  const promptParts = computed<PromptPart[]>(() => {
    const parts: PromptPart[] = []
    const selections = pb.selections
    const originalScene = effectiveScene.value
    const originalControls = wardrobeTokens(characterControlTokens(originalScene, pb.char, controlLoraIds.value))
    const override = sanitizeOutfitOverride(pb.outfitOverride)
    const scene = override ? studioSceneWithOutfit(originalScene, originalControls, override.tokens) : originalScene
    const manualTags = new Set(withoutSuppressedOutfitTags(pb.manualTags, override))
    const profile = modelProfile.value
    const sceneTemplate = sceneTemplateText(scene, {
      char: pb.char,
      manualTags,
      shot: selections.shot,
      engine: engine.value,
      profile,
    })

    // 1) 质量前缀（模型 profile + rating 标签）
    if (pb.sdParams.quality) parts.push({ cls: 'q', text: qualityPrefix(profile, scene, engine.value) })

    // 2) 角色行 + 已勾选特征
    const traitTags = currentTraits.value
      .filter(trait => manualTags.has(trait.tag))
      .map(trait => trait.tag)
    const controlTags = override
      ? [...originalControls.filter(tag => /^(?:nene|natsume)_r18$/i.test(tag)), ...override.tokens] : originalControls
    const charLine = compositionTokens(tokenize(pb.charPrompt), { ...scene, promptTokens: tokenize(sceneTemplate) }).join(', ')
    if (charLine) {
      const identityTags = [...controlTags, ...traitTags]
      parts.push({ cls: 'c', text: format(identityTags.length ? `${charLine}, ${identityTags.join(', ')}` : charLine) })
    }
    if (artistTags.value.length) parts.push({ cls: 't', text: artistTags.value.join(', ') })

    // 3) 双人：无场景模板时补构图增强
    if (pb.char === 'triad' && !sceneTemplate) {
      parts.push({
        cls: 't',
        text: enrichDualPrompt(
          '',
          ['ayachi_nene', 'white_hair', 'very_long_hair', 'low_twintails', 'purple_eyes', 'ahoge', 'hair_ribbon'],
          ['shiki_natsume', 'black_hair', 'long_hair', 'yellow_eyes', 'mole_under_eye', 'hairclip'],
        ),
      })
    }

    // 4) 场景模板
    if (sceneTemplate && !pb.concise) parts.push({ cls: 't', text: sceneTemplate })

    // 精简模式：quality + character + top5 tags + shot + LoRA
    if (pb.concise) {
      if (manualTags.size) {
        parts.push({ cls: 't', text: format([...manualTags].slice(0, 5).join(', ')) })
      }
      if (selections.shot) {
        const shot = SHOT.find(option => option.id === selections.shot)
        if (shot?.prompt) parts.push({ cls: 't', text: format(shot.prompt) })
      }
      if (capabilities.value.lora && capabilities.value.promptFormat === 'danbooru') loraSpecs.value.forEach(spec => parts.push({ cls: 'l', text: `<lora:${loraSpecText(spec)}>` }))
      return dedupeParts(applyFraming(parts, selections.shot))
    }

    // 5) 色彩情调
    if (colorMoodTokens.value.length) parts.push({ cls: 't', text: format(colorMoodTokens.value.join(', ')) })
    // 6) 情绪
    if (pb.emotionPrompt) parts.push({ cls: 't', text: format(pb.emotionPrompt) })
    // 7) 镜头
    if (selections.shot) {
      const shot = SHOT.find(option => option.id === selections.shot)
      if (shot?.prompt) parts.push({ cls: 't', text: format(shot.prompt) })
    }
    // 8) 光照
    if (selections.lighting) {
      const lighting = LIGHTING.find(option => option.id === selections.lighting)
      if (lighting?.prompt) parts.push({ cls: 't', text: format(lighting.prompt) })
    }
    // 9) 构图
    if (selections.composition) {
      const composition = COMPOSITION.find(option => option.id === selections.composition)
      if (composition?.prompt) parts.push({ cls: 't', text: format(composition.prompt) })
    }

    // 10) 手动标签（剔除与场景模板重复的）
    if (manualTags.size) {
      const templateKeys = new Set(
        splitBreaks(sceneTemplate).flatMap(segment => tokenize(segment)).map(normalizeKey),
      )
      const manual = [...manualTags].filter(tag => !templateKeys.has(normalizeKey(tag)))
      if (manual.length) parts.push({ cls: 't', text: format(manual.join(', ')) })
    }

    // 11) 智能 tail：全身走 deep_focus，其余 depth_of_field
    if (pb.sdParams.tail) {
      const isWide = selections.shot
        ? selections.shot === 'wide'
        : (pb.manualTags.has('wide_shot') || pb.manualTags.has('full_body'))
      parts.push({ cls: 'c', text: format(isWide ? 'deep_focus' : 'depth_of_field') })
    }

    // 12) LoRA
    if (capabilities.value.lora && capabilities.value.promptFormat === 'danbooru') loraSpecs.value.forEach(spec => parts.push({ cls: 'l', text: `<lora:${loraSpecText(spec)}>` }))

    return dedupeParts(applyFraming(parts, selections.shot))
  })

  const legacyPositive = computed(() => sanitizePrompt(
    promptParts.value.filter(part => part.cls !== 'n').map(part => part.text).join(', '),
  ))
  const legacyNegative = computed(() => assembleNegative(modelProfile.value, effectiveScene.value, 'sd', {
    shot: pb.selections.shot, character: pb.char,
    custom: pb.sdParams.negativeCustom, sdNegativeEnabled: pb.sdParams.negative,
  }))

  return { modelProfile, capabilities, currentTraits, effectiveScene, controlLoraIds, loraSpecs, promptParts, legacyPositive, legacyNegative }
}

export type UnifiedPromptAssemblyState = StudioPromptState & Pick<ReturnType<typeof usePromptBuilderStore>,
  'sceneBlueprints' | 'isPopular' | 'effectiveCastFormation' | 'castInteraction' | 'leadPosition'>

/** Preview, generation and companion drawing all render the current subject synchronously. */
export function useUnifiedPromptAssembly(
  pb: UnifiedPromptAssemblyState,
  checkpoint: Readonly<Ref<string>>,
  engine: Readonly<Ref<PromptEngine>>,
  modelName: Readonly<Ref<string>>,
  selectedLoraId: Readonly<Ref<string>>,
  kreaStyleRecipeId: Readonly<Ref<string>>,
) {
  const kind = computed(() => pb.isPopular ? 'popular' : pb.char === 'none' ? 'free' : 'studio')
  const artistIds = computed(() => pb.directorMode === 'pro' ? pb.artistStyleIds : [])
  const artistTags = computed(() => artistTagsForEngine(artistIds.value, engine.value))
  const mood = computed(() => COLOR_MOODS.find(option => option.id === pb.colorMood)?.prompt || '')
  const colorMoodTokens = computed(() => tokenize(mood.value))
  const matureTags = computed(() => pb.tags.filter(tag => tag.cat === 'Mature').map(tag => tag.en))
  const studioMatureTokens = computed(() => new Set(matureTags.value.map(normalizeKey)))
  const popularMatureTokens = computed(() => new Set(matureTags.value.map(tag => tag.trim().toLowerCase().replace(/\s+/g, '_'))))
  const studio = useStudioPromptInputs(pb, checkpoint, engine, modelName, selectedLoraId, studioMatureTokens, colorMoodTokens, artistTags)
  const popularProfile = computed(() => engine.value === 'sd' ? null : resolveModelProfile(pb.modelProfiles, modelName.value, engine.value))
  const modelProfile = computed(() => pb.isPopular ? popularProfile.value : studio.modelProfile.value)
  const character = computed(() => pb.subject.kind === 'popular' ? findCharacter(pb.popularCharacters, pb.subject.characterId) : null)
  const outfit = computed(() => character.value && pb.subject.kind === 'popular'
    ? findOutfit(character.value, pb.subject.outfitId) ?? defaultOutfit(character.value) : null)
  const originalBlueprint = computed(() => pb.subject.kind === 'popular' && pb.subject.blueprintId
    ? findBlueprint(pb.sceneBlueprints, pb.subject.blueprintId) : null)
  const variation = computed(() => activeRandomVariation(pb.randomVariation, pb, originalBlueprint.value))
  const blueprint = computed(() => originalBlueprint.value && variation.value
    ? variedPopularScene(originalBlueprint.value, variation.value, pb) : originalBlueprint.value)
  /**
   * An explicit choice includes the default outfit. Legacy drafts have no choice flag;
   * retain their nondefault selection without turning an automatic default into a choice.
   */
  const outfitExplicit = computed(() => {
    const subject = pb.subject
    if (subject.kind !== 'popular' || !subject.outfitId) return false
    if (subject.outfitExplicit !== undefined) return subject.outfitExplicit
    const current = character.value
    const fallbackId = current ? defaultOutfit(current)?.id : undefined
    return Boolean(fallbackId) && subject.outfitId !== fallbackId
  })

  const subjects = computed(() => [...Object.values(STUDIO_PROMPT_SUBJECTS), ...pb.popularCharacters])
  const bound = computed(() => resolveBoundReference(pb.referenceInput, pb.visualDescription, [...pb.manualTags], pb.popularCharacters, pb.tags))

  function buildResult(subject: PromptRecipe['kind'], target: PromptRecipe['engine']) {
    const free = subject === 'free'
    const sceneId = subject === 'studio' ? pb.sceneId : subject === 'popular' && pb.subject.kind === 'popular' ? pb.subject.blueprintId : null
    const { reference, description, manual: baseManual } = free
      ? { reference: pb.referenceInput, description: pb.visualDescription, manual: [...pb.manualTags] } : bound.value
    const extraTags = [...styleEraTokens(drawingStyleEra.value), ...atmosphereBoostTokens(drawingAtmosphereBoosts.value)]
    const manual = extraTags.length
      ? [...baseManual, ...extraTags.filter(tag => !baseManual.some(existing => normalizeKey(existing) === normalizeKey(tag)))]
      : baseManual
    const caption = !sceneId && target !== 'anima' ? supplementalReferenceCaption(reference, description) : ''
    const primary = pb.castLead
    const common = {
      engine: target, profile: target === 'moss' ? null : subject === 'popular' ? popularProfile.value : studio.modelProfile.value,
      kreaStyleRecipeId: kreaStyleRecipeId.value,
      randomSetting: !caption && !sceneId && (subject === 'popular' ? variation.value : pb.randomVariation)?.source === '',
      referenceLayout: !sceneId && target === 'moss' ? reference?.layout ?? null : null,
      backgroundProse: caption, manual, negativeCustom: pb.sdParams.negativeCustom,
      emotion: pb.emotionPrompt ? [pb.emotionPrompt] : [],
      shot: pb.selections.shot, lighting: pb.selections.lighting, composition: pb.selections.composition,
      palette: free ? [mood.value] : colorMoodTokens.value,
      artistTags: target === 'moss' ? mossArtistTags(artistIds.value) : artistTags.value,
      artistProse: target === 'moss' ? '' : artistStyleProse(artistIds.value, target),
    }
    if (subject === 'free') {
      const original = primary?.source === 'custom' && target === 'krea2' ? primary : null
      const visualDescription = original
        ? [description, original.name, original.appearance, original.outfitId === 'custom' ? original.outfitPrompt : '', original.action]
          .map(item => cleanCastProse(item ?? '')).filter(Boolean).join('. ')
        : description
      return compilePromptRecipe({ ...common, kind: subject, visualDescription,
        characterTokens: [...subjects.value.flatMap(actor => actor.characterTokens || []), ...(reference?.characterTokens || [])],
        copyrightTokens: [...subjects.value.flatMap(actor => actor.copyrightTokens || []), ...(reference?.copyrightTokens || [])],
      })
    }
    const action = pb.cast.length === 1 ? (subject === 'studio' ? primary : pb.cast[0])?.action?.trim() : ''
    const visualDescription = action ? [description, action].filter(Boolean).join('\n') : description
    if (subject === 'popular') {
      if (!character.value || !outfit.value) return null
      return compilePromptRecipe({ ...common, kind: subject, visualDescription, directorSources: pb.directorSources,
        character: character.value, outfit: outfit.value, blueprint: blueprint.value, matureTokens: popularMatureTokens.value,
        manual: withoutSuppressedOutfitTags(manual, pb.outfitOverride),
        outfitOverride: pb.outfitOverride?.tokens ?? (variation.value?.outfit.length ? variation.value.outfit : null),
        outfitOverrideProse: pb.outfitOverride?.prose, outfitExplicit: outfitExplicit.value,
      })
    }
    const selectedOutfit = primary?.outfitExplicit ? studioCastOutfit(primary) : null
    return compilePromptRecipe({ ...common, kind: subject, visualDescription, directorSources: pb.directorSources,
      character: pb.char, scene: studio.effectiveScene.value, identity: pb.charPrompt, matureTokens: studioMatureTokens.value,
      activeLoras: target === 'moss' ? {} : studio.controlLoraIds.value, loraMeta: pb.loraMeta,
      outfitOverride: selectedOutfit ? { tokens: selectedOutfit.tags.slice(1), prose: selectedOutfit.prose, replaced: null } : pb.outfitOverride,
    })
  }

  // Batch preparation can read the studio negative independently of the selected subject.
  const studioResult = computed(() => engine.value === 'sd' ? null : buildResult('studio', engine.value))
  const studioNegative = computed(() => {
    const raw = stripEraConflictingNegative(engine.value === 'sd' ? studio.legacyNegative.value : studioResult.value?.negative ?? '', drawingStyleEra.value)
    const positive = engine.value === 'sd' ? studio.legacyPositive.value : studioResult.value?.prompt ?? ''
    return stripPromptConflictingNegative(raw, positive)
  })
  const result = computed(() => engine.value === 'sd' ? null : kind.value === 'studio' ? studioResult.value : buildResult(kind.value, engine.value))
  function withCast(plan: PromptPlan | null, target: 'anima' | 'moss') {
    if (!plan || !pb.cast.length) return plan
    const onlyActor = pb.cast.length === 1 ? pb.cast[0] : null
    if (onlyActor && onlyActor.source !== 'custom' && !isCustomCastOutfit(onlyActor.outfitId)
      && (target !== 'moss' || referenceCharacterCount(pb.referenceInput?.layout) < 2)) return plan
    return buildCastPlan(plan, target, pb.cast, pb.leadPosition, pb.effectiveCastFormation, pb.popularCharacters, bound.value.reference, pb.outfitOverride, bound.value.description, pb.castInteraction)
  }

  const structuredPlan = computed(() => engine.value === 'anima' ? withCast(result.value?.plan ?? null, 'anima') : result.value?.plan ?? null)
  const mossPlan = computed(() => withCast(buildResult(kind.value, 'moss')?.plan ?? null, 'moss'))
  const animaCastPlan = computed(() => structuredPlan.value?.animaCast ? structuredPlan.value : null)
  const positivePrompt = computed(() => {
    if (animaCastPlan.value) return renderPromptPlan(animaCastPlan.value, 'anima', modelProfile.value).prompt
    if (kind.value === 'studio' && studio.capabilities.value.promptFormat === 'danbooru') return studio.legacyPositive.value
    if (engine.value !== 'sd' || kind.value === 'studio') return result.value?.prompt ?? ''
    if (kind.value === 'popular') return ''
    const description = pb.visualDescription.trim()
    const directions = [
      [SHOT, pb.selections.shot], [LIGHTING, pb.selections.lighting],
      [COMPOSITION, pb.selections.composition], [COLOR_MOODS, pb.colorMood],
    ] as const
    const tags = [...pb.manualTags, ...styleEraTokens(drawingStyleEra.value), ...atmosphereBoostTokens(drawingAtmosphereBoosts.value), pb.emotionPrompt, ...directions.map(([options, id]) => options.find(item => item.id === id)?.prompt)]
      .filter(Boolean).join(', ')
    const styles = artistTags.value
    if (!tags && !description && !styles.length) return ''
    return [mergeTokenText(tags, ...styles, modelProfile.value?.quality_prefix || ''), description].filter(Boolean).join('\n')
  })

  const negativePrompt = computed(() => {
    const eraId = drawingStyleEra.value
    const positive = positivePrompt.value
    if (engine.value === 'sd') {
      if (kind.value === 'studio') return stripPromptConflictingNegative(stripEraConflictingNegative(studio.legacyNegative.value, eraId), positive)
      return kind.value === 'free' && resolveDrawCapabilities('sd', modelProfile.value).negative
        ? stripPromptConflictingNegative(stripEraConflictingNegative(mergeTokenText(pb.sdParams.negativeCustom, modelProfile.value?.negative_prefix || ''), eraId), positive) : ''
    }
    const negative = stripPromptConflictingNegative(stripEraConflictingNegative(result.value?.negative ?? '', eraId), positive)
    if (!animaCastPlan.value) return negative
    const shared = cleanCastNegative(negative)
    const keys = new Set(tokenize(shared).map(normalizeKey))
    return stripPromptConflictingNegative(stripEraConflictingNegative([shared, ...animaCastPlan.value.negative.filter(token => !keys.has(normalizeKey(token)))].filter(Boolean).join(', '), eraId), positive)
  })
  const previewPrompt = computed(() => {
    const positive = positivePrompt.value
    if (!positive && !animaCastPlan.value && kind.value !== 'free') return ''
    if (!negativePrompt.value) return positive
    const negative = `[NEG]\n${negativePrompt.value}`
    return !positive && animaCastPlan.value ? negative : `${positive}\n${negative}`
  })
  const promptReport = computed(() => {
    const legacyStudio = kind.value === 'studio' && !animaCastPlan.value && studio.capabilities.value.promptFormat === 'danbooru'
    const boundReport = !animaCastPlan.value && kind.value !== 'free'
    const parts: PromptPart[] = legacyStudio ? [...studio.promptParts.value] : []
    if (!legacyStudio && (positivePrompt.value || !boundReport)) parts.push({ cls: 'q', text: positivePrompt.value })
    if (negativePrompt.value || !boundReport) parts.push({ cls: 'n', text: negativePrompt.value })
    const report = analyzeParts(parts, legacyStudio ? 'sd' : engine.value, modelProfile.value)
    if (boundReport && !legacyStudio && pb.visualDescription && !plainEnglish(pb.visualDescription)) {
      report.warnings.push(tComposablesRoot('upaNonAsciiDropped'))
    }
    return report
  })
  const artViolations = computed(() => checkArtDirection(positivePrompt.value, modelProfile.value))
  const previewContext = computed<PromptPreviewContext>(() => {
    const plan = structuredPlan.value
    const unbound = !pb.isPopular && pb.char === 'none' && pb.castLead?.source !== 'custom'
    const fallbackSubjects = unbound ? subjects.value : []
    return {
      format:resolveDrawCapabilities(engine.value, modelProfile.value).promptFormat,
      qualityTokens:tokenize(modelProfile.value?.quality_prefix || ''),
      characterTokens:[...(plan?.characterTokens ?? fallbackSubjects.flatMap(subject => subject.characterTokens || [])),
        ...(unbound ? pb.referenceInput?.characterTokens || [] : [])],
      copyrightTokens:[...(plan?.copyrightTokens ?? fallbackSubjects.flatMap(subject => subject.copyrightTokens || [])),
        ...(unbound ? pb.referenceInput?.copyrightTokens || [] : [])],
      artists:[...(plan?.artists || [])],
    }
  })

  return { positivePrompt, negativePrompt, previewPrompt, previewContext, promptReport, artViolations,
    modelProfile, structuredPlan, mossPlan, studio, studioNegative }
}
