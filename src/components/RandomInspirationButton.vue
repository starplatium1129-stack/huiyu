<template>
  <div class="random-inspiration" role="group" :aria-label="t('randomGroupAria')">
    <button class="btn btn-ghost btn-sm random-roll" type="button" :disabled="disabled"
      :aria-label="t('randomRollAria')" @click="roll()">
      <ArchiveIcon name="dice" />{{ t('randomRollLabel') }}
    </button>
    <StudioPopover v-model:open="menuOpen" :label="t('randomSettingsLabel')" content-class="random-popover" prioritize-position>
      <template #trigger>
        <button class="btn btn-quiet btn-icon btn-sm random-menu-trigger" type="button" :disabled="disabled" :aria-label="t('randomSettingsLabel')">
          <StudioToggleIcon :active="menuOpen" />
        </button>
      </template>
      <header class="random-popover-heading">
        <h3>{{ t('randomSettingsLabel') }}</h3>
        <button type="button" class="btn btn-quiet btn-icon" :aria-label="t('randomCloseSettingsAria')" @click="menuOpen = false"><ArchiveIcon name="close" /></button>
      </header>
      <div ref="body" class="random-popover-body">
        <ToggleSwitch v-model="includeArtists" :disabled="disabled">{{ t('randomIncludeArtists') }}</ToggleSwitch>
        <label class="random-seed">{{ t('randomSeedLabel') }}
          <input v-model="seedText" class="input" type="text" inputmode="numeric" :disabled="disabled" :placeholder="t('randomSeedPlaceholder')" />
        </label>
        <button class="btn btn-ghost" type="button" :disabled="disabled" @click="onRoll"><ArchiveIcon name="dice" />{{ seedText.trim() ? t('randomRollBySeed') : t('randomRollAgain') }}</button>
        <button class="btn btn-ghost" type="button" :disabled="disabled" @click="previewCandidates">{{ t('randomPreviewThree') }}</button>
        <ol v-if="candidates.length" v-content-motion="candidates" class="random-candidates" :aria-label="t('randomCandidatesAria')">
          <li v-for="(candidate, index) in candidates" :key="candidate.recipe.seed" class="random-candidate">
            <div class="random-candidate-heading"><h4>{{ t('randomCandidateTitle', { index: index + 1 }) }}</h4><small>{{ t('randomCandidateSeed', { seed: candidate.recipe.seed }) }}</small></div>
            <p>{{ candidate.draw.manualTags.join(' · ') || t('randomCandidateFallback') }}</p>
            <small v-if="candidate.draw.kept.length">{{ t('randomCandidateKept', { kept: candidate.draw.kept.join(t('randomListSeparator')) }) }}</small>
            <button class="btn btn-ghost" type="button" :disabled="disabled" @click="applyCandidate(index)">{{ t('randomApplyCandidate', { index: index + 1 }) }}</button>
          </li>
        </ol>
        <button v-if="pb.randomVariation?.generated" class="btn btn-quiet" type="button" :disabled="disabled" @click="clearInspiration">{{ t('randomClearOnly') }}</button>
        <button v-if="lastRecipe" class="btn btn-ghost" type="button" @click="exportRecipe">{{ t('randomExportRecipe') }}</button>
      </div>
      <footer class="random-popover-footer">
        <button class="btn btn-quiet" type="button" :disabled="disabled || !hasUndo" @click="onUndo">{{ t('randomUndo') }}</button>
      </footer>
    </StudioPopover>
  </div>
</template>

<script lang="ts">
import { drawingPanelsText as t } from '@/i18n/drawingPanels'
import {
  randomVariationContext, randomVariationSource, type RandomSceneContext,
} from '@/utils/randomVariationContext'
import { ref, watch, computed } from 'vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { type RandomInspirationOptions, randomCandidates, type RandomRecipe } from '@/utils/randomPromptAssembler'
import { defaultOutfit, findCharacter, findOutfit } from '@/utils/popularContent.ts'
import { sceneSupportsCharacter } from '@/utils/promptPolicy'
import { sceneShot, sceneLighting, sceneComposition, sceneColorMood } from '@/utils/sceneInference'
import { inferBlueprintDecisions } from '@/utils/popularScenePresentation'
import { downloadBlob } from '@/utils/artworkDownload'
import { supplementalReferenceCaption } from '@/utils/promptBuilderPersistence'

/**
 * 随机灵感桥接层（2026-08-29，见 docs/guides/engineering/random-prompt-assembler-design.md）。
 *
 * 职责：读 store 已加载数据（tags / loraMeta 官方服装 / popular 角色词条）→
 * 调纯函数采样器 randomPromptPlan → 写回 store 各风格层字段 → 维护撤销快照。
 *
 * 2026-08-29 扩展：热门角色（popular）模式开放随机灵感。身份排除集 =
 * 当前角色 identityTokens + exactTokens；服装来源由独立选项控制，采样结果写回 selections/manualTags/artistStyleIds，
 * 与 studio 模式共用同一套撤销快照。
 *
 * 不新增任何门控/开关：Mature 池无独立开关（本地直连本就放行）；
 * 画师默认不注入（includeArtists 由组件开关控制，默认 false）。
 */

function useRandomInspiration(mossNegative: () => string | undefined, onApplied?: () => void) {
  const pb = usePromptBuilderStore()

  /** 「随机画师」开关（默认关闭：不加画师 tag，保留角色原生画风）。 */
  const includeArtists = ref(false)
  const candidates = ref<ReturnType<typeof randomCandidates>>([])
  const lastRecipe = ref<RandomRecipe | null>(null)
  let snapshotRecipe: RandomRecipe | null = null
  let candidateContext = ''
  const contextKey = () => JSON.stringify([pb.char, pb.sceneId, pb.subject, pb.projectId, pb.outfitOverride, pb.cast, mossNegative() !== undefined])

  function clearCandidates() {
    candidates.value = []
    candidateContext = ''
  }

  /** 撤销快照：仅保留最近一组（掷之前的状态）。 */
  const lastSnapshot = ref<ReturnType<typeof pb.snapshotStyleLayers> | null>(null)

  let applying = false

  // Previews and exported recipes describe the state they were created for.
  // Manual edits must not be overwritten by a now-stale preview.
  watch(
    () => (candidates.value.length || lastRecipe.value) ? JSON.stringify(pb.snapshotStyleLayers()) : null,
    (current, previous) => {
      if (!current || !previous || current === previous || applying) return
      clearCandidates()
      // Never let Undo resurrect a cleared roll or overwrite later hand edits.
      lastSnapshot.value = null
      snapshotRecipe = null
      lastRecipe.value = null
    },
    { flush: 'sync' },
  )

  // Scalar changes must not traverse every catalog to invalidate a preview.
  watch([includeArtists, () => pb.dataReady], clearCandidates, { flush: 'sync' })
  const activeNegative = () => mossNegative() ?? pb.sdParams.negativeCustom
  watch([activeNegative, () => pb.visualDescription], clearCandidates, { flush: 'sync' })
  // Editors publish new catalog snapshots. Only subscribe to them while a preview exists.
  watch(() => candidates.value.length
    ? [pb.tags, pb.scenes, pb.sceneBlueprints, pb.loraMeta, pb.popularCharacters]
    : null, (current, previous) => {
    if (current && previous && current.some((rows, i) => rows !== previous[i])) clearCandidates()
  }, { flush: 'sync' })

  watch(contextKey, () => {
    lastSnapshot.value = null
    clearCandidates()
    lastRecipe.value = null
    snapshotRecipe = null
  }, { flush: 'sync' })

  /** 自 store 已加载数据提取官方服装（loras.json outfit_guidance，V18 WD14 为事实源）。 */
  function officialOutfitsFor(char: string): Record<string, string[]> {
    const result: Record<string, string[]> = {}
    for (const meta of pb.loraMeta) {
      const name = String(meta.name || meta.id || '').toLowerCase()
      if (!name.includes(char)) continue
      const guidance = meta.outfit_guidance as unknown
      if (!guidance || typeof guidance !== 'object' || Array.isArray(guidance)) continue
      for (const [key, tokens] of Object.entries(guidance as Record<string, unknown>)) {
        if (Array.isArray(tokens) && tokens.length) {
          result[key] = tokens.filter((token): token is string => typeof token === 'string')
        }
      }
      if (Object.keys(result).length) break
    }
    return result
  }

  /** Stable identity anchors; explicit outfit choices are protected separately. */
  function popularIdentityExclude(): Set<string> | null {
    const subject = pb.subject
    if (subject.kind !== 'popular') return null
    const character = findCharacter(pb.popularCharacters, subject.characterId)
    if (!character) return null
    return new Set<string>([
      ...character.identityTokens,
      ...(character.exactTokens || []),
    ])
  }

  /** 掷一次随机灵感：快照当前状态 → 采样 → 写回 store。 */
  function prepareCandidates(count = 1, seed = Math.floor(Math.random() * 4294967296)): boolean {
    clearCandidates()
    if (!pb.dataReady || !pb.tags.length) {
      pb.flash(t('randomNeedDataReady'), 2500, 'warning')
      return false
    }
    const identityExclude = pb.isPopular ? popularIdentityExclude() : null
    if (pb.isPopular && !identityExclude) {
      pb.flash(t('randomPopularMissing'), 2500, 'warning')
      return false
    }
    let scene: RandomSceneContext | undefined
    const negative = [activeNegative() || '']
    const canChangeOutfit = !pb.outfitOverride && !pb.castLead?.outfitExplicit && pb.cast.length < 2
    let allowClothing = canChangeOutfit
    let outfits = officialOutfitsFor(pb.char)
    if (pb.subject.kind === 'popular') {
      const character = findCharacter(pb.popularCharacters, pb.subject.characterId)!
      const selectedOutfit = findOutfit(character, pb.subject.outfitId)
      allowClothing &&= !pb.subject.outfitExplicit && (!selectedOutfit || selectedOutfit.id === defaultOutfit(character)?.id)
      outfits = Object.fromEntries(character.outfits.map(outfit => [outfit.id, outfit.tokens]))
      if (pb.subject.blueprintId) {
        const blueprintId = pb.subject.blueprintId
        const blueprint = pb.sceneBlueprints.find(item => item.id === blueprintId && (!item.characterId || item.characterId === character.id))
        if (!blueprint) { pb.flash(t('randomSceneNotReady'), 2500, 'warning'); return false }
        allowClothing = canChangeOutfit && !pb.subject.outfitExplicit && (!selectedOutfit || selectedOutfit.id === defaultOutfit(character)?.id || selectedOutfit.id === blueprint.outfitId)
        const decisions = inferBlueprintDecisions(blueprint)
        negative.push(...blueprint.negativeTokens)
        scene = { source: randomVariationSource(blueprint), prompt: blueprint.promptTokens.join(', '), prose: blueprint.promptProse,
          tags: blueprint.sceneTags, action: blueprint.action, time: blueprint.timeOfDay,
          otherProse: [blueprint.animaCaption !== blueprint.promptProse ? blueprint.animaCaption : '', blueprint.adult ? blueprint.nsfwProse : ''].filter(Boolean).join(' '),
          fixedTokens: blueprint.adult ? blueprint.nsfwTokens : [], rawLighting: blueprint.lighting, camera: blueprint.camera,
          shot: decisions.shot, lighting: decisions.lighting, composition: decisions.composition, colorMood: decisions.colorMood }
      }
    } else if (pb.sceneId) {
      const active = pb.activeScene
      if (!active || !sceneSupportsCharacter(active, pb.char)) { pb.flash(t('randomSceneUnsupported'), 2500, 'warning'); return false }
      negative.push(active.negative ?? '')
      scene = { source: randomVariationSource(active), prompt: active.prompt ?? '', prose: active.animaCaption ?? '', tags: active.tags ?? [],
        action: typeof active.action === 'string' ? active.action : '', time: active.timeOfDay ?? active.time ?? '',
        otherProse: active.promptProse !== active.animaCaption ? active.promptProse : '', rawLighting: active.lighting, camera: active.camera, weather: active.weather,
        shot: sceneShot(active), lighting: sceneLighting(active), composition: sceneComposition(active), colorMood: sceneColorMood(active) }
    }
    const referenceTags = pb.referenceInput?.tags
    const caption = mossNegative() !== undefined && pb.isUnbound ? supplementalReferenceCaption(pb.referenceInput, pb.visualDescription) : ''
    const shared = { context: randomVariationContext(pb), scene, rich: true, allowClothing, officialOutfits: outfits,
      ...pb.inspirationInputs(), includeArtists: includeArtists.value, tags: pb.tags,
      ...(referenceTags?.length ? { referenceTags: [...referenceTags] } : {}),
      visualDescription: [pb.visualDescription, caption].filter(Boolean).join('\n'), negative }
    const options: RandomInspirationOptions = identityExclude || pb.char === 'none'
      ? { ...shared, identityExclude: identityExclude ?? new Set<string>() }
      : { ...shared, char: pb.char }
    try { candidates.value = randomCandidates(options, seed, count) }
    catch (error) { pb.flash((error as Error).message, 2500, 'warning'); return false }
    candidateContext = contextKey()
    return true
  }

  function applyCandidate(index: number): boolean {
    const candidate = candidates.value[index]
    if (!pb.dataReady || !candidate || candidateContext !== contextKey()) return false
    const { draw, recipe } = candidate
    // A second click must not replace the original undo snapshot with itself.
    if (lastRecipe.value === recipe) return true

    lastSnapshot.value = pb.snapshotStyleLayers()
    snapshotRecipe = lastRecipe.value
    applying = true
    try {
      pb.applyInspiration(draw)
    } finally {
      applying = false
    }
    lastRecipe.value = recipe

    onApplied?.()
    pb.flash(draw.kept.length ? t('randomAppliedKept', { kept: draw.kept.join(t('randomListSeparator')) }) : t('randomAppliedFree'), 4000, 'info')
    return true
  }

  function roll(seed?: number): boolean { return prepareCandidates(1, seed) && applyCandidate(0) }
  function exportRecipe() {
    if (!lastRecipe.value) return
    downloadBlob(new Blob([JSON.stringify(lastRecipe.value, null, 2)], { type: 'application/json' }), `huiyu-inspiration-${lastRecipe.value.seed}.json`)
  }

  /** 撤销上一组（回到掷之前的状态）。 */
  function undo(): boolean {
    if (!lastSnapshot.value) return false
    applying = true
    try {
      pb.restoreStyleLayers(lastSnapshot.value)
    } finally {
      applying = false
    }
    lastSnapshot.value = null
    lastRecipe.value = snapshotRecipe
    snapshotRecipe = null
    clearCandidates()
    pb.flash(t('randomUndone'), 2000, 'info')
    return true
  }

  return { includeArtists, roll, undo, hasUndo: lastSnapshot, candidates, lastRecipe, prepareCandidates, applyCandidate, exportRecipe }
}
</script>

<script setup lang="ts">
import StudioPopover from '@/components/ui/StudioPopover.vue'
import StudioToggleIcon from '@/components/ui/StudioToggleIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import { useResizeObserver } from '@vueuse/core'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'

const props = defineProps<{ blocked?: boolean; mossNegative?: string }>()
const emit = defineEmits<{ applied: [] }>()

const pb = usePromptBuilderStore()
const { includeArtists, roll, undo, hasUndo, candidates, lastRecipe, prepareCandidates, applyCandidate, exportRecipe } = useRandomInspiration(() => props.mossNegative, () => emit('applied'))
const menuOpen = ref(false)
const body = ref<HTMLElement | null>(null)
useResizeObserver(body, () => {
  const active = document.activeElement
  if (menuOpen.value && active instanceof HTMLElement && body.value?.contains(active)) {
    active.scrollIntoView({ block:'nearest', inline:'nearest', behavior:'instant' })
  }
}, { box:'border-box' })
const seedText = ref('')
const disabled = computed(() => props.blocked || !pb.dataReady)
function previewCandidates() { prepareCandidates(3, seedText.value.trim() ? Number(seedText.value) : undefined) }
function onRoll() {
  menuOpen.value = false
  roll(seedText.value.trim() ? Number(seedText.value) : undefined)
}
function clearInspiration() {
  if (!pb.randomVariation?.generated) return
  menuOpen.value = false
  pb.clearRandomVariation()
  pb.flash(t('randomCleared'))
}
function onUndo() {
  menuOpen.value = false
  undo()
}
</script>

<style scoped>
.random-inspiration { display:inline-flex; align-items:center; gap:var(--s-1); min-width:0; }
.random-popover-heading { display:flex; align-items:center; justify-content:space-between; gap:var(--s-3); padding:var(--s-3) var(--s-4); border-bottom:1px solid var(--border-soft); }
.random-popover-heading h3 { margin:0; color:var(--text-primary); font:600 var(--fs-title-sm)/var(--lh-tight) var(--font-sans); overflow-wrap:anywhere; }
.random-popover-heading > button { flex:none; }
.random-popover-body { display:grid; grid-auto-rows:max-content; align-content:start; gap:var(--s-4); min-width:0; min-height:0; padding:var(--s-4); overflow:auto; overscroll-behavior:contain; scroll-padding-block:var(--s-3); }
.random-popover-body > .btn { width:100%; }
.random-seed { display:grid; gap:var(--s-2); min-width:0; color:var(--text-secondary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.random-candidates { display:grid; gap:var(--s-3); min-width:0; margin:0; padding:0; list-style:none; }
.random-candidate { display:grid; gap:var(--s-3); min-width:0; padding:var(--s-3); border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-base); }
.random-candidate-heading { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:var(--s-1) var(--s-3); }
.random-candidate h4 { margin:0; color:var(--text-primary); font:600 var(--fs-label)/var(--lh-label) var(--font-sans); }
.random-candidate small { color:var(--text-secondary); font:400 var(--fs-label-xs)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
.random-candidate p { margin:0; color:var(--text-primary); font:400 var(--fs-body)/var(--lh-body) var(--font-sans); overflow-wrap:anywhere; }
.random-popover-footer { padding:var(--s-3) var(--s-4); border-top:1px solid var(--border-soft); }
.random-popover-footer .btn { width:100%; }
@media (pointer:coarse) {
  .random-roll,.random-menu-trigger { min-block-size:44px; min-inline-size:44px; }
}
</style>

<style>
/* The portalled surface owns the viewport bound; only its body scrolls. */
.studio-popover.random-popover { display:grid; grid-template-rows:auto minmax(0,1fr) auto; width:min(440px,calc(100vw - 32px)); max-height:min(640px,var(--reka-popover-content-available-height,calc(100dvh - 32px))); padding:0; overflow:hidden; background:var(--bg-surface); }
</style>
