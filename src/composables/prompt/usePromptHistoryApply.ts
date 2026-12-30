import { readKreaStyles, kreaStyleState } from '@/utils/kreaStyleSelection'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import { parseHistoryRecipe } from '@/utils/historyRecipe'
import { endfieldAnimaBinding } from '@/utils/loraCatalog'
import type { AnimaGenerationState } from '@/types/anima'
import type { ArtworkRecord } from '@/types/artwork'
import { getCurrentInstance, onActivated, onDeactivated, onScopeDispose, ref, shallowRef, toRaw, type Ref } from 'vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { DrawEngine } from '@/storage/settingsRepository'
import { parseOutfitOverride } from '@/utils/wardrobeContent'
import { restoreHistorySceneStory } from '@/utils/promptBuilderPersistence'
import { everyNonEmpty } from '@/utils/concurrencyContract'
import {
  findBlueprint as findPopularBlueprint,
  findCharacter as findPopularCharacter,
  findOutfit as findPopularOutfit,
} from '@/utils/popularContent'
import { ANIMA_LORA_BY_CHARACTER, type useAnimaSession } from '@/composables/generation/useAnimaSession'
import { confirmAction } from '@/composables/useConfirm'
import { useToast } from '@/composables/useToast'
import { snapshotHistoricalRecipe } from '@/utils/recipeComparison'
import type { HistoryRecipeParts, HistoryReuseSelection } from '@/types/prompt'
import { ArtworkTrashConflictError } from '@/application/artwork/artworkMutationOutcome'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type AnimaSession = ReturnType<typeof useAnimaSession>

const NATIVE_MAX_SEED = 2_147_483_647

function normalizeRestoredAnimaSeed(seed: number | undefined, nativeModel: boolean): number | null {
  if (seed === undefined || !Number.isFinite(seed) || seed < 0) return null
  const integer = Math.floor(seed)
  if (nativeModel && integer > NATIVE_MAX_SEED) return integer % (NATIVE_MAX_SEED + 1)
  return integer
}

interface PromptHistoryApplyDeps {
  pb: PromptBuilderStore
  animaState: AnimaSession['state']
  patchAnimaState: AnimaSession['patchState']
  clearAnimaResult: AnimaSession['clearResult']
  refreshAnimaBackend: AnimaSession['refreshBackend']
  /** 视图持有的引擎切换动作（含 settingsRepository 持久化与角色互斥校验）。 */
  setDrawEngine: (engine: DrawEngine) => void
  /** 热门蓝图推荐游标重置（视图持有轮换状态）。 */
  resetBlueprintRotation: () => void
  sdSize: Ref<string>
  drawEngine: Ref<DrawEngine>
}

interface HistoryReuseDeps extends PromptHistoryApplyDeps {
  generationBusy: Ref<boolean>
  onApplied(record: ArtworkRecord, selection: HistoryReuseSelection): void
}

/** Selective reuse keeps the current subject, engine and album. Never injects the compiled historical prompt. */
async function applyHistoryParts(deps: PromptHistoryApplyDeps, record: ArtworkRecord, parts: HistoryRecipeParts, isCurrent = () => true) {
  const { pb, animaState, patchAnimaState, refreshAnimaBackend, sdSize } = deps
  const parsed = parseHistoryRecipe(record)
  if (!parsed.ok) return false
  const { recipe: entry, notes } = parsed
  const engine = deps.drawEngine.value
  const sameEngine = entry.engine === engine
  const popular = entry.subject === 'popular' || Boolean(entry.subject !== 'studio' && entry.noLora && entry.characterId)
  const sameSubject = popular
    ? pb.subject.kind === 'popular' && pb.subject.characterId === entry.characterId && pb.subject.outfitId === entry.outfitId
    : pb.subject.kind === 'studio' && Boolean(entry.character) && pb.char === entry.character
  let applied = false
  const apply = <T>(value: T | undefined, action: (value: T) => void) => {
    if (value !== undefined) { action(value); applied = true }
  }
  if (parts.style) {
    apply(entry.artistStyleIds, ids => pb.setArtistStyleIds(ids))
    apply(entry.lighting, value => pb.setLighting(value))
    apply(entry.colorMood, value => pb.setColorMood(value))
    if (engine === 'krea2' && sameEngine) {
      apply(entry.kreaStyleRecipeId, value => patchAnimaState({ kreaStyleRecipeId: value }))
      if (entry.styleLoraId !== undefined || entry.styleLoras !== undefined) {
        const styles = readKreaStyles(entry)
        const missing = styles.find(row => !animaState.value.styleLoras.some(item => item.id === row.id && item.available))
        if (missing) notes.push(tComposablesPrompt('phaStyleLoraKeepCurrent', { id: missing.id }))
        else apply(styles, rows => patchAnimaState(kreaStyleState(rows)))
      }
    } else if (entry.styleLoraId) notes.push(tComposablesPrompt('phaStyleLoraWrongEngine'))
  }
  if (parts.camera) {
    apply(entry.shot, value => pb.setShot(value))
    apply(entry.composition, value => pb.setComposition(value))
  }
  if (parts.prompts) {
    if (!sameSubject || pb.outfitOverride) {
      notes.push(tComposablesPrompt('phaCharOutfitMismatch'))
    } else if ([entry.story, entry.visualDescription, entry.emotion, entry.manual_tags, entry.scene, entry.blueprintId].some(value => value !== undefined)) {
      const previousScene = pb.subject.kind === 'popular' ? pb.subject.blueprintId : pb.sceneId
      // Retire the old scene overlay even when the saved scene ID is unchanged.
      // Do this before adopting historical tags so their clothing is not removed.
      if (popular ? entry.blueprintId !== undefined : entry.scene !== undefined) pb.clearRandomVariation()
      if (popular && entry.blueprintId !== undefined) {
        applied = true
        const blueprint = entry.blueprintId ? findPopularBlueprint(pb.sceneBlueprints, entry.blueprintId) : null
        if (!entry.blueprintId || blueprint && blueprint.characterId === entry.characterId) pb.setPopularBlueprint(entry.blueprintId ?? null)
        else { pb.setPopularBlueprint(null); notes.push(tComposablesPrompt('phaBlueprintCleared')) }
      } else if (!popular && entry.scene !== undefined) {
        applied = true
        const scene = pb.scenes.find(item => item.id === entry.scene)
        if (!entry.scene || scene && (!scene.char || scene.char === 'both' || scene.char === pb.char)) {
          pb.sceneId = scene?.id ?? null
          pb.sceneBaseStory = scene?.story ?? ''
        } else { pb.sceneId = null; pb.sceneBaseStory = ''; notes.push(tComposablesPrompt('phaSceneCleared')) }
      }
      const nextScene = pb.subject.kind === 'popular' ? pb.subject.blueprintId : pb.sceneId
      if (nextScene !== previousScene) {
        // Selective prompt reuse deliberately keeps unselected director values,
        // rather than letting a different scene take ownership of them.
        if (!parts.camera) { pb.setShot(pb.selections.shot); pb.setComposition(pb.selections.composition) }
        if (!parts.style) { pb.setLighting(pb.selections.lighting); pb.setColorMood(pb.colorMood) }
      }
      if (pb.subject.kind === 'popular') {
        const current = pb.subject
        apply(entry.outfitExplicit, value => { pb.subject = { ...current, outfitExplicit: value } })
      }
      apply(entry.outfitOverride, value => { pb.outfitOverride = parseOutfitOverride(value) })
      apply(entry.story, value => pb.setStory(value))
      apply(entry.visualDescription, value => { pb.visualDescription = value })
      apply(entry.emotion, value => { pb.selections.emotion = [...value] })
      apply(entry.manual_tags, value => { pb.manualTags = new Set(value) })
      // Incomplete records leave unrecorded layers untouched. Removing their
      // ownership alone would turn old reference tags into protected user edits.
      if (entry.manual_tags !== undefined) pb.referenceInput = null
      if (entry.manual_tags !== undefined || (popular ? entry.blueprintId !== undefined : entry.scene !== undefined)) pb.randomVariation = null
      if (pb.isUnbound) apply(entry.negativeCustom ?? entry.negative, value => { pb.sdParams.negativeCustom = value })
      else if (engine === 'sd') pb.sdParams.negativeCustom = ''
      notes.push(tComposablesPrompt('phaPromptRebuilt'))
    } else notes.push(tComposablesPrompt('phaNoRebuildablePrompt'))
  }
  if (parts.parameters) {
    if (!sameEngine) notes.push(tComposablesPrompt('phaEngineDiffNoParams'))
    else if (engine === 'sd') {
      const savedModel = entry.model || entry.checkpoint
      if (savedModel && savedModel !== pb.sdModelName) notes.push(tComposablesPrompt('phaBaseModelDiff', { savedModel, currentModel: pb.sdModelName || tComposablesPrompt('phaUnconfirmed') }))
      for (const key of ['cfg', 'steps', 'sampler', 'scheduler', 'hiresFix', 'hiresScale', 'hiresUpscaler', 'hiresSteps', 'hiresCfg', 'hiresDenoise', 'faceDetailer'] as const) {
        apply(entry[key], value => { Object.assign(pb.sdParams, { [key]: value }); pb.markParamTouched(key) })
      }
      apply(entry.seed, value => { pb.sdParams.seed = value; pb.sdParams.seedLock = value >= 0; pb.markParamTouched('seed') })
      if (entry.size) {
        if (/^\d+x\d+$/.test(entry.size.replace('×', 'x'))) apply(entry.size, value => { sdSize.value = value.replace('×', 'x') })
        else notes.push(tComposablesPrompt('phaInvalidAspectRatio'))
      }
    } else {
      const patch: Partial<typeof animaState.value> = {}
      for (const key of ['steps', 'cfg', 'sampler', 'scheduler', 'hiresFix', 'hiresScale', 'hiresDenoise', 'hiresSteps', 'hiresCfg'] as const) {
        apply(entry[key], value => { Object.assign(patch, { [key]: value }) })
      }
      if (['Auto', 'Latent', '2x-AnimeSharpV2_MoSR_Sharp', '4xNomos2_hq_mosr', 'kandinsky-imagesr-2b', 'seedvr2-3b-int8', 'seedvr2-7b-int8', 'Remacri', '4x-UltraSharp'].includes(entry.hiresUpscaler || '')) apply(entry.hiresUpscaler, value => { patch.hiresUpscaler = value as NonNullable<typeof patch.hiresUpscaler> })
      const targetModelId = entry.model || animaState.value.modelId
      const nativeSeed = animaState.value.provider === 'native' || targetModelId.endsWith('-sdcpp')
      apply(entry.seed, value => { patch.seed = normalizeRestoredAnimaSeed(value, nativeSeed) })
      apply(entry.model, value => { patch.modelId = value })
      if (entry.size) {
        const [width, height] = entry.size.replace('×', 'x').split('x').map(Number)
        if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) { patch.width = width; patch.height = height; applied = true }
        else notes.push(tComposablesPrompt('phaInvalidAspectRatio'))
      }
      // LoRA is owned by the current character; numeric reuse must never change it.
      if (sameSubject) apply(entry.loraStrength, value => { patch.loraStrength = value })
      patchAnimaState(patch)
    }
  }
  if (engine !== 'sd' && sameEngine && parts.parameters) {
    const before = { ...animaState.value }
    const checked = await refreshAnimaBackend()
    if (!isCurrent() || !checked) return false
    if (!animaState.value.online) notes.push(tComposablesPrompt('phaBackendNotReady'))
    for (const [key, label] of [['modelId', tComposablesPrompt('phaFieldModel')], ['styleLoraId', tComposablesPrompt('phaFieldStyleLora')], ['styleLoraStrength', tComposablesPrompt('phaFieldStyleStrength')], ['secondaryStyleLoraId', tComposablesPrompt('phaFieldSecondaryLora')], ['secondaryStyleLoraStrength', tComposablesPrompt('phaFieldSecondaryStrength')], ['width', tComposablesPrompt('phaFieldWidth')], ['height', tComposablesPrompt('phaFieldHeight')], ['steps', tComposablesPrompt('phaFieldSteps')], ['cfg', 'CFG'], ['sampler', tComposablesPrompt('phaFieldSampler')], ['scheduler', tComposablesPrompt('phaFieldScheduler')]] as const) {
      if (before[key] !== animaState.value[key]) notes.push(`${label}：${before[key] ?? tComposablesPrompt('phaUnset')} → ${animaState.value[key] ?? tComposablesPrompt('phaUnavailable')}`)
    }
  }
  notes.push(tComposablesPrompt('phaSelectiveKeepNote'))
  pb.historyRestoreReport = { title: tComposablesPrompt('phaSelectiveReportTitle', { name: entry.sceneTitle || entry.id }), notes, original: snapshotHistoricalRecipe(record) }
  pb.flash(applied ? tComposablesPrompt('phaSelectiveApplied') : tComposablesPrompt('phaSelectiveEmpty'), 5000, applied ? 'info' : 'warning')
  return applied
}

/**
 * 绘图页「历史应用」链路（2026-08-22 自 PromptBuilderView 下沉）。
 *
 * 恢复 / 复制历史条目回导演台：按 entry.subject 分流——热门角色走
 * setPopularSubject + 蓝图决策回放 + Anima 面板收敛；工作室角色走
 * setChar / loadScene / 决策与词条回放。退役引擎或未知引擎的工作室
 * 旧作保留查看与选择性沿用。删除历史与「复用成功成片配方」同归此处。
 */
export function usePromptHistoryApply(deps: PromptHistoryApplyDeps) {
  const { pb, animaState, patchAnimaState, clearAnimaResult, refreshAnimaBackend, setDrawEngine, resetBlueprintRotation } = deps
  const { show: showToast } = useToast()
  let restoreRevision = 0

  function prepareHistoryReuse(record: ArtworkRecord): ArtworkRecord | null {
    const parsed = parseHistoryRecipe(record)
    if (!parsed.ok) { pb.flash(parsed.error, 9000, 'warning'); return null }
    const detached: ArtworkRecord = { ...parsed.recipe }
    Object.assign(detached, snapshotHistoricalRecipe(record))
    return detached
  }

  /**
   * 恢复历史条目（2026-09-06 体验报告 F5 修订）。
   *
   * 旧缺口：styleLoraId 被无条件清空、Anima hires 参数不回放、
   * visualDescription 只在热门分支恢复、底模缺失时静默回落。
   * 现在：已记录且当前仍支持的字段一律回放；合法零值（cfg=0 的 Turbo 档、
   * loraStrength=0）用显式判断保留；恢复不了的写进提示，不冒称「已恢复」。
   */
  async function applyHistory(record: ArtworkRecord, keepAsVariant = false, selection: HistoryReuseSelection = 'full', isActive = () => true) {
    const revision = ++restoreRevision
    const isCurrent = () => revision === restoreRevision && isActive()
    if (!isCurrent()) return false
    const parsed = parseHistoryRecipe(record)
    if (!parsed.ok) {
      pb.historyRestoreReport = { title: tComposablesPrompt('phaNotLoadedTitle'), notes: [parsed.error] }
      pb.flash(parsed.error, 9000, 'warning')
      return false
    }
    if (selection !== 'full') return applyHistoryParts(deps, record, selection, isCurrent)
    const { recipe: entry, notes: restoreNotes } = parsed
    if (entry.engine === 'sd' || !entry.engine && entry.subject !== 'popular') {
      const note = entry.engine === 'sd' ? tComposablesPrompt('phaSdRetiredNote') : tComposablesPrompt('phaLegacyUnknownEngineNote')
      pb.historyRestoreReport = { title: entry.engine === 'sd' ? tComposablesPrompt('phaRetiredEngineTitle') : tComposablesPrompt('phaUnknownEngineTitle'), notes: [note, ...restoreNotes], original: snapshotHistoricalRecipe(record) }
      pb.flash(note, 9000, 'warning')
      return false
    }
    const moss = entry.engine === 'moss-image'
    const popularEntry = entry.subject === 'popular'
      || (entry.subject !== 'studio' && (entry.noLora || moss && entry.outfitId) && entry.characterId)
    if (popularEntry) {
      try {
        if (entry.blueprintId && entry.characterId) await pb.loadPopularCharacter(entry.characterId)
        else await pb.loadPopularCatalog()
      } catch { if (isCurrent()) pb.flash(tComposablesPrompt('phaCharDataReadFailed')); return false }
      if (!isCurrent()) return false
      const character = findPopularCharacter(pb.popularCharacters, entry.characterId || '')
      if (!character || !findPopularOutfit(character, entry.outfitId || '')) {
        const note = tComposablesPrompt('phaCharMissingAbort')
        pb.historyRestoreReport = { title: tComposablesPrompt('phaNotLoadedTitle'), notes: [note], original: snapshotHistoricalRecipe(record) }
        pb.flash(note, 9000, 'warning')
        return false
      }
    } else if (entry.coStars?.some(member => member.source === 'popular')) {
      try { await pb.loadPopularCatalog() }
      catch { if (isCurrent()) pb.flash(tComposablesPrompt('phaCharDataReadFailed')); return false }
      if (!isCurrent()) return false
    }
    if (!popularEntry && (entry.character && !['nene', 'natsume', 'triad', 'none'].includes(entry.character)
      || (entry.character || pb.char) === 'triad' && entry.engine)) {
      const note = tComposablesPrompt('phaCharUnavailableAbort')
      pb.historyRestoreReport = { title: tComposablesPrompt('phaNotLoadedTitle'), notes: [note], original: snapshotHistoricalRecipe(record) }
      pb.flash(note, 9000, 'warning')
      return false
    }
    pb.randomVariation = null
    if (!entry.engine) restoreNotes.push(tComposablesPrompt('phaLegacyAnimaReadNote'))
    if (!entry.model && !entry.checkpoint) restoreNotes.push(tComposablesPrompt('phaUseCurrentBaseModel'))
    restoreNotes.push(tComposablesPrompt('phaPromptRebuiltCheck'))
    // 合法零值保留：Number(x)||fallback 会把 0 误判为缺失，必须显式判有限数。
    const finiteOr = (value: unknown, fallback: number) => {
      if (value === null || value === undefined || value === '') return fallback
      const num = Number(value)
      return Number.isFinite(num) ? num : fallback
    }
    const entryEngine = entry.engine === 'krea2' ? 'krea2' : 'anima'
    /** Anima 面板字段：风格 LoRA 与高清修复实参（旧历史缺字段时保持面板现值）。 */
    const animaHistoryPatch = () => {
      // 风格 LoRA 只有 Krea 2 有；候选列表在 refresh 后才就位，这里乐观恢复，
      // 由 refreshBackend 的存续校验兜底（不可用则自动清空）。
      const styles = readKreaStyles(entry)
      if (styles.length && entryEngine !== 'krea2') restoreNotes.push(tComposablesPrompt('phaStyleLoraKreaOnly'))
      return {
        ...kreaStyleState(entryEngine === 'krea2' ? styles : []),
        kreaStyleRecipeId: entryEngine === 'krea2' ? entry.kreaStyleRecipeId ?? '' : '',
        hiresFix: typeof entry.hiresFix === 'boolean' ? entry.hiresFix : animaState.value.hiresFix,
        hiresScale: typeof entry.hiresScale === 'number' ? entry.hiresScale : animaState.value.hiresScale,
        hiresDenoise: typeof entry.hiresDenoise === 'number' ? entry.hiresDenoise : animaState.value.hiresDenoise,
        hiresSteps: entry.hiresSteps ?? animaState.value.hiresSteps,
        hiresCfg: entry.hiresCfg ?? animaState.value.hiresCfg,
        ...(['Auto', 'Latent', '2x-AnimeSharpV2_MoSR_Sharp', '4xNomos2_hq_mosr', 'kandinsky-imagesr-2b', 'seedvr2-3b-int8', 'seedvr2-7b-int8', 'Remacri', '4x-UltraSharp'].includes(entry.hiresUpscaler || '')
          ? { hiresUpscaler: entry.hiresUpscaler as AnimaGenerationState['hiresUpscaler'] } : {}),
      }
    }
    /** 底模回放：乐观采用历史值（refreshBackend 会收敛到白名单）；同家族且列表已加载时缺失才提示。 */
    const animaModelPatch = (fallback: string) => {
      if (!entry.model) return fallback
      const sameFamilyLoaded = everyNonEmpty(
        animaState.value.models,
        model => (model.family === 'krea2' ? 'krea2' : 'anima') === entryEngine,
      )
      if (sameFamilyLoaded && !animaState.value.models.some(model => model.id === entry.model)) {
        restoreNotes.push(tComposablesPrompt('pbaModelFallback', { model: entry.model }))
      }
      return entry.model
    }
    if (popularEntry) {
      const character = findPopularCharacter(pb.popularCharacters, entry.characterId || '')
      const outfit = character ? findPopularOutfit(character, entry.outfitId || '') : null
      if (character && outfit) {
        const found = entry.blueprintId ? findPopularBlueprint(pb.sceneBlueprints, entry.blueprintId) : null
        const blueprint = found?.characterId === character.id ? found : null
        if (entry.blueprintId && !blueprint) restoreNotes.push(tComposablesPrompt('phaBlueprintNotRestored'))
        pb.setPopularSubject(character.id, outfit.id, blueprint?.id ?? null, { outfitExplicit: entry.outfitExplicit })
        if (entry.outfitOverride) pb.setOutfitOverride(entry.outfitOverride.tokens, entry.outfitOverride.replaced, entry.outfitOverride)
        resetBlueprintRotation()
        if (!moss) {
          const [width, height] = String(entry.size || '832x1216').replace('×', 'x').split('x').map(Number)
          clearAnimaResult()
          setDrawEngine(entry.engine === 'krea2' ? 'krea2' : 'anima')
          const restoredModelId = animaModelPatch(animaState.value.modelId)
          const endfield = endfieldAnimaBinding(character.id, entryEngine, restoredModelId)
          patchAnimaState({
            phase: 'idle', progress: null, elapsedSeconds: 0, progressText: '', currentNode: null, statusText: '', errorMsg: '',
            modelId: restoredModelId,
            loraId: endfield?.loraId ?? '',
            loraStrength: entry.loraStrength ?? endfield?.loraStrength ?? animaState.value.loraStrength,
            ...animaHistoryPatch(),
            width: Number.isInteger(width) && width > 0 ? width : animaState.value.width,
            height: Number.isInteger(height) && height > 0 ? height : animaState.value.height,
            steps: finiteOr(entry.steps, animaState.value.steps),
            cfg: finiteOr(entry.cfg, animaState.value.cfg),
            sampler: entry.sampler || animaState.value.sampler,
            scheduler: entry.scheduler || animaState.value.scheduler,
            seed: normalizeRestoredAnimaSeed(entry.seed, animaState.value.provider === 'native' || restoredModelId.endsWith('-sdcpp')),
          })
        }
      } else {
        if (entry.characterId) restoreNotes.push(tComposablesPrompt('phaFallbackStudioMode'))
        pb.setStudioSubject()
        setDrawEngine('anima')
      }
    } else {
      pb.setStudioSubject()
      if (entry.character === 'none') pb.setUnboundSubject()
      else if (entry.character === 'nene' || entry.character === 'natsume' || entry.character === 'triad') pb.setChar(entry.character)
      else if (entry.character) restoreNotes.push(tComposablesPrompt('phaKeepCurrentChar'))
      const character = entry.character || pb.char
      if ((entry.engine === 'anima' || entry.engine === 'krea2') && (character === 'nene' || character === 'natsume' || character === 'none')) {
        const [width, height] = String(entry.size || '832x1216').replace('×', 'x').split('x').map(Number)
        clearAnimaResult()
        setDrawEngine(entry.engine)
        patchAnimaState({
          phase: 'idle', progress: null, elapsedSeconds: 0, progressText: '', currentNode: null, statusText: '', errorMsg: '',
          modelId: animaModelPatch(animaState.value.modelId),
          ...(entryEngine === 'anima' && character !== 'none' ? { characterLoraEnabled: entry.coStars?.length ? animaState.value.characterLoraEnabled : entry.noLora !== true } : {}),
          loraId: entryEngine === 'krea2' || character === 'none' || entry.noLora === true ? '' : entry.loraId === ANIMA_LORA_BY_CHARACTER[character] ? entry.loraId : ANIMA_LORA_BY_CHARACTER[character],
          loraStrength: entry.loraStrength ?? animaState.value.loraStrength,
          ...animaHistoryPatch(),
          width: Number.isInteger(width) && width > 0 ? width : animaState.value.width,
          height: Number.isInteger(height) && height > 0 ? height : animaState.value.height,
          steps: finiteOr(entry.steps, animaState.value.steps),
          cfg: finiteOr(entry.cfg, animaState.value.cfg),
          sampler: entry.sampler || animaState.value.sampler,
          scheduler: entry.scheduler || animaState.value.scheduler,
          seed: normalizeRestoredAnimaSeed(
            entry.seed,
            animaState.value.provider === 'native' || animaModelPatch(animaState.value.modelId).endsWith('-sdcpp'),
          ),
        })
      } else if (!moss) {
        setDrawEngine('anima')
      }
    }
    if (!popularEntry) {
      const restoredContext = restoreHistorySceneStory(entry, pb.scenes)
      const scene = restoredContext.scene
      if (scene && !pb.isUnbound && (!scene.char || scene.char === 'both' || scene.char === pb.char)) pb.loadScene(scene)
      else {
        if (scene) restoreNotes.push(tComposablesPrompt('phaSceneBindingChanged'))
        pb.clearScene({ keepStory: true })
      }
      // loadScene seeds the scene story; restore the historical user story last.
      pb.setStory(restoredContext.story)
      pb.selections.emotion.splice(0, pb.selections.emotion.length, ...(entry.emotion || []))
      pb.manualTags = new Set(entry.manual_tags || [])
      if (entry.outfitOverride) pb.setOutfitOverride(entry.outfitOverride.tokens, entry.outfitOverride.replaced, entry.outfitOverride)
    } else {
      pb.setStory(entry.story || '')
      pb.manualTags = new Set((entry.manual_tags || []).filter(tag => !/(?:ayachi_nene|shiki_natsume|nene_|natsume_)/i.test(tag)))
    }
    // visualDescription 两分支都恢复（旧版只有热门分支恢复，工作室路径静默丢失）。
    pb.storyOrigin = readStoryOrigin(entry.storyOrigin)
    pb.visualDescription = entry.visualDescription || ''
    pb.referenceInput = entry.referenceInput ?? null
    pb.coStars = entry.coStars ?? []
    pb.castFormation = entry.castFormation
    pb.castInteraction = entry.castInteraction ?? ''
    pb.leadCast = entry.leadCast ?? null
    pb.leadPosition = entry.leadPosition ?? 0
    // Saved decisions override today's blueprint defaults for both subject kinds.
    pb.selections.emotion = [...(entry.emotion || [])]
    pb.restoreDirectorState(entry, entry.directorSources)
    pb.projectId = entry.project || ''
    pb.setArtistStyleIds(entry.artistStyleIds || [])
    // New unbound recipes store the custom layer separately; legacy unbound
    // negatives contain only user input. Never restore model defaults as custom.
    pb.sdParams.negativeCustom = entry.negativeCustom ?? (pb.isUnbound ? entry.negative ?? '' : '')
    if (!moss && (!popularEntry || pb.isPopular)) {
      const before = { ...animaState.value }
      const checked = await refreshAnimaBackend()
      if (!isCurrent() || !checked) return false
      const after = animaState.value
      if (!after.online) restoreNotes.push(tComposablesPrompt('phaBackendNotReady'))
      for (const [key, label] of [['modelId', tComposablesPrompt('phaFieldModel')], ['loraId', tComposablesPrompt('phaFieldCharLora')], ['styleLoraId', tComposablesPrompt('phaFieldStyleLora')], ['styleLoraStrength', tComposablesPrompt('phaFieldStyleStrength')], ['secondaryStyleLoraId', tComposablesPrompt('phaFieldSecondaryLora')], ['secondaryStyleLoraStrength', tComposablesPrompt('phaFieldSecondaryStrength')], ['width', tComposablesPrompt('phaFieldWidth')], ['height', tComposablesPrompt('phaFieldHeight')], ['steps', tComposablesPrompt('phaFieldSteps')], ['cfg', 'CFG'], ['sampler', tComposablesPrompt('phaFieldSampler')], ['scheduler', tComposablesPrompt('phaFieldScheduler')]] as const) {
        if (before[key] !== after[key]) restoreNotes.push(`${label}：${before[key] === '' ? tComposablesPrompt('phaUnset') : before[key] ?? tComposablesPrompt('phaUnset')} → ${after[key] === '' ? tComposablesPrompt('phaUnavailable') : after[key] ?? tComposablesPrompt('phaUnavailable')}`)
      }
      if (entry.loraId && before.loraId !== entry.loraId) restoreNotes.push(tComposablesPrompt('phaLoraNotApplicable', { loraId: entry.loraId }))
    }
    pb.historyRestoreReport = { title: tComposablesPrompt('phaLoadReportTitle', { name: entry.sceneTitle || entry.id }), notes: restoreNotes, original: snapshotHistoricalRecipe(record) }
    pb.flash(keepAsVariant ? tComposablesPrompt('phaCopiedVariantFlash') : tComposablesPrompt('phaLoadedRecipeFlash'), 4000, 'info')
    return true
  }

  /**
   * 删除历史条目（2026-08-30 UX 审计 P0-8）。
   *
   * 底层已改软删，确认文案不再写「不可撤销」，并给 5 秒撤销窗口——原图在
   * 回收站留 30 天，但用户真正会后悔的就是点下去的这几秒。
   */
  async function deleteHistory(entry: ArtworkRecord) {
    if (!(await confirmAction(tComposablesPrompt('phaDeleteConfirm', { title: entry.sceneTitle || entry.scene || tComposablesPrompt('phaUntitled') })))) return
    try {
      await pb.removeHistoryEntry(entry.id)
      pb.flash(tComposablesPrompt('phaHistoryDeleted'))
      showToast(tComposablesPrompt('phaMovedToTrash'), 'info', 5000, {
        label: tComposablesPrompt('phaUndo'),
        onClick: () => {
          void pb.restoreHistoryEntry(entry.id).then(ok => {
            showToast(ok ? tComposablesPrompt('phaRestored') : tComposablesPrompt('phaNotInTrash'), ok ? 'success' : 'warning')
          }).catch(error => {
            showToast(error instanceof ArtworkTrashConflictError ? error.message : tComposablesPrompt('phaRestoreFailed'), 'warning')
          })
        },
      })
    } catch (error) {
      pb.flash(error instanceof ArtworkTrashConflictError ? error.message : tComposablesPrompt('phaDeleteFailed'))
    }
  }

  return { prepareHistoryReuse, applyHistory, deleteHistory }
}

/** Coordinates recipe reuse choice dialog, cancellation/disposal guards, and deletion. */
export function usePromptHistoryReuse(deps: HistoryReuseDeps) {
  const tools = usePromptHistoryApply(deps)
  const reuseRequest = shallowRef<{ record: ArtworkRecord; variant: boolean } | null>(null)
  const reuseBusy = ref(false)
  const reuseLoading = ref(false), reuseError = ref('')
  type Pending = { record: ArtworkRecord; variant: boolean; choose: boolean }
  let pending: Pending | null = null, revision = 0, attached = true, disposed = false, deleteRequest = 0
  const current = (expected: number) => !disposed && attached && expected === revision
  function cancelReuse() {
    revision++; pending = null; reuseRequest.value = null
    reuseLoading.value = false; reuseError.value = ''
  }
  if (getCurrentInstance()) {
    onActivated(() => { attached = true })
    onDeactivated(() => { attached = false; cancelReuse() })
  }
  onScopeDispose(() => { disposed = true; cancelReuse() })

  function blocked() {
    if (!deps.generationBusy.value && !reuseBusy.value) return false
    deps.pb.flash(tComposablesPrompt('phaBusyBlocked'))
    return true
  }
  async function restore(record: ArtworkRecord, variant: boolean, selection: HistoryReuseSelection, expected: number) {
    reuseBusy.value = true
    const isCurrent = () => expected === revision
    try {
      const applied = await tools.applyHistory(record, variant, selection, isCurrent)
      return isCurrent() && applied
    } catch (error) {
      if (isCurrent()) deps.pb.flash(error instanceof Error ? error.message : tComposablesPrompt('phaLoadFailedRetry'), 5000, 'warning')
      return false
    } finally { reuseBusy.value = false }
  }
  async function loadReuse(request: Pending) {
    const expected = ++revision
    pending = request; reuseRequest.value = { record: request.record, variant: request.variant }
    reuseLoading.value = true; reuseError.value = ''
    try {
      if (blocked()) {
        if (current(expected)) { reuseRequest.value = null; pending = null }
        return false
      }
      let ready: boolean
      if (!request.choose) {
        reuseRequest.value = null
        const applied = await restore(request.record, request.variant, 'full', expected)
        if (applied && request.record.engine === 'moss-image') deps.onApplied(request.record, 'full')
        ready = applied
      } else {
        const detached = tools.prepareHistoryReuse(request.record)
        if (!detached) { reuseRequest.value = null; ready = false }
        else { reuseRequest.value = { record: detached, variant: request.variant }; ready = true }
      }
      if (current(expected) && !ready) { reuseRequest.value = null; pending = null }
      return current(expected) && ready
    } catch {
      if (current(expected)) reuseError.value = tComposablesPrompt('phaHistoryReadFailed')
      return false
    } finally {
      if (current(expected)) { reuseLoading.value = false; if (!reuseRequest.value) pending = null }
    }
  }
  async function applyHistory(record: ArtworkRecord, variant = false, choose = variant) {
    if (disposed || !attached) return false
    // A blocked click must not invalidate the restore already in progress.
    if (reuseBusy.value || deps.generationBusy.value) {
      deps.pb.flash(tComposablesPrompt('phaBusyBlocked'))
      return false
    }
    try {
      // Keep the clicked record's fields and missing values, not a live store reference.
      return await loadReuse({ record: structuredClone(toRaw(record)), variant, choose })
    } catch {
      deps.pb.flash(tComposablesPrompt('phaRecordUnreadable'), 5000, 'warning')
      return false
    }
  }
  async function retryReuse() {
    if (!pending || reuseLoading.value || reuseBusy.value || disposed || !attached) return false
    return loadReuse(pending)
  }
  async function applyReuse(selection: HistoryReuseSelection) {
    const expected = revision
    const activeRequest = reuseRequest.value
    if (!current(expected) || !activeRequest || reuseLoading.value || reuseError.value || blocked()) return false
    try {
      const applied = await restore(activeRequest.record, activeRequest.variant, selection, expected)
      if (expected === revision) {
        if (applied) deps.onApplied(activeRequest.record, selection)
        reuseRequest.value = null
      }
      return current(expected) ? applied : false
    } catch {
      if (current(expected)) reuseError.value = tComposablesPrompt('phaHistoryReadFailed')
      return false
    } finally { if (current(expected) && !reuseRequest.value) pending = null }
  }
  async function deleteHistory(entry: ArtworkRecord) {
    const expected = revision, request = ++deleteRequest
    if (!current(expected)) return
    try {
      const record = structuredClone(toRaw(entry))
      if (current(expected) && request === deleteRequest) await tools.deleteHistory(record)
    } catch {
      if (current(expected) && request === deleteRequest) deps.pb.flash(tComposablesPrompt('phaDeleteToolFailed'), 5000, 'warning')
    }
  }
  async function reuseSuccessfulRecipe(id: string | number) {
    if (disposed || !attached || reuseBusy.value || deps.generationBusy.value) return
    const expected = ++revision
    try {
      const entry = await deps.pb.readHistoryEntry(id)
      if (current(expected) && entry) await applyHistory(entry, true)
      else if (current(expected)) deps.pb.flash(tComposablesPrompt('phaArtworkMissingShort'))
    } catch { if (current(expected)) deps.pb.flash(tComposablesPrompt('phaArtworkReadFailedShort'), 5000, 'warning') }
  }
  return {
    reuseRequest, reuseBusy, reuseLoading, reuseError, retryReuse, cancelReuse, applyReuse, applyHistory,
    resumeHistory: (entry: ArtworkRecord) => applyHistory(entry, false, true),
    duplicateHistory: (entry: ArtworkRecord) => applyHistory(entry, true),
    deleteHistory, reuseSuccessfulRecipe,
  }
}
