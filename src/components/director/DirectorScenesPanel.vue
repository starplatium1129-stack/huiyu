<template>
  <div v-content-motion:fade="pb.isPopular" class="panel step-panel" id="stepScene">
    <template v-if="pb.isPopular">
      <!-- Blueprint 是内部数据结构的名字，不该出现在用户看得见的标题上 -->
      <div class="panel-title scene-panel-head"><span>{{ panelText('suggest') }}</span><span v-if="pb.popularBlueprintReady && !pb.popularBlueprintLoading" class="scene-count-badge">{{ popularBlueprintPool.length }}</span></div>
      <PopularBlueprintPicker
        :pool="popularBlueprintPool"
        :categories="blueprintCategories"
        :recommended="recommendedBlueprints"
        :filtered="filteredPopularBlueprints"
        :category="popularCategory"
        :show-all="showAllBlueprints"
        :data-ready="pb.popularBlueprintReady"
        :loading="pb.popularBlueprintLoading"
        :error="pb.popularBlueprintError"
        :selected-blueprint-id="pb.subject.kind === 'popular' ? pb.subject.blueprintId ?? '' : ''"
        :outfit-names="popularOutfitNames"
        @update:category="$emit('update:popularCategory', $event)"
        @update:show-all="$emit('update:showAllBlueprints', $event)"
        @select="$emit('selectBlueprint', $event)"
        @rotate="$emit('rotateBlueprintSet')"
        @toggle="$emit('toggleBlueprintList')"
        @retry="retryBlueprints"
      />
    </template>
    <template v-else>
      <div class="scene-scope studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="panelText('scope')">
        <AnimatedSelection />
        <button type="button"
          :aria-pressed="sceneCollection === 'core'"
          @click="$emit('update:sceneCollection', 'core')">{{ panelText('characterCore', { value1: pb.dataReady ? personaCoreCount : '—' }) }}</button>
        <button type="button"
          :aria-pressed="sceneCollection === 'curated'"
          @click="$emit('update:sceneCollection', 'curated')">{{ panelText('curated', { value1: pb.dataReady ? curatedCount : '—' }) }}</button>
        <button type="button"
          :aria-pressed="sceneCollection === 'all'"
          @click="$emit('update:sceneCollection', 'all')">{{ panelText('fullLibrary') }}</button>
      </div>
      <StudioSearch v-model="pb.sceneSearch" class="scene-search-wrap" :label="panelText('search')" :placeholder="panelText('searchHint')" />
      <div class="scene-filter-summary">
        <span class="scene-result-count" role="status" aria-live="polite">
          {{ pb.dataLoading ? panelText('loading') : pb.dataError ? panelText('readFailed') : pb.dataReady ? panelText('sceneCount', { count: availableScenes.length }) : panelText('notRead') }}
        </span>
        <button class="btn btn-quiet btn-sm" type="button" @click="pb.sceneSearch = ''; pb.sceneTheme = 'all'">{{ panelText('resetFilters') }}</button>
      </div>
      <details class="scene-theme-filter">
        <StudioDisclosureSummary>{{ panelText('theme', { currentThemeLabel }) }}</StudioDisclosureSummary>
        <div data-disclosure-content>
          <div class="scene-cats studio-segments studio-segments--compact" role="group" :aria-label="panelText('themeGroup')">
            <AnimatedSelection />
            <button v-for="t in SCENE_THEMES" :key="t.id"
              class="scene-cat-btn" type="button"
              :aria-pressed="pb.sceneTheme === t.id"
              @click="pb.sceneTheme = t.id"><ArchiveIcon :name="t.iconName" /> {{ t.label }}</button>
          </div>
        </div>
      </details>
      <div ref="results" v-content-motion:right="pb.dataReady ? `${sceneCollection}:${pb.sceneTheme}` : false" class="scene-list" role="region" :aria-label="panelText('studioScenes')" tabindex="-1" :aria-busy="pb.dataLoading">
        <ArchiveStatePanel v-if="pb.dataError" compact kind="error" :title="panelText('loadFailed')" :message="pb.dataError">
          <button class="btn btn-ghost btn-sm" type="button" :disabled="pb.dataLoading" :aria-busy="pb.dataLoading" @click="retryData">{{ pb.dataLoading ? panelText('retrying') : panelText('reload') }}</button>
        </ArchiveStatePanel>
        <div v-else-if="!pb.dataReady" class="scene-loading" role="status">{{ pb.dataLoading ? panelText('loadingLibrary') : panelText('notReady') }}</div>
        <div v-else-if="!availableScenes.length" class="scene-empty" role="status">{{ panelText('noMatches') }}</div>
        <button v-for="scene in visibleScenes" :key="scene.id"
          class="scene-card"
          :class="{ 'is-mature': isAdultScene(scene) }"
          data-control-motion
          :aria-pressed="pb.sceneId === scene.id"
          type="button"
          @click="$emit('selectScene', scene)">
          <span class="scene-card-thumb" aria-hidden="true">
            <img
              v-if="!failedThumbs.has(scene.id)"
              :src="sceneThumbSrc(scene.id)"
              :crossorigin="runtimeResourceCors()"
              alt=""
              width="56"
              height="72"
              loading="lazy"
              decoding="async"
              @error="failedThumbs.add(scene.id)"
            />
            <SensitivePreviewVeil
              v-if="isAdultScene(scene) && !failedThumbs.has(scene.id)"
              :src="sceneThumbSrc(scene.id)"
              :crossorigin="runtimeResourceCors()"
            />
            <span v-if="failedThumbs.has(scene.id)" class="scene-card-thumb-fallback">
              <ArchiveIcon name="scene" />
            </span>
          </span>
          <span class="scene-card-body">
            <span class="scene-card-title">
              <ArchiveIcon v-if="pb.sceneId === scene.id" name="success" class="scene-selection-check" />
              <span class="scene-card-name">{{ localizeSceneTitle(scene.id, scene.title) }}</span>
            </span>
            <span v-if="scene.story" class="scene-card-story">{{ localizeCoreSceneDetail(scene.id)?.story || scene.story }}</span>
            <span class="scene-card-meta">
              <span v-if="personaCoreIds.has(scene.id)" class="scene-core-mark">{{ panelText('core') }}</span>
              <span v-if="scene.category" class="scene-cat-tag">{{ localizeSceneCategory(scene.category) }}</span>
              <span v-if="scene.rating && scene.rating !== 'All'" class="scene-rating-tag">{{ scene.rating }}</span>
            </span>
          </span>
        </button>
        <button v-if="availableScenes.length > sceneLimit" class="btn btn-ghost scene-more"
          type="button" @click="$emit('update:sceneLimit', sceneLimit + 20)">
          {{ panelText('loadMore', { value1: availableScenes.length - sceneLimit }) }}
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { drawingScenePanelsText as panelText } from '@/i18n/drawingScenePanels'
import { computed, reactive, ref } from 'vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '@/platform/runtimeUrl'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import SensitivePreviewVeil from '@/components/visual/SensitivePreviewVeil.vue'
import { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { SCENE_THEMES } from '@/config/promptConstants'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import PopularBlueprintPicker from '@/components/popular/PopularBlueprintPicker.vue'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import { localizeCoreSceneDetail, localizeOutfitName, localizeSceneCategory, localizeSceneTitle } from '@/i18n/dataDisplay'
import type { Scene } from '@/stores/promptBuilderStore'
import type { SceneBlueprint } from '@/utils/popularContent'

const pb = usePromptBuilderStore()
const results = ref<HTMLElement | null>(null)
const { entryFor, thumbUrl } = useShowcaseAssets()
const failedThumbs = reactive(new Set<string>())
function sceneThumbSrc(id: string): string {
  return resolveRuntimeUrl(thumbUrl(id) || `/scene-showcase/thumbs/${encodeURIComponent(id)}.jpg`)
}
function isAdultScene(scene: Scene): boolean {
  return scene.rating === 'R18' || entryFor(scene.id)?.rating === 'R18'
}
const currentThemeLabel = computed(() => SCENE_THEMES.find(theme => theme.id === pb.sceneTheme)?.label ?? panelText('all'))
const popularOutfitNames = computed<Record<string, string>>(() => {
  const subject = pb.subject
  if (subject.kind !== 'popular') return {}
  const character = pb.popularCharacters.find(item => item.id === subject.characterId)
  if (!character) return {}
  return Object.fromEntries(character.outfits.map(outfit => [outfit.id, localizeOutfitName(character.id, outfit.id, outfit.name)]))
})
function retryBlueprints() {
  if (pb.subject.kind === 'popular') void pb.loadPopularCharacter(pb.subject.characterId).catch(() => {})
}
function retryData() {
  if (pb.dataLoading) return
  results.value?.focus({ preventScroll: true })
  emit('retry')
}

defineProps<{
  popularBlueprintPool: SceneBlueprint[]
  blueprintCategories: string[]
  recommendedBlueprints: SceneBlueprint[]
  filteredPopularBlueprints: SceneBlueprint[]
  popularCategory: string
  showAllBlueprints: boolean
  availableScenes: Scene[]
  visibleScenes: Scene[]
  sceneCollection: 'core' | 'curated' | 'all'
  personaCoreCount: number
  curatedCount: number
  personaCoreIds: Set<string>
  sceneLimit: number
}>()

const emit = defineEmits<{
  retry: []
  'update:popularCategory': [value: string]
  'update:showAllBlueprints': [value: boolean]
  selectBlueprint: [blueprint: SceneBlueprint]
  rotateBlueprintSet: []
  toggleBlueprintList: []
  'update:sceneCollection': [value: 'core' | 'curated' | 'all']
  selectScene: [scene: Scene]
  'update:sceneLimit': [value: number]
}>()
</script>

<style>
/* Scene browsing owns its layout; Studio controls own their geometry and feedback. */
.pb #stepScene .scene-scope { flex-wrap:wrap; min-width:0; margin-bottom:var(--s-2); }
.pb #stepScene .scene-search-wrap { min-width:0; margin-bottom:var(--s-2); }
.pb .scene-filter-summary { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:var(--s-2); margin-bottom:var(--s-2); }
.pb .scene-result-count { color:var(--text-secondary); font-size:var(--fs-label-sm); }
.pb .scene-theme-filter { min-width:0; margin-bottom:var(--s-2); }
.pb .scene-theme-filter > summary { min-height:var(--control-height-sm); padding:var(--s-1) 0; color:var(--text-secondary); font:500 var(--fs-label)/var(--lh-label) var(--font-sans); cursor:pointer; }
.pb .scene-theme-filter > summary:hover { color:var(--text-primary); }
.pb .scene-theme-filter > summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.pb #stepScene .scene-cats { flex-wrap:wrap; min-width:0; }
.pb .scene-cat-btn .archive-icon { flex:none; width:16px; height:16px; }
.pb .scene-list { display:flex; flex-direction:column; gap:var(--s-2); padding:var(--s-1); }
.pb button.scene-card { position:relative; display:grid; grid-template-columns:56px minmax(0,1fr); align-items:start; flex-shrink:0; gap:var(--s-3); width:100%; min-width:0; min-height:0; padding:var(--s-2) var(--s-3); overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-lg); background:var(--bg-surface); color:var(--text-primary); text-align:left; font:400 var(--fs-label)/var(--lh-body) var(--font-sans); cursor:pointer; transition:transform var(--motion-hover) var(--ease-out); }
.pb button.scene-card[aria-pressed='true'] { border-color:var(--border-strong); background:var(--bg-elevated); box-shadow:var(--shadow-sm); }
.pb button.scene-card:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.pb .scene-card-thumb { position:relative; display:block; width:56px; height:72px; flex:none; overflow:hidden; border:1px solid var(--border-soft); border-radius:var(--r-sm); background:linear-gradient(155deg, color-mix(in srgb, var(--character-accent, var(--accent)) 14%, var(--bg-elevated)), var(--bg-base)); }
.pb .scene-card-thumb > img { display:block; width:100%; height:100%; object-fit:cover; object-position:center 18%; }
.pb .scene-card-thumb-fallback { display:grid; place-items:center; width:100%; height:100%; color:var(--text-muted); }
.pb .scene-card-thumb-fallback .archive-icon { width:18px; height:18px; }
.pb button.scene-card.is-mature:hover .sensitive-preview-veil,
.pb button.scene-card.is-mature:focus-within .sensitive-preview-veil { opacity:0; }
.pb .scene-card-body { display:flex; flex-direction:column; gap:var(--s-1); min-width:0; }
.pb .scene-card-title { min-width:0; padding-inline-end:var(--s-5); color:var(--text-primary); font:600 var(--fs-body)/var(--lh-label) var(--font-sans); }
.pb .scene-card-name { overflow-wrap:anywhere; }
.pb .scene-selection-check { position:absolute; inset-block-start:var(--s-3); inset-inline-end:var(--s-3); width:16px; height:16px; color:var(--text-primary); pointer-events:none; }
.pb .scene-card-story { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; color:var(--text-secondary); font-size:var(--fs-label-sm); line-height:var(--lh-body); }
.pb .scene-card-meta { display:flex; flex-wrap:wrap; gap:var(--s-1); margin-top:2px; }
.pb .scene-card-meta > span { padding:2px var(--s-2); border:1px solid var(--border-soft); border-radius:var(--r-sm); font-size:var(--fs-label-xs); line-height:var(--lh-label); }
.pb .scene-core-mark { color:var(--accent); background:var(--accent-soft); font-weight:600; }
.pb .scene-cat-tag { color:var(--text-secondary); background:var(--bg-base); }
.pb .scene-panel-head { display:inline-flex; align-items:center; gap:var(--s-2); }
.pb .scene-count-badge {
  display:inline-flex; align-items:center; justify-content:center; min-width:20px; height:20px; padding:0 var(--s-2);
  border:1px solid var(--border-soft); border-radius:var(--r-pill); background:var(--bg-elevated);
  color:var(--text-secondary); font:600 var(--fs-mono-xs)/1 var(--font-mono); font-variant-numeric:tabular-nums;
}
@media (hover:hover) and (pointer:fine) { .pb button.scene-card:hover:not(:focus-visible) { transform:translateY(-2px); border-color:var(--border-strong); box-shadow:var(--shadow-sm); } }
@media (prefers-reduced-motion:reduce) { :root:not([data-motion='full']) .pb button.scene-card { transition:none; transform:none; } }
:root:is([data-motion='reduce'],[data-motion='reduced']) .pb button.scene-card { transition:none; transform:none; }
@media (forced-colors:active) { .pb button.scene-card[aria-pressed='true'] { border-color:Highlight; outline:2px solid Highlight; outline-offset:-3px; } }
</style>
