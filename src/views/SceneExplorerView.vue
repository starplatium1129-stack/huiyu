<template>
  <article class="page scene-discovery" :style="companionThemeStyle" @click.capture="storyDialog?.capture($event)" @pointerenter.capture="prewarmStory" @focusin="prewarmStory">
    <section class="scene-atlas" data-route-arrive :data-companion="companionId" aria-labelledby="sceneAtlasTitle">
      <div class="scene-atlas-copy">
        <h1 id="sceneAtlasTitle" class="title" data-screentone-furniture>{{ t('title') }}</h1>
      </div>
      <div class="curation-intro">
        <figure class="scene-atlas-portrait" :aria-label="t('companion')">
          <template v-for="character in companions" :key="character">
            <img v-if="!companionArtwork[character].failed"
              :src="companionArtwork[character].illustration"
              :class="[character, { current: companionId === character }]"
              :alt="companionId === character ? companionArtwork[character].description : ''"
              :aria-hidden="companionId !== character" width="1024" height="1024" decoding="async" draggable="false"
              @error="companionArtwork[character].failed = true" />
            <div v-else class="companion-fallback" :class="[character, { current: companionId === character }]"
              role="status" :aria-hidden="companionId !== character">
              <ArchiveIcon name="image" />
              <span class="companion-fallback-text">{{ t('companionMissing', { name: companionArtwork[character].name }) }}</span>
            </div>
          </template>
        </figure>
        <div class="companion-choices">
          <p v-content-motion:fade="companionId" class="scene-atlas-caption companion-speech" aria-live="polite">{{ companionId === 'nene' ? t('quoteNene') : t('quoteNatsume') }}</p>
          <div class="companion-switch studio-segments" data-fluid-glass role="group" :aria-label="t('chooseCompanion')">
            <AnimatedSelection />
            <button v-for="character in companions" :key="character" type="button" class="companion-pill" :aria-pressed="companionId === character" @click="manualCompanion = character">
              <img v-if="!companionArtwork[character].avatarFailed" class="companion-avatar" :src="companionArtwork[character].avatar" width="256" height="256" alt="" aria-hidden="true" decoding="async" draggable="false" @error="companionArtwork[character].avatarFailed = true" />
              <ArchiveIcon v-else :name="character" class="companion-avatar" />
              {{ companionArtwork[character].name }}
            </button>
          </div>
        </div>
      </div>
      <InspirationDeck :rails="moodRails" :scenes="scenes" @select="applyMoodRail" @open="drawerScene = $event" @reset="resetFilters" />
    </section>

    <!-- 单行主工具栏：移出 scene-atlas 成为直接子元素，长列表滚动时可平滑吸顶。 -->
    <div class="browse-toolbar scene-toolbar" data-fluid-glass="regular" data-liquid-only v-glass-optics>
      <div id="scenePersonalViews" class="scene-personal-nav studio-segments studio-segments--compact" data-fluid-glass role="group" :aria-label="t('myViews')">
        <AnimatedSelection />
        <button type="button"
          :aria-pressed="fTier === 'core' && !showHidden"
          @click="showRecommendedScenes">{{ t('core') }}</button>
        <button type="button"
          :aria-pressed="fTier === 'personal' && !showHidden"
          @click="showPersonalScenes">{{ t('frequent') }} {{ usedCount }}</button>
        <button type="button"
          :aria-pressed="fTier === 'all' && sortBy === 'favorite' && !showHidden"
          @click="showFavoriteScenes">{{ t('favorites') }} {{ loading ? '…' : loadError ? '—' : favoriteCount ?? '' }}</button>
        <button type="button"
          :aria-pressed="fTier === 'all' && sortBy === 'smart' && !showHidden"
          @click="showAllScenes">{{ t('fullLibrary') }} {{ loading ? '…' : loadError ? '—' : availableCount ?? '' }}</button>
      </div>

      <div class="toolbar-primary">
        <StudioSearch v-model="searchQuery" class="scene-search-wrap" id="sceneSearch" :label="t('search')" :placeholder="t('searchHint')" />
        <StudioPopover v-model:open="filtersOpen" :label="t('filterScenes')" align="end" content-class="scene-filter-popover">
          <template #trigger>
            <button
              class="btn btn-ghost filter-toggle" type="button"
              :class="{ active: filtersOpen || popoverFacetCount > 0 }"
              :aria-expanded="filtersOpen ? 'true' : 'false'"
            >
              <ArchiveIcon name="filter" /><span>{{ showHidden ? t('hiddenCount', { count: hiddenCount }) : t('filters') }}</span><span v-if="popoverFacetCount" class="facet-badge">{{ popoverFacetCount }}</span>
            </button>
          </template>
          <div id="sceneFacetPanel" class="scene-facet-panel">
            <div class="scene-popover-section">
              <span class="scene-popover-label">{{ t('theme') }}</span>
              <div class="scene-cats" role="group" :aria-label="t('theme')">
                <button v-for="d in THEME_DEFS" :key="d.id" type="button" class="scene-cat-btn"
                  :class="{ active: activeTheme === d.id }"
                  :aria-pressed="activeTheme === d.id ? 'true' : 'false'"
                  @click="activeTheme = d.id"><ArchiveIcon :name="d.iconName" /><span>{{ d.id === 'all' ? t('allCategories') : d.label }}</span><em>{{ loading ? '…' : loadError ? '—' : themeCount(d.id) }}</em></button>
              </div>
            </div>
            <div class="scene-facet-pills">
              <div class="scene-pill-row">
                <span class="scene-popover-label">{{ t('character') }}</span>
                <div class="scene-facet-segments studio-segments studio-segments--compact" role="group" :aria-label="t('byCharacter')">
                  <AnimatedSelection />
                  <button v-for="opt in SCENE_FILTER_OPTIONS.character" :key="opt.value" type="button" :aria-pressed="fChar === opt.value" @click="fChar = opt.value">{{ opt.value === 'all' ? t('all') : opt.label }}</button>
                </div>
              </div>
              <div class="scene-pill-row">
                <span class="scene-popover-label">{{ t('rating') }}</span>
                <div class="scene-facet-segments studio-segments studio-segments--compact" role="group" :aria-label="t('byRating')">
                  <AnimatedSelection />
                  <button v-for="opt in SCENE_FILTER_OPTIONS.rating" :key="opt.value" type="button" :aria-pressed="fRating === opt.value" @click="fRating = opt.value">{{ opt.value === 'all' ? t('all') : opt.label }}</button>
                </div>
              </div>
              <div class="scene-pill-row">
                <span class="scene-popover-label">{{ t('season') }}</span>
                <div class="scene-facet-segments studio-segments studio-segments--compact" role="group" :aria-label="t('bySeason')">
                  <AnimatedSelection />
                  <button v-for="opt in SCENE_FILTER_OPTIONS.season" :key="opt.value" type="button" :aria-pressed="fSeason === opt.value" @click="fSeason = opt.value">{{ opt.value === 'all' ? t('all') : opt.label }}</button>
                </div>
              </div>
              <div class="scene-pill-row">
                <span class="scene-popover-label">{{ t('series') }}</span>
                <div class="scene-facet-segments studio-segments studio-segments--compact" role="group" :aria-label="t('bySeries')">
                  <AnimatedSelection />
                  <button v-for="opt in SCENE_FILTER_OPTIONS.series" :key="opt.value" type="button" :aria-pressed="fSeries === opt.value" @click="fSeries = opt.value">{{ opt.value === 'all' ? t('all') : opt.label }}</button>
                </div>
              </div>
            </div>
            <div class="scene-facet-grid">
              <label class="scene-filter-field">{{ t('time') }}<StudioSelect v-model="fTime" :label="t('time')" :options="SCENE_FILTER_OPTIONS.time" /></label>
              <label class="scene-filter-field">{{ t('tier') }}<StudioSelect v-model="fTier" :label="t('tier')" :options="SCENE_FILTER_OPTIONS.tier" /></label>
              <label class="scene-filter-field">{{ t('sort') }}<StudioSelect v-model="sortBy" :label="t('sort')" :options="SCENE_FILTER_OPTIONS.sort" /></label>
            </div>
            <div class="scene-filter-meta">
              <span class="mature-hint">{{ t('adult') }} <em>{{ matureCount }}</em> {{ t('r18Blur') }}</span>
              <ToggleSwitch v-model="showHidden" :character="companionId" class="mature-toggle"><span>{{ t('manageHidden') }} <em>({{ hiddenCount }})</em></span></ToggleSwitch>
              <button class="btn btn-quiet btn-sm scene-reset" type="button" @click="resetFilters">{{ t('resetAll') }}</button>
            </div>
          </div>
        </StudioPopover>
      </div>

      <div v-if="displayedActiveFilters.length" class="scene-active-filters" :aria-label="t('activeFilters')">
        <span>{{ t('selected') }}</span>
        <button v-for="filter in displayedActiveFilters" :key="filter.key" class="btn btn-ghost btn-sm" type="button" :aria-label="t('removeFilter', { label: filter.label })" @click="filter.clear()">{{ filter.label }}<ArchiveIcon name="close" /></button>
      </div>

      <div v-if="searchQuery && searchIntent.intents.length" class="search-intent" aria-live="polite">
        {{ t('matched') }}<strong>{{ searchIntent.intents.join(' · ') }}</strong>
      </div>
    </div>

    <CharacterContextNav v-if="fChar === 'nene' || fChar === 'natsume'" :character-id="fChar" active="scenes" scene-path="/scene-explorer" class="tw:mb-s-3" />

    <header class="scene-results-heading">
      <div><h2>{{ sortBy === 'favorite' && !showHidden ? t('myFavorites') : tierLabel }}<span v-if="activeTheme !== 'all'"> · {{ activeThemeLabel }}</span></h2></div>
      <div class="scene-results-meta"><span class="scene-count" role="status" aria-live="polite"><template v-if="loading">{{ t('reading') }}</template><template v-else-if="loadError">{{ t('readFailed') }}</template><template v-else><StudioRollingNumber :value="Math.min(visible, filtered.length)" /> / <StudioRollingNumber :value="filtered.length" /></template></span><button v-if="searchQuery || activeTheme !== 'all' || activeFacetCount" class="btn btn-quiet btn-sm scene-reset" type="button" @click="resetFilters">{{ t('reset') }}</button></div>
    </header>

    <ArchiveStatePanel
      v-if="loading && !scenes.length"
      kind="loading"
      heading-level="h3"
      :character="companionId"
      :title="t('loadingScenes')"
    />
    <ArchiveStatePanel
      v-else-if="loadError"
      kind="error"
      heading-level="h3"
      :character="companionId"
      :title="t('errorScenes')"
      :message="loadError"
    >
      <button class="btn btn-primary" type="button" @click="init">{{ t('reload') }}</button>
    </ArchiveStatePanel>
    <ArchiveStatePanel
      v-else-if="scenes.length === 0"
      kind="empty"
      heading-level="h3"
      :character="companionId"
      :title="t('emptyLibrary')"
    >
      <template #chibi><AtelierEmptyArt :character="companionId" variant="chibi" /></template>
      <button class="btn btn-primary" type="button" @click="init">{{ t('reloadLibrary') }}</button>
    </ArchiveStatePanel>
    <ArchiveStatePanel
      v-else-if="!loading && paged.length === 0"
      kind="filtered"
      heading-level="h3"
      :character="companionId"
      :title="sortBy === 'favorite' && !showHidden && !searchQuery ? t('noFavorites') : t('noMatch')"
      :message="sortBy === 'favorite' && !showHidden && !searchQuery ? t('noFavoritesHint') : undefined"
    >
      <template #chibi><AtelierEmptyArt :character="companionId" variant="chibi" /></template>
      <button class="btn btn-primary" type="button" @click="sortBy === 'favorite' && !showHidden && !searchQuery ? showAllScenes() : resetFilters()">{{ sortBy === 'favorite' && !showHidden && !searchQuery ? t('browseAll') : t('reset') }}</button>
    </ArchiveStatePanel>
    <div v-else ref="listRoot" data-route-arrive class="scene-grid is-virtual" :aria-busy="loading">
      <GalleryVirtualRows :rows="sceneRows" :ratio-of="sceneRatio" :enabled="paged.length > 24" :defer-offscreen="paged.length > 16">
      <template #default="{ item: s }">
      <SceneCard :scene="s" mode="grid" completePreview suppressTags :eager="sceneEager.has(s.id)"
          data-reveal :data-reveal-key="`scene:${s.id}`"
          :thumb-url="thumbUrl(s.id)" :image-url="imageUrl(s.id)" :preview-pending="samplesPending" :preview-dimensions="thumbDimensions(s.id)" :sample-rating="entryFor(s.id)?.rating"
          :class="{ 'scene-selected': drawerScene?.id === s.id }" :data-scene-id="s.id" :data-card-id="s.id" :data-list-key="s.id"
          :aria-label="t('readSceneStory', { title: localizeSceneTitle(s.id, s.title || t('untitled')) })" :aria-expanded="drawerScene?.id === s.id" @pick="drawerScene = s">
          <template #body="{ scene: s2 }">
            <div class="ex-scene-line">
              <span><strong>{{ charName(s2) }}</strong></span>
              <span>{{ localizeSceneCategory(s2.category || '') }}</span>
              <span>{{ [seasonLabel(s2.season), timeLabel(s2.timeOfDay)].filter(Boolean).join(' · ') || t('anyTime') }}</span>
              <span v-if="usageFor(s2)" class="scene-curation-note">{{ t('frequent') }} {{ usageFor(s2)?.uses }}</span>
              <span v-else-if="isCore(s2)" class="scene-curation-note">{{ t('core') }}</span>
              <span v-else-if="tier(s2) === 'signature' || tier(s2) === 'curated'" class="scene-curation-note">{{ tier(s2) === 'signature' ? t('signature') : t('featured') }}</span>
            </div>
            <div class="ex-actions" @click.stop>
              <RouterLink :to="'/prompt-builder?scene=' + encodeURIComponent(s2.id)" class="btn btn-primary btn-sm scene-draw-action"><ArchiveIcon name="spark" /> {{ t('draw') }}</RouterLink>
              <button class="btn btn-quiet btn-sm" type="button" @click.stop="drawerScene = s2"><ArchiveIcon name="book" /> {{ t('story') }}</button>
              <StudioTooltip :content="favs.has(s2.id) ? t('removeFavorite') : t('addFavorite')">
                <StudioFavoriteButton
                  class="btn btn-quiet btn-sm btn-icon scene-fav"
                  :class="{ saved: favs.has(s2.id) }"
                  :active="favs.has(s2.id)"
                  :label="t(favs.has(s2.id) ? 'removeNamedFavorite' : 'addNamedFavorite', { title: localizeSceneTitle(s2.id, s2.title || t('untitled')) })"
                  @click.stop="toggleFav(s2.id)"
                />
              </StudioTooltip>
            </div>
            <details class="ex-more" @click.stop @toggle="rememberDetails(s2.id, $event)"><StudioDisclosureSummary>{{ t('shotDetails') }}</StudioDisclosureSummary>
              <div data-disclosure-content>
              <DeferredPanel :active="openedDetails.has(s2.id)">
              <div v-if="personalReason(s2)" class="ex-curation">{{ localizeCurationReason('personaCore', s2.id, localizeCurationReason('recommendation', s2.id, personalReason(s2))) }}</div>
              <div class="ex-decision">
                <span>{{ t('shot') }} <strong>{{ t(dv(s2).shot) }}</strong></span>
                <span>{{ t('light') }} <strong>{{ t(dv(s2).lighting) }}</strong></span>
                <span>{{ t('tone') }} <strong>{{ t(dv(s2).color) }}</strong></span>
              </div>
              <div class="ex-secondary">
                <RouterLink class="btn btn-ghost btn-sm" :to="quickCreateUrl(s2.id)"><ArchiveIcon name="lightning" /> {{ t('quickGenerate') }}</RouterLink>
              <button class="btn btn-ghost btn-sm" type="button" @click.stop="toggleHidden(s2.id)">
                {{ hiddenIds.has(s2.id) ? t('restore') : t('hide') }}
              </button>
              </div>
              </DeferredPanel>
              </div>
            </details>
          </template>
      </SceneCard>
      </template>
      </GalleryVirtualRows>
    </div>
    <p v-if="!loading && !loadError && paged.length" ref="loadSentinel" class="scene-load">
      {{ visible < filtered.length ? t('keepScrolling') : t('allShown') }}
    </p>

    <AsyncPanel v-if="storyOpened" :loader="loadStoryDialog" :label="t('sceneViewer')" v-slot="{ component }">
      <component :is="component" ref="storyDialog" v-model="drawerScene" :scenes="filtered" @after-close="finishSceneClose" />
    </AsyncPanel>
  </article>
</template>

<script setup lang="ts">
import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { localizeCharacterName, localizeCurationReason, localizeSceneCategory, localizeSceneTitle } from '@/i18n/dataDisplay'
import { computed, defineAsyncComponent, ref, reactive, watch } from 'vue'
import { useShowcaseAssets } from '@/composables/scene/useShowcaseAssets'
import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere'
import SceneCard from '@/components/SceneCard.vue'
import CharacterContextNav from '@/components/library/CharacterContextNav.vue'
import DeferredPanel from '@/components/director/DeferredPanel.vue'
import InspirationDeck from '@/components/scene/InspirationDeck.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import { prefetchAsyncPanel } from '@/utils/asyncPanelCache'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioPopover from '@/components/ui/StudioPopover.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import StudioFavoriteButton from '@/components/ui/StudioFavoriteButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import AtelierEmptyArt from '@/components/visual/AtelierEmptyArt.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import ToggleSwitch from '@/components/visual/ToggleSwitch.vue'
import neneCompanion from '@/assets/illustrations/nene-companion-512.webp'
import natsumeCompanion from '@/assets/illustrations/natsume-companion-512.webp'
import neneAvatar from '@/assets/illustrations/nene-avatar-256.webp'
import natsumeAvatar from '@/assets/illustrations/natsume-avatar-256.webp'
import { SCENE_FILTER_OPTIONS } from '@/composables/scene/useSceneExplorerFilters'
import { CHARACTERS } from '@/config/characters'
import { useSceneExplorerWorkspace } from '@/composables/scene/useSceneExplorerWorkspace'
import { useListTransition } from '@/composables/useListTransition'
import { useScrollReveal } from '@/composables/useScrollReveal'
import { buildMasonryGroups, useMasonryColumns } from '@/composables/gallery/useGalleryListMotion'

const StudioSelect = defineAsyncComponent(() => import('@/components/ui/StudioSelect.vue'))
const GalleryVirtualRows = defineAsyncComponent(() => import('@/components/gallery/GalleryVirtualRows.vue'))

const {
  companionId, activeFilters, activeThemeLabel, scenes, manualCompanion, moodRails, applyMoodRail,
  searchQuery, visible, filtered, listRoot, loadSentinel, tierLabel, filtersOpen, activeFacetCount, fTier, showHidden,
  showPersonalScenes, showRecommendedScenes, usedCount, sortBy, showFavoriteScenes, favoriteCount,
  hiddenCount, showAllScenes, availableCount, THEME_DEFS, activeTheme, themeCount,
  searchIntent, fChar, fSeason, fTime, fSeries, fRating, matureCount, resetFilters,
  loading, loadError, init, paged, usageFor, isCore, tier, charName, seasonLabel, timeLabel,
  personalReason, drawerScene, finishSceneClose, dv, quickCreateUrl, toggleHidden, hiddenIds, favs, toggleFav,
} = useSceneExplorerWorkspace()
const companionThemeStyle = useCharacterAtmosphere(() => companionId.value, () => [])
const displayedActiveFilters = computed(() => {
  if (activeTheme.value === 'all') return activeFilters.value
  return [
    { key: 'theme', label: t('themeChip', { theme: activeThemeLabel.value }), clear: () => { activeTheme.value = 'all' } },
    ...activeFilters.value,
  ]
})
const popoverFacetCount = computed(() => activeFacetCount.value + Number(activeTheme.value !== 'all'))
const { entryFor, thumbUrl, imageUrl, thumbDimensions, initialLoading: samplesPending } = useShowcaseAssets()
const { columnCount } = useMasonryColumns(listRoot)
function sceneRatio(scene: { id: string }) {
  const size = thumbDimensions(scene.id)
  return size ? size.width / size.height : .75
}
const sceneRows = computed(() =>
  buildMasonryGroups([{ key: 'scenes', items: paged.value }], sceneRatio, columnCount.value)[0]!.rows)
const sceneEager = computed(() => new Set(paged.value.slice(0, 6).map(scene => scene.id)))
useListTransition(listRoot, () => paged.value.map(scene => scene.id))
useScrollReveal()
const loadStoryDialog = () => import('@/components/scene/SceneStoryDialog.vue')
const storyDialog = ref<{ capture(event: MouseEvent): void } | null>(null)
const storyOpened = ref(false)
watch(drawerScene, scene => { if (scene) storyOpened.value = true })
function prewarmStory(event: Event) {
  if (event.target instanceof Element && event.target.closest('.sc, .inspiration-deck-image')) {
    prefetchAsyncPanel(loadStoryDialog)
  }
}
const openedDetails = reactive(new Set<string>())
function rememberDetails(id: string, event: Event) {
  if ((event.target as HTMLDetailsElement).open) openedDetails.add(id)
}
const companions = ['nene', 'natsume'] as const
const companionArtwork = reactive({
  nene: { get name() { return localizeCharacterName('nene', CHARACTERS.nene.name) }, get description() { return t('neneArtwork') }, illustration: neneCompanion, avatar: neneAvatar, failed: false, avatarFailed: false },
  natsume: { get name() { return localizeCharacterName('natsume', CHARACTERS.natsume.name) }, get description() { return t('natsumeArtwork') }, illustration: natsumeCompanion, avatar: natsumeAvatar, failed: false, avatarFailed: false },
})
// A new selection may retry its bundled illustration; failures never trigger a loop.
watch(companionId, id => { companionArtwork[id].failed = false; companionArtwork[id].avatarFailed = false })
</script>

<style scoped src="@/assets/css/scene-discovery-browse.css"></style>
