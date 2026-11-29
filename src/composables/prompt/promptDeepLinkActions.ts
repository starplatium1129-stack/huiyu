import { isCharKey } from '@/composables/scene/directorOptions'
import { normalizeArtistStyleIds } from '@/config/artistStyles'
import { COLOR_MOODS } from '@/config/promptConstants'
import type { ScenarioCharacter } from '@/config/scenarios'
import { findBlueprint as findPopularBlueprint, findCharacter as findPopularCharacter } from '@/utils/popularContent'
import type { PromptDeepLinkDeps } from './usePromptDeepLink'
import { scenarioCastPrompt } from '@/utils/scenarioCasting'
import { watch } from 'vue'
import type { ArtworkRecord } from '@/types/artwork'

/** Applies explicit URL actions; the mounted owner retains request and disposal state. */
export async function applyPromptDeepLink(q: Record<string, unknown>, deps: PromptDeepLinkDeps, isCurrent: () => boolean, inputsCurrent: () => boolean) {
  if (typeof q.companionDraft === 'string') {
    const { applyCompanionDraft } = await import('./companionDraftActions')
    if (isCurrent()) await applyCompanionDraft(q.companionDraft, deps, isCurrent)
    return { handled: true, historyApplied: false }
  }
  const { pb, sdSize, patchAnimaState, showAllBlueprints } = deps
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
    if (edited || !inputsCurrent()) throw new Error('读取期间当前输入已改变，作品配方尚未载入。请确认当前草稿后重试。')
    if (!historyEntry) throw new Error('这条作品已不在作品册，请重新选择作品。')
  }
  let handled = false, historyApplied = false
  const scenarioId = typeof q.scenario === 'string' ? q.scenario : ''
  if (scenarioId) {
    const { findScenario, SCENARIO_RES_MAP } = await import('@/config/scenarios')
    if (!isCurrent()) return { handled: false, historyApplied: false }
    // 剧本模式分幕 → 导演台：选中幕的语义词条落成手动词条，
    // 质量行不搬（质量前缀由模型 profile 决定，剧本里的六连质量词
    // 正是 WAI 作者建议避免的堆叠写法）。
    const scenario = findScenario(scenarioId)
    const act = typeof q.act === 'string' ? scenario?.acts.find(act => act.n === q.act) : scenario?.acts[0]
    if (scenario && act) {
      const cast = typeof q.cast === 'string' ? pb.popularCharacters.find(character => character.id === q.cast) : undefined
      const outfit = cast?.outfits.find(outfit => typeof q.outfit === 'string' ? outfit.id === q.outfit : outfit.default) || (typeof q.outfit === 'string' ? undefined : cast?.outfits[0])
      if (typeof q.cast === 'string' && (!cast || !outfit)) { pb.flash('故事角色或衣装不可用，当前草稿已保留'); return { handled: false, historyApplied: false } }
      if (pb.isPopular && !cast) deps.selectPopularSource('studio')
      pb.clearScene()
      const char: ScenarioCharacter = q.char === 'nene' || q.char === 'natsume' ? q.char : 'nene'
      if (cast && outfit) { deps.selectPopularSource('popular'); pb.setPopularSubject(cast.id, outfit.id, null, { outfitExplicit: true }); deps.applyRecommendedEngine(cast) }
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
      pb.flash(`已载入剧本《${scenario.name}》第 ${act.n} 幕 ${act.title}，可调整后生成`)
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
      if (!outfit) { pb.flash('所选衣装已更新，请重新选择；当前草稿已保留'); return { handled: false, historyApplied: false } }
      deps.selectPopularSource('popular')
      pb.setPopularSubject(target.id, outfit.id, blueprintId, { outfitExplicit: typeof q.outfit === 'string' })
      patchAnimaState({ modelId: target.recommendedEngine })
      deps.applyRecommendedEngine(target)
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
    pb.setStory('用一张画面来讲今天想画的故事')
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
      pb.flash('已载入画师风格配方，可直接绘制或微调权重')
      handled = true
    }
  }
  return { handled, historyApplied }
}
