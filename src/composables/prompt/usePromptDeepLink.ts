import type { RouteLocationNormalizedLoaded, Router } from 'vue-router'
import { confirmAction } from '@/composables/useConfirm'
import { tempResultOwner } from '@/utils/tempResult'
import type { ArtworkRecord } from '@/types/artwork'
import { getCurrentInstance, getCurrentScope, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue'
import type { usePromptBuilderStore, Scene } from '@/stores/promptBuilderStore'
import type { CharKey } from '@/types/prompt'
import { normalizeArtistStyleIds } from '@/config/artistStyles'
import { COLOR_MOODS } from '@/config/promptConstants'
import type { ScenarioCharacter } from '@/config/scenarios'
import { isCompanionDrawingPath, parseCompanionDrawingDraft } from '@/utils/chatStorageSchema'
import { defaultOutfit, findBlueprint as findPopularBlueprint, findCharacter as findPopularCharacter, findOutfit, type SceneBlueprint } from '@/utils/popularContent'
import type { PromptDraftRecovery } from './usePromptDraftRecovery'
import { promptWorkspaceEntry } from './promptWorkspaceEntry'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type PromptBuilderStore = ReturnType<typeof usePromptBuilderStore>
type SceneLinkAdoption = { receipt: string; entry: string; position: unknown }

function isCharKey(value: unknown): value is CharKey {
  return value === 'nene' || value === 'natsume' || value === 'triad' || value === 'none'
}

interface PromptDeepLinkDeps {
  pb: PromptBuilderStore
  route: RouteLocationNormalizedLoaded
  router: Router
  getSettingsRevision: () => number
  draftRecovery: PromptDraftRecovery
  generationBusy: Readonly<Ref<boolean>>
  /** Host setter synchronizes engine dimensions through the existing supported-size policy. */
  sdSize: Ref<string>
  /** 热门蓝图全量列表展开开关（预选蓝图卡片可能不在推荐 3 个里）。 */
  showAllBlueprints: Ref<boolean>
  selectPopularSource: (source: 'studio' | 'popular') => void
  selectBlueprint: (blueprint: SceneBlueprint) => void
  selectScene: (scene: Scene) => void
  applyHistory: (entry: ArtworkRecord, keepAsVariant?: boolean) => void | boolean | Promise<void | boolean>
}

/** Read the saved source before changing the editor; the normal compiler owns
 * model/profile/LoRA selection. Legacy draft promptTokens are never imported. */
async function applyCompanionDraft(path: string, deps: PromptDeepLinkDeps, isCurrent: () => boolean): Promise<void> {
  const { pb } = deps
  try {
    if (!isCompanionDrawingPath(path)) throw new Error(tComposablesPrompt('pdlInvalidDraftRef'))
    const { executeCompanionTool } = await import('@/composables/chat/executeCompanionTool')
    if (!isCurrent()) return
    const result = await executeCompanionTool('read_file', { path }, AbortSignal.timeout(10_000))
    if (!isCurrent()) return
    if (!result.ok) throw new Error(result.output)
    const value: unknown = JSON.parse(result.output)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tComposablesPrompt('pdlInvalidDraftContent'))
    const draft = value as Record<string, unknown>
    const reference = parseCompanionDrawingDraft({ path, character: draft.character, description: draft.description })
    const visual = typeof draft.visualDescription === 'string' ? draft.visualDescription : draft.description
    if (!reference || draft.status !== 'draft' || typeof visual !== 'string' || !visual.trim() || /[^\x00-\x7F]/.test(visual) || visual.length > 8000) {
      throw new Error(tComposablesPrompt('pdlMissingEnVisual'))
    }
    const outfit = typeof draft.outfit === 'string' ? draft.outfit.trim() : 'default'
    if (outfit.length > 100) throw new Error(tComposablesPrompt('pdlInvalidOutfitField'))
    const mature = draft.mature === true || outfit === 'nsfw_nude'
    const studio = reference.character === 'nene' || reference.character === 'natsume'
    if (!studio) await pb.loadPopularCharacter(reference.character)
    if (!isCurrent()) return
    const character = studio ? null : findPopularCharacter(pb.popularCharacters, reference.character)
    if (!studio && !character) throw new Error(tComposablesPrompt('pdlUnboundCompanion'))
    const catalogOutfit = character ? findOutfit(character, outfit) || character.outfits.find(item => item.name === outfit) || defaultOutfit(character) : null
    if (studio) deps.selectPopularSource('studio')
    else deps.selectPopularSource('popular')
    pb.clearScene()
    if (studio) pb.setChar(reference.character as 'nene' | 'natsume')
    else if (character && catalogOutfit) {
      pb.setPopularSubject(character.id, catalogOutfit.id, null, { outfitExplicit: outfit !== 'default' })
    }
    pb.setStory(reference.description)
    pb.visualDescription = visual.trim()
    pb.sdParams.negativeCustom = ''
    pb.setArtistStyleIds([])
    if (outfit && outfit !== 'default' && (!character || catalogOutfit?.id !== outfit && catalogOutfit?.name !== outfit)) {
      const token = outfit === 'nsfw_nude' ? 'nude' : outfit
      if (character) pb.setOutfitOverride([token], catalogOutfit?.name || null)
      else pb.manualTags = new Set([token])
    }
    if (mature) pb.manualTags = new Set([...pb.manualTags, 'nsfw'])
    pb.flash(tComposablesPrompt('pdlCompanionDraftLoaded'))
  } catch (error) { if (isCurrent()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('pdlDraftReadFailed')) }
}

/** Applies explicit URL actions; the mounted owner retains request and disposal state. */
async function applyPromptDeepLink(q: Record<string, unknown>, deps: PromptDeepLinkDeps, isCurrent: () => boolean, inputsCurrent: () => boolean) {
  if (typeof q.companionDraft === 'string') {
    if (isCurrent()) await applyCompanionDraft(q.companionDraft, deps, isCurrent)
    return { handled: true, historyApplied: false }
  }
  const { pb, sdSize, showAllBlueprints } = deps
  const historyLink = ['remix', 'regen', 'variant'].some(key => typeof q[key] === 'string')
  let historyEntry: ArtworkRecord | null = null
  if (historyLink) {
    const targetId = String(typeof q.remix === 'string' ? q.remix : (typeof q.regen === 'string' ? q.regen : q.variant))
    let edited = false
    const stop = watch(() => JSON.stringify({ ...pb.snapshotDraft(), updatedAt: undefined, size: sdSize.value }),
      () => { edited = true }, { flush: 'sync' })
    try { historyEntry = targetId ? await pb.readHistoryEntry(targetId) : null }
    finally { stop() }
    if (!isCurrent()) return { handled: false, historyApplied: false }
    if (edited || !inputsCurrent()) throw new Error(tComposablesPrompt('pdlInputsChangedRecipe'))
    if (!historyEntry) throw new Error(tComposablesPrompt('pdlArtworkMissing'))
  }
  let handled = false, historyApplied = false
  const scenarioId = typeof q.scenario === 'string' ? q.scenario : ''
  if (scenarioId) {
    const { findScenario, SCENARIO_RES_MAP, scenarioCastPrompt } = await import('@/config/scenarios')
    if (!isCurrent()) return { handled: false, historyApplied: false }
    // 剧本模式分幕 → 导演台：选中幕的语义词条落成手动词条，
    // 质量行不搬（质量前缀由模型 profile 决定，剧本里的六连质量词
    // 正是 WAI 作者建议避免的堆叠写法）。
    const scenario = findScenario(scenarioId)
    const act = typeof q.act === 'string' ? scenario?.acts.find(act => act.n === q.act) : scenario?.acts[0]
    if (scenario && act) {
      const cast = typeof q.cast === 'string' ? pb.popularCharacters.find(character => character.id === q.cast) : undefined
      const outfit = cast?.outfits.find(outfit => typeof q.outfit === 'string' ? outfit.id === q.outfit : outfit.default) || (typeof q.outfit === 'string' ? undefined : cast?.outfits[0])
      if (typeof q.cast === 'string' && (!cast || !outfit)) { pb.flash(tComposablesPrompt('pdlStoryCharUnavailable')); return { handled: false, historyApplied: false } }
      if (pb.isPopular && !cast) deps.selectPopularSource('studio')
      pb.clearScene()
      const char: ScenarioCharacter = q.char === 'nene' || q.char === 'natsume' ? q.char : 'nene'
      if (cast && outfit) { deps.selectPopularSource('popular'); pb.setPopularSubject(cast.id, outfit.id, null, { outfitExplicit: true }) }
      else pb.setChar(char)
      pb.setStory(`${scenario.name} · ${act.title}：${act.desc}`)
      pb.storyOrigin = { scenarioId: scenario.id, actId: act.n, title: `${scenario.name} · ${act.title}`, characterId: cast?.id || char, outfitId: outfit?.id, outfitProse: outfit ? undefined : scenario.outfitProse }
      const semanticTokens = scenarioCastPrompt(act.prompt, char, cast, outfit)
        .split('\n')
        .filter((_, index) => index > 0 && (!cast || index !== 1))
        .flatMap(line => line.split(',').map(token => token.trim().replace(/[\s-]+/g, '_')))
        .filter(Boolean)
      pb.manualTags = new Set(semanticTokens)
      pb.sdParams.negativeCustom = act.neg
      const dim = SCENARIO_RES_MAP[act.res]?.dim
      if (dim) {
        pb.lastRecommendedSize = dim.replace('×', 'x')
        sdSize.value = pb.lastRecommendedSize
      }
      pb.flash(tComposablesPrompt('pdlScenarioLoaded', { name: scenario.name, n: act.n, title: act.title }))
      handled = true
    }
  }
  if (isCharKey(q.char) && !q.scenario) {
    if (pb.isPopular && !q.popular && !historyLink) deps.selectPopularSource('studio')
    pb.setChar(q.char); handled = true
  }
  // 热门角色深链：不带 !pb.isPopular 前置条件——已在热门模式时二次进入
  // （换角色/换场景）也必须重新应用，否则「点击场景还是上一个」。
  if (typeof q.popular === 'string') {
    // 进入热门模式并选中指定角色；?blueprint= 可预选场景蓝图
    // （角色场景库页面「开始绘制」直达）。
    const target = findPopularCharacter(pb.popularCharacters, q.popular)
    if (target) {
      const blueprintId = typeof q.blueprint === 'string' && q.blueprint ? q.blueprint : null
      const outfit = typeof q.outfit === 'string' ? target.outfits.find(outfit => outfit.id === q.outfit) : target.outfits.find(o => o.default) || target.outfits[0]
      if (!outfit) { pb.flash(tComposablesPrompt('pdlOutfitUpdated')); return { handled: false, historyApplied: false } }
      deps.selectPopularSource('popular')
      pb.setPopularSubject(target.id, outfit.id, blueprintId, { outfitExplicit: typeof q.outfit === 'string' })
      if (blueprintId) {
        const blueprint = findPopularBlueprint(pb.sceneBlueprints, blueprintId)
        if (blueprint) {
          // 与点击卡片同一路径：应用镜头/光照/构图/色调/尺寸推断，并展开全部列表
          // 保证预选场景卡片可见高亮（可能不在推荐 3 个里）。
          deps.selectBlueprint(blueprint)
          showAllBlueprints.value = true
        }
      }
    }
    handled = true
  }
  if (typeof q.remix === 'string' || typeof q.regen === 'string' || typeof q.variant === 'string') {
    const entry = historyEntry
    if (entry) {
      const applied = await deps.applyHistory(entry, typeof q.variant === 'string' || typeof q.remix === 'string')
      if (applied === false) return { handled, historyApplied }
      if (!isCurrent()) return { handled: false, historyApplied: false }
      historyApplied = true
      handled = true
    }
  } else if (typeof q.scene === 'string') {
    const sc = pb.scenes.find(s => s.id === q.scene)
    if (sc) { deps.selectScene(sc); handled = true }
  } else if (q.resume === '1') {
    handled = await deps.draftRecovery.restoreDraft(() => isCurrent() && !deps.generationBusy.value)
    if (!isCurrent()) return { handled: false, historyApplied: false }
  } else if (q.quick === '1' && !pb.story) {
    pb.setStory(tComposablesPrompt('pdlDefaultStory'))
    handled = true
  }
  // An explicit scene-link mood wins over inferred scene defaults; saved snapshots keep their own mood.
  if (!q.remix && !q.regen && !q.variant && q.resume !== '1'
    && typeof q.mood === 'string' && COLOR_MOODS.some(m => m.id === q.mood)) {
    pb.setColorMood(q.mood); handled = true
  }
  if (!q.remix && !q.regen && !q.variant && q.resume !== '1' && typeof q.artists === 'string') {
    const artists = normalizeArtistStyleIds(q.artists.split(','))
    if (artists.length) {
      pb.setArtistStyleIds(artists)
      pb.flash(tComposablesPrompt('pdlArtistStyleLoaded'))
      handled = true
    }
  }
  return { handled, historyApplied }
}

/**
 * 绘图页深链参数应用（2026-08-22 自 PromptBuilderView 下沉）。
 *
 * ?scene / ?popular&blueprint / ?char / ?mood / ?scenario / ?regen|?remix|
 * ?variant / ?resume / ?quick 八类参数按「与宿主动作同一路径」回放（选角、
 * 选蓝图、应用历史等全部复用视图注入的动作，不另写一份状态写入）。
 * 调用时机归宿主：onMounted 首放 + watch(route.query) 按 deepLinkNeeded
 * 条件重放（bfcache / 组件复用时 onMounted 不重跑）。
 */
export function usePromptDeepLink(deps: PromptDeepLinkDeps) {
  const { pb } = deps
  let lastHistoryLink = ''
  let lastContextLink = ''
  let historyRequest = 0, disposed = false
  const deepLinkError = ref(''), retryingDeepLink = ref(false)
  let failedQuery: Record<string, unknown> | null = null
  let sceneAdoption: SceneLinkAdoption | null = null
  let sceneAwaitingSave: SceneLinkAdoption | null = null
  const entryKey = () => promptWorkspaceEntry(deps.route.path, deps.route.query)
  const clearFailure = () => { deepLinkError.value = ''; failedQuery = null }
  const clearSceneAdoption = () => { sceneAdoption = null; sceneAwaitingSave = null }
  watch(entryKey, () => { historyRequest++; clearFailure(); clearSceneAdoption() }, { flush: 'sync' })
  const hasFailedDeepLink = (query: Record<string, unknown>) => failedQuery !== null
    && promptWorkspaceEntry(deps.route.path, query) === promptWorkspaceEntry(deps.route.path, failedQuery)
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; historyRequest += 1 })
  if (getCurrentInstance()) onDeactivated(() => { historyRequest += 1; lastHistoryLink = ''; lastContextLink = ''; clearSceneAdoption() })
  function historyKey(q: Record<string, unknown>) {
    const mode = ['remix', 'regen', 'variant'].find(key => typeof q[key] === 'string')
    return mode ? mode + ':' + q[mode] : ''
  }
  function contextKey(q: Record<string, unknown>) {
    const fields = ['scenario', 'act', 'cast', 'outfit', 'popular', 'blueprint', 'scene', 'char', 'mood', 'artists', 'resume', 'quick', 'companionDraft', 'draftOpen']
      .flatMap(key => typeof q[key] === 'string' ? [[key, q[key]]] : [])
    return fields.length ? JSON.stringify(fields) : ''
  }

  // Scene links adopt the initial edit once per history entry. Keep the address
  // shareable; an explicit new visit still imports the scene from scratch.
  const sceneReceipt = 'huiyuAppliedDrawingScene'
  function isSceneLink(q: Record<string, unknown>) {
    return q.scene !== undefined && !historyKey(q) && q.resume !== '1'
      && typeof q.popular !== 'string' && typeof q.scenario !== 'string' && typeof q.companionDraft !== 'string'
      && q.engine !== 'moss' && q.engine !== 'qwen'
  }
  function sceneLinkIdentity(q: Record<string, unknown>) {
    return isSceneLink(q) && typeof q.scene === 'string' && q.scene
      ? JSON.stringify([q.scene, q.char, q.mood, q.artists, q.quick === '1', q.generate === '1']) : ''
  }
  function sceneOwnerKey(q: Record<string, unknown>) {
    const link = sceneLinkIdentity(q)
    if (!link) return ''
    try { return JSON.stringify([link, tempResultOwner()]) } catch { return '' }
  }
  function isAppliedSceneLink(q: Record<string, unknown>) {
    const receipt = sceneOwnerKey(q)
    const history = deps.router.options.history
    return Boolean(receipt && history.location === deps.route.fullPath && history.state[sceneReceipt] === receipt)
  }
  function currentSceneEntry(adoption: SceneLinkAdoption) {
    const history = deps.router.options.history
    return !disposed && deps.route.path === '/prompt-builder' && history.location === deps.route.fullPath
      && history.state.position === adoption.position && entryKey() === adoption.entry
      && sceneOwnerKey(deps.route.query) === adoption.receipt
  }
  function rememberSceneEntry(adoption: SceneLinkAdoption) {
    if (!currentSceneEntry(adoption)) return false
    const history = deps.router.options.history
    try {
      history.replace(history.location, { [sceneReceipt]: adoption.receipt })
      return history.state[sceneReceipt] === adoption.receipt
    } catch { return false }
  }
  watch(() => pb.draftSaveState, saved => {
    // A later successful save can retain the edits, but cannot start a draw
    // originally blocked by a failed draft write.
    if (saved !== 'saved' || !sceneAwaitingSave) return
    const adoption = sceneAwaitingSave
    sceneAwaitingSave = null
    rememberSceneEntry(adoption)
  })
  async function confirmAppliedSceneLink(q: Record<string, unknown>, current: () => boolean) {
    const adoption = sceneAdoption
    if (!adoption || adoption.receipt !== sceneOwnerKey(q) || !current() || !currentSceneEntry(adoption)) return false
    if (isAppliedSceneLink(q)) return false
    try {
      // Never retire the source or start its automatic draw before the editor
      // has a durable snapshot to recover on reload.
      await pb.persistDraft()
    } catch {
      if (currentSceneEntry(adoption)) sceneAwaitingSave = adoption
      return false
    }
    return current() && !isAppliedSceneLink(q) && rememberSceneEntry(adoption)
  }

  async function applyDeepLink(q: Record<string, unknown>, stillCurrent: () => boolean = () => true, inputsCurrent = () => true): Promise<boolean> {
    const request = ++historyRequest
    if (disposed || !stillCurrent() || isAppliedSceneLink(q) || (!historyKey(q) && !contextKey(q))) return false
    // A missing source cannot adopt its partial character/style hints or
    // replace an unrelated draft, whether or not the URL requested a draw.
    if (isSceneLink(q) && !pb.scenes.some(scene => scene.id === q.scene)) return false
    const query = { ...q }, entry = entryKey()
    const isCurrent = () => !disposed && request === historyRequest && entry === entryKey() && stillCurrent()
    const linkedCharacter = typeof query.cast === 'string' && typeof query.scenario === 'string' ? query.cast : query.popular
    if (typeof linkedCharacter === 'string') {
      try { await pb.loadPopularCharacter(linkedCharacter) }
      catch (error) {
        if (isCurrent()) {
          failedQuery = query
          deepLinkError.value = tComposablesPrompt('pdlLinkedSceneFailed', { reason: error instanceof Error ? error.message : tComposablesPrompt('pdlSceneDataReadFailed') })
        }
        return false
      }
    }
    if (!isCurrent()) return false
    // A retry may wait on disk/network while the current draft remains editable.
    // Check before committing; its own synchronous scene writes are then allowed.
    if (!inputsCurrent()) {
      failedQuery = query
      deepLinkError.value = tComposablesPrompt('pdlInputsChangedScene')
      return false
    }
    try {
      const result = await applyPromptDeepLink(query, deps, isCurrent, inputsCurrent)
      if (!isCurrent()) return false
      clearFailure()
      if (result.historyApplied) lastHistoryLink = historyKey(query)
      if (result.handled && !historyKey(query)) lastContextLink = contextKey(query)
      // Capture successful adoption here, not after optional startup reads.
      // The user may detach or replace the scene before the editor can save.
      const receipt = result.handled && pb.sceneId === query.scene ? sceneOwnerKey(query) : ''
      if (receipt) sceneAdoption = { receipt, entry, position: deps.router.options.history.state.position }
      return result.handled
    } catch (error) {
      if (isCurrent()) {
        failedQuery = query
        deepLinkError.value = error instanceof Error ? error.message : tComposablesPrompt('pdlArtworkReadFailed')
      }
      return false
    }
  }

  async function retryDeepLink() {
    if (!failedQuery || retryingDeepLink.value || deps.generationBusy.value) return
    if (!deps.draftRecovery.initialized) { pb.flash(tComposablesPrompt('pdlDraftStillRestoring')); return }
    const query = failedQuery, entry = entryKey(), request = historyRequest
    const current = () => !disposed && entry === entryKey() && request === historyRequest && !deps.generationBusy.value
    let edited = false
    const revision = deps.getSettingsRevision()
    const stop = watch(() => JSON.stringify({ ...pb.snapshotDraft(), updatedAt: undefined, size: deps.sdSize.value }),
      () => { edited = true }, { flush: 'sync' })
    retryingDeepLink.value = true
    try {
      const confirmed = await confirmAction({
        title: tComposablesPrompt('pdlReloadSceneTitle'),
        message: tComposablesPrompt('pdlReloadSceneMsg'),
        confirmLabel: tComposablesPrompt('pdlReloadSceneConfirm'), cancelLabel: tComposablesPrompt('pdlKeepCurrentDraft'),
      })
      if (!confirmed || !current()) return
      const inputsCurrent = () => !edited && revision === deps.getSettingsRevision()
      if (!inputsCurrent()) { deepLinkError.value = tComposablesPrompt('pdlInputsChangedNow'); return }
      // applyDeepLink takes ownership of the request; keep only entry/busy checks here.
      const active = () => entry === entryKey() && !deps.generationBusy.value
      if (await applyDeepLink(query, active, inputsCurrent)) await confirmAppliedSceneLink(query, active)
    } finally { stop(); retryingDeepLink.value = false }
  }

  /** URL 场景参数与当前选中不一致时才需要重放深链（避免覆盖用户手动编辑的状态）。 */
  function deepLinkNeeded(q: Record<string, unknown>): boolean {
    if (isAppliedSceneLink(q)) return false
    const history = historyKey(q)
    if (history) return history !== lastHistoryLink
    lastHistoryLink = ''
    const context = contextKey(q)
    if (!context) {
      lastContextLink = ''
      return false
    }
    if (typeof q.popular === 'string') {
      const blueprint = typeof q.blueprint === 'string' && q.blueprint ? q.blueprint : null
      if (pb.subject.kind !== 'popular'
        || pb.subject.characterId !== q.popular
        || pb.subject.blueprintId !== blueprint) return true
    }
    if (typeof q.scene === 'string' && pb.sceneId !== q.scene) return true
    if (isCharKey(q.char) && pb.char !== q.char) return true
    if (typeof q.mood === 'string' && COLOR_MOODS.some(m => m.id === q.mood) && pb.colorMood !== q.mood) return true
    if (typeof q.artists === 'string') {
      const requested = normalizeArtistStyleIds(q.artists.split(','))
      if (requested.length && JSON.stringify(requested) !== JSON.stringify(pb.artistStyleIds)) return true
    }
    return context !== lastContextLink
  }

  return { applyDeepLink, deepLinkNeeded, deepLinkError, retryingDeepLink, retryDeepLink, hasFailedDeepLink, isSceneLink, isAppliedSceneLink, confirmAppliedSceneLink }
}
