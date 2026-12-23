<template>
  <article class="page showcase-page">
    <header class="showcase-heading" data-route-arrive>
      <div class="heading-copy tw:min-w-0">
        <div class="heading-title"><h1 data-screentone-furniture>{{ t('title') }}</h1><span class="collection-count"><strong v-if="manifestLoading && !entries.length">—</strong><strong v-else><StudioRollingNumber :value="entries.length" /></strong> {{ t('sampleUnit') }}</span></div>
      </div>
      <div class="hero-actions tw:flex tw:gap-s-2 tw:flex-wrap"><button class="btn btn-primary" type="button" :disabled="manifestLoading || !filtered.length" @click="openRandom"><ArchiveIcon name="spark" /> {{ t('randomSample') }}</button><RouterLink to="/scene-explorer" class="btn btn-ghost"><ArchiveIcon name="scene" />{{ t('sceneGallery') }}</RouterLink><button class="btn btn-ghost showcase-refresh" type="button" :disabled="manifestLoading" :aria-label="manifestLoading ? t('loadingBook') : t('refreshBook')" @click="loadManifest(true)"><ArchiveIcon name="refresh" /></button></div>
    </header>

    <div class="browse-toolbar showcase-toolbar" :class="{ 'is-albums': albumsOpen }" data-fluid-glass="regular" data-liquid-only v-glass-optics :aria-label="t('sampleFilters')" data-reveal>
      <div class="search-row tw:flex tw:items-center tw:gap-s-3 tw:flex-wrap">
        <div class="showcase-browse-modes studio-segments" role="group" :aria-label="t('browseMode')"><AnimatedSelection /><button class="filter-pill" type="button" :class="{ active: !albumsOpen }" :aria-pressed="!albumsOpen" @click="showImages">{{ !selectedAlbum && typeFilter === 'all' ? t('allSamples') : t('albumSamples') }}</button><button class="filter-pill" type="button" :class="{ active: albumsOpen }" :aria-pressed="albumsOpen" @click="showAlbums"><ArchiveIcon name="book" />{{ t('byAlbum') }} <span>{{ albums.length }}</span></button></div>
        <StudioSearch v-show="!albumsOpen" ref="searchInput" v-model="searchQuery" class="search-field" id="showcaseSearch" :label="t('search')" :placeholder="t('searchHint')" />
        <div v-show="!albumsOpen" class="filter-group studio-segments tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center" data-fluid-glass role="group" :aria-label="t('sampleSource')">
          <AnimatedSelection />
          <button v-for="opt in SCOPE_OPTS" :key="opt.v" class="filter-pill" :class="{active:scope===opt.v}" type="button" :aria-pressed="scope===opt.v" @click="scope=opt.v">{{ opt.l }}</button>
        </div>
        <button v-if="hasFilters && !albumsOpen" class="btn btn-quiet btn-sm" type="button" @click="handleResetFilters">{{ t('clearFilters') }}</button>
      </div>
      <details v-show="!albumsOpen" class="showcase-filters" @toggle="onFilterDisclosure">
        <StudioDisclosureSummary><span>{{ t('refine') }}</span><span class="filter-summary">{{ filterSummary }}</span></StudioDisclosureSummary>
        <div class="filter-details" data-disclosure-content>
          <div v-if="filtersVisited" class="filter-group filter-dropdowns tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center">
            <label for="showcaseTypeSelect">{{ t('workType') }}
              <StudioSelect id="showcaseTypeSelect" v-model="typeFilter" :label="t('filterType')"
                :options="typeOptions" /></label>
            <div v-if="useCharacterBrowser" class="character-filter-field">
              <span id="showcaseCharLabel">{{ t('characters') }}</span>
              <div class="character-filter-control" :class="{ 'has-selection': charFilter !== 'all' }">
                <button
                  id="showcaseCharSelect"
                  ref="charTrigger"
                  type="button"
                  class="character-filter-trigger"
                  aria-labelledby="showcaseCharLabel showcaseCharValue"
                  aria-haspopup="dialog"
                  @pointerenter="prewarmCharacterBrowser"
                  @focusin="prewarmCharacterBrowser"
                  @click="openCharacterBrowser"
                >
                  <span v-if="selectedCharacterThumb" class="character-filter-avatar" aria-hidden="true">
                    <img :src="selectedCharacterThumb" alt="" decoding="async" />
                  </span>
                  <ArchiveIcon v-else name="character" class="character-filter-icon" />
                  <span id="showcaseCharValue" class="character-filter-value">{{ selectedCharacterLabel }}</span>
                  <span v-if="charFilter === 'all' && characterDirectoryItems.length" class="character-filter-count">{{ characterDirectoryItems.length }}</span>
                  <ArchiveIcon name="search" class="character-filter-search" />
                </button>
                <button
                  v-if="charFilter !== 'all'"
                  type="button"
                  class="character-filter-clear"
                  :aria-label="t('clearCharacterFilter')"
                  @click="clearCharacterFilter"
                >
                  <ArchiveIcon name="close" />
                </button>
              </div>
            </div>
            <label v-else for="showcaseCharSelect">{{ t('characters') }}
              <StudioSelect id="showcaseCharSelect" v-model="charFilter" :label="t('filterCharacter')"
                :options="characterOptions" /></label>
          </div>
          <div class="rating-options"><span>{{ t('rating') }}</span><div class="filter-group studio-segments studio-segments--compact tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center" data-fluid-glass role="group" :aria-label="t('rating')">
            <AnimatedSelection />
            <button v-for="opt in RATING_OPTS" :key="opt.v" class="filter-pill" :class="{active:ratingFilter===opt.v}" type="button" :aria-pressed="ratingFilter===opt.v" @click="ratingFilter=opt.v">{{ opt.l }}</button>
          </div></div>
        </div>
      </details>
    </div>

    <!-- Cached entries stay in place during background revalidation. -->
    <div v-if="entries.length && reloadError" class="showcase-load-status" role="status"><ArchiveIcon name="warning" /><span>{{ reloadError }}</span><button v-if="!manifestLoading" class="btn btn-quiet btn-sm" type="button" @click="loadManifest(true)">{{ t('retry') }}</button></div>
    <div v-show="albumsOpen" v-content-motion:right.defer="albumsOpen" ref="albumRoot" class="showcase-album-overview" tabindex="-1">
      <ShowcaseAlbums v-if="albumsOpen && albums.length && !unavailable" :albums="albums" :selected="albumSelection" :thumb-src="thumbSrc" :image-src="entry => assets.imageUrl(entry.id)" :aria-busy="manifestLoading" @select="openAlbum" />
      <ShowcaseLoadingGrid v-if="manifestLoading && !entries.length" albums />
      <ArchiveStatePanel v-else-if="unavailable || (!manifestLoading && !albums.length)" compact heading-level="h3" :character="activeStudioCharacter" :kind="unavailable ? 'error' : 'empty'" :title="unavailable ? t('albumReadFailed') : t('noAlbums')"><button class="btn btn-ghost" type="button" @click="showImages">{{ t('backToWall') }}</button></ArchiveStatePanel>
    </div>
    <div v-show="!albumsOpen" v-content-motion:left.defer="!albumsOpen" class="showcase-image-browse">
    <div ref="imageHeading" class="showcase-results-heading" tabindex="-1"><div class="showcase-result-location"><button v-if="selectedAlbum || typeFilter !== 'all'" type="button" class="showcase-album-back" @click="showAlbums"><ArchiveIcon name="chevron-down" />{{ t('backToAlbums') }}</button><h2>{{ selectedAlbum?.title || (typeFilter === 'all' ? t('allSamples') : typeLabel(typeFilter)) }}</h2></div><span class="result-meta" id="resultMeta" role="status"><strong><StudioRollingNumber :value="paged.length" /></strong> / <StudioRollingNumber :value="filtered.length" /></span></div>
    <ArchiveStatePanel
      v-if="unavailable"
      class="empty empty-block"
      kind="error"
      heading-level="h3"
      :character="activeStudioCharacter"
      :title="t('assetsOffline')"
      :message="t('assetsOfflineHint')"
    >
      <button class="btn btn-primary" type="button" @click="loadManifest(true)">{{ t('reloadAlbums') }}</button>
      <RouterLink class="btn btn-ghost" to="/scene-explorer">{{ t('browseScenesFirst') }}</RouterLink>
    </ArchiveStatePanel>

    <ShowcaseLoadingGrid v-else-if="manifestLoading && !entries.length" />

    <ArchiveStatePanel
      v-else-if="!filtered.length"
      heading-level="h3"
      :character="activeStudioCharacter"
      :kind="entries.length ? 'filtered' : 'empty'"
      :title="entries.length ? t('noMatchingSamples') : t('noSamples')"
    >
      <template v-if="activeStudioCharacter" #chibi><AtelierEmptyArt :character="activeStudioCharacter" variant="chibi" /></template>
      <button v-if="hasFilters" class="btn btn-primary" type="button" @click="handleResetFilters">{{ t('resetFilters') }}</button>
      <RouterLink v-else class="btn btn-primary" to="/scene-explorer">{{ t('browseScenes') }}</RouterLink>
    </ArchiveStatePanel>

    <div v-else ref="listRoot" data-route-arrive :aria-busy="manifestLoading"
      @pointerenter.once="prewarmArtworkViewer" @focusin.once="prewarmArtworkViewer">
      <GalleryVirtualRows :rows="showcaseRows" :ratio-of="showcaseRatio" :enabled="paged.length > 24">
        <template #default="{ item: entry }">
          <ShowcaseSampleCard :entry="entry" :src="thumbSrc(entry)" :full-src="assets.imageUrl(entry.id)"
            :data-card-id="entry.id" :data-list-key="entry.id" :eager="showcaseEager.has(entry.id)"
            :featured="featured.has(entry.id)" :artist-featured="artistFeatureState(entry)"
            :character-label="charLabel(entry.char)" :rating-label="ratingLabel(entry.rating)"
            @open="openViewer" @feature-artist="changeArtistFeature" />
        </template>
      </GalleryVirtualRows>
    </div>

    <div ref="loadSentinel" v-show="paged.length < filtered.length" class="load-wrap">
      <button class="btn btn-ghost load-more" type="button" @click="loadMore">{{ t('loadMore', { count: filtered.length - paged.length }) }}</button>
    </div>
    </div>

    <!-- 角色筛选弹窗（按作品分类 + 肖像网格 + 实时搜索） -->
    <component
      :is="characterDirectoryDialogComp"
      v-if="characterDirectoryDialogComp && useCharacterBrowser"
      ref="charBrowser"
      v-model:search="charBrowserSearch"
      :title="t('pickCharacterTitle')"
      :description="t('pickCharacterHint')"
      :items="characterDirectoryItems"
      :selected-id="charFilter === 'all' ? '' : charFilter"
      @select="selectCharacterFromBrowser"
    >
      <template #notice>
        <p v-if="!directoryReady && !directoryError" role="status">{{ t('loadingDirectory') }}</p>
        <div v-else-if="directoryError" class="character-browser-notice">
          <p role="status">{{ t('directoryError') }}</p>
          <button type="button" class="btn btn-quiet btn-sm" @click="readDirectory">{{ t('retry') }}</button>
        </div>
      </template>
      <template #actions="{ close }">
        <button
          v-if="charFilter !== 'all'"
          type="button"
          class="btn btn-ghost btn-sm"
          @click="charFilter = 'all'; close()"
        >{{ typeFilter === 'popular' ? t('allPopular') : t('allCharacters') }}</button>
      </template>
    </component>

    <!-- 查看器 dialog -->
    <Teleport to="body">
      <!-- 必须用 showModal() 打开（见 openViewer）：设 open 属性只是非模态 dialog，
           没有 top layer、没有 ::backdrop，背景不 inert，Tab 能直接跑到下面的网格里 -->
      <dialog ref="dialogEl" class="art-viewer showcase-viewer" :class="{ 'info-open': viewerInfoOpen }" data-image-transition :aria-label="t('viewer')" @click.self="closeViewer" @cancel.prevent="viewerInfoOpen ? closeViewerInfo() : closeViewer()">
        <template v-if="viewerMounted && currentEntry">
          <ArtworkViewerStage :items="filtered" :index="currentIdx" :active="viewerMounted && !viewerClosing" :original="originalViewer"
            :src="imgSrc(currentEntry)" :preview-src="viewerSurface.previewSrc.value" :thumbnail-for="thumbSrc" :title="entry => entry.title"
            @select="openViewer(filtered[$event].id)" @close="closeViewer" @toggle-original="toggleOriginalViewer" @dismiss-info="closeViewerInfo"
            @error="viewerImageFailed = true" @close-button="viewerClose = $event">
            <template #tools><button ref="viewerInfoToggle" class="viewer-info-toggle" data-fluid-glass="clear" v-glass-optics type="button" :aria-label="t('artworkInfo')" aria-controls="showcase-viewer-info" :aria-expanded="viewerInfoOpen" @click="openViewerInfo"><ArchiveIcon name="info" /></button></template>
          </ArtworkViewerStage>
          <aside id="showcase-viewer-info" ref="viewerInfoEl" class="viewer-info" :style="viewerCharacterStyle" :inert="narrowViewer && !viewerInfoOpen" :aria-hidden="narrowViewer && !viewerInfoOpen ? true : undefined" aria-labelledby="showcase-viewer-title">
            <header class="viewer-info-header"><span class="viewer-kicker">{{ t('title') }}</span><button ref="viewerInfoClose" class="viewer-info-close" type="button" @click="closeViewerInfo"><ArchiveIcon name="close" />{{ t('closeInfo') }}</button></header>
            <div class="viewer-info-body">
            <h2 id="showcase-viewer-title" class="viewer-title">{{ currentEntry.title }}</h2>
            <div class="viewer-meta">
              <span class="viewer-character-badge"><span class="viewer-character-dot" aria-hidden="true" /><span>{{ charLabel(currentEntry.char) }}</span></span>
              <span>{{ ratingLabel(currentEntry.rating) }}</span>
              <span>{{ currentEntry.category }}</span>
            </div>
            <blockquote v-if="viewerStory" class="viewer-story viewer-story-quote">{{ viewerStory }}</blockquote>
            <button v-if="viewerDetailsFailed" type="button" class="btn btn-ghost btn-sm" @click="viewerDetailsAttempt++">{{ t('retryDetails') }}</button>
            <div class="viewer-actions">
              <template v-if="destinationError">
                <span role="status">{{ destinationError }}</span>
                <button type="button" class="btn btn-ghost" @click="retryDestination">{{ t('retry') }}</button>
              </template>
              <span v-else-if="!workspaceTarget" role="status">{{ t('loadingScenes') }}</span>
              <StudioTooltip v-else :content="viewerClosing ? null : workspaceTarget.hint">
                <RouterLink class="btn btn-primary" :to="workspaceTarget.to"><ArchiveIcon name="spark" /> {{ workspaceTarget.label }}</RouterLink>
              </StudioTooltip>
            </div>
            <details v-if="viewerMeta" class="viewer-details"><StudioDisclosureSummary>{{ t('settings') }}</StudioDisclosureSummary><dl class="viewer-record viewer-meta-gen" data-disclosure-content>
              <div v-if="viewerMeta.engine"><dt>{{ t('engine') }}</dt><dd>{{ viewerMeta.engine }}</dd></div>
              <div v-if="viewerMeta.checkpoint"><dt>{{ t('checkpoint') }}</dt><dd>{{ viewerMeta.checkpoint }}</dd></div>
              <div v-if="viewerMeta.model"><dt>{{ t('model') }}</dt><dd>{{ viewerMeta.model }}</dd></div>
              <div v-if="viewerMeta.loraId"><dt>LoRA</dt><dd>{{ viewerMeta.loraId }}<template v-if="viewerMeta.loraVersion"> · v{{ viewerMeta.loraVersion }}</template></dd></div>
              <div v-if="viewerMeta.seed !== undefined"><dt>Seed</dt><dd class="mono">{{ viewerMeta.seed }}</dd></div>
              <div v-if="viewerMeta.steps !== undefined"><dt>{{ t('steps') }}</dt><dd class="mono">{{ viewerMeta.steps }}</dd></div>
              <div v-if="viewerMeta.cfg !== undefined"><dt>CFG</dt><dd class="mono">{{ viewerMeta.cfg }}</dd></div>
            </dl>
            </details>
            </div>
          </aside>
        </template>
      </dialog>
    </Teleport>
  </article>
</template>

<script setup lang="ts">
import { showcaseText as t } from '@/i18n/showcase'
import { computed, defineAsyncComponent, nextTick, ref, shallowRef, watch } from 'vue'
import '@/assets/css/viewer.css'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import AtelierEmptyArt from '@/components/visual/AtelierEmptyArt.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import ArtworkViewerStage, { prewarmArtworkViewer } from '@/components/gallery/ArtworkViewerStage.vue'
import { loadAsyncPanel, scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'
import { warmCharacterPortraits } from '@/components/library/CharacterPortrait.vue'
import { buildMasonryGroups, useMasonryColumns } from '@/composables/gallery/useGalleryListMotion'
import { showcasePreviewDimensions, type ShowcaseEntry } from '@/utils/showcaseManifest'
import ShowcaseAlbums from '@/components/showcase/ShowcaseAlbums.vue'
import ShowcaseSampleCard from '@/components/showcase/ShowcaseSampleCard.vue'
import ShowcaseLoadingGrid from '@/components/showcase/ShowcaseLoadingGrid.vue'
import { useShowcaseView } from '@/composables/useShowcaseView'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

const StudioSelect = defineAsyncComponent(() => import('@/components/ui/StudioSelect.vue'))
const GalleryVirtualRows = defineAsyncComponent(() => import('@/components/gallery/GalleryVirtualRows.vue'))
const loadCharacterDirectoryDialog = () => import('@/components/library/CharacterDirectoryDialog.vue')
type CharacterDirectoryDialogComponent = Awaited<ReturnType<typeof loadCharacterDirectoryDialog>>['default']
const characterDirectoryDialogComp = shallowRef<CharacterDirectoryDialogComponent | null>(null)
const charBrowser = ref<{ open: (source: HTMLElement) => void } | null>(null)
const charTrigger = ref<HTMLButtonElement | null>(null)
const charBrowserSearch = ref('')
const filtersVisited = ref(false)
function onFilterDisclosure(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) filtersVisited.value = true
}

const {
  SCOPE_OPTS, RATING_OPTS, assets, entries, manifestLoading, reloadError,
  albums, albumSelection, selectedAlbum, featured, unavailable,
  searchQuery, searchInput, scope, typeFilter, charFilter, ratingFilter,
  albumsOpen, albumRoot, imageHeading, showAlbums, showImages, openAlbum,
  artistFeatureState, changeArtistFeature, activeStudioCharacter, viewerCharacterStyle,
  loadSentinel, loadMore,
  dialogEl, viewerMounted, viewerClosing, originalViewer, viewerInfoOpen,
  viewerInfoEl, viewerInfoClose, viewerInfoToggle, viewerClose,
  narrowViewer, openViewerInfo, closeViewerInfo, viewerSurface, viewerImageFailed,
  ratingLabel, typeLabel, charLabel, filterSummary, hasFilters, thumbSrc, imgSrc,
  typeOptions, characterOptions, characterDirectoryItems, selectedCharacterItem, filtered, paged, listRoot,
  currentIdx, currentEntry, viewerStory, viewerMeta, viewerDetailsFailed, viewerDetailsAttempt,
  directoryReady, directoryError, readDirectory, destinationError, retryDestination, workspaceTarget,
  openViewer, toggleOriginalViewer, closeViewer, openRandom, resetFromControl, loadManifest,
} = useShowcaseView()
const useCharacterBrowser = computed(() => characterDirectoryItems.value.length > 6)
watch(typeFilter, () => { charBrowserSearch.value = '' })
const selectedCharacterLabel = computed(() => (
  charFilter.value === 'all'
    ? (typeFilter.value === 'popular' ? t('allPopular') : t('allCharacters'))
    : (selectedCharacterItem.value?.name || charLabel(charFilter.value))
))
const selectedCharacterThumb = computed(() => (
  selectedCharacterItem.value?.image ? resolveRuntimeUrl(selectedCharacterItem.value.image) : ''
))
function prewarmCharacterBrowser() {
  if (!characterDirectoryDialogComp.value) {
    void loadAsyncPanel(loadCharacterDirectoryDialog, 'showcase:character-browser')
      .then(mod => { characterDirectoryDialogComp.value = mod.default })
      .catch(() => {})
  }
  if (!characterDirectoryItems.value.length) return
  const selectedIdx = charFilter.value === 'all'
    ? 0
    : characterDirectoryItems.value.findIndex(item => item.id === charFilter.value)
  const start = selectedIdx >= 0 ? Math.floor(selectedIdx / 18) * 18 : 0
  warmCharacterPortraits(
    characterDirectoryItems.value.slice(start, start + 18).map(item => resolveRuntimeUrl(item.image)),
  )
}
async function openCharacterBrowser(event: MouseEvent) {
  const source = (event.currentTarget as HTMLElement | null) ?? charTrigger.value
  prewarmCharacterBrowser()
  if (!characterDirectoryDialogComp.value) {
    try {
      const mod = await loadAsyncPanel(loadCharacterDirectoryDialog, 'showcase:character-browser')
      characterDirectoryDialogComp.value = mod.default
      await nextTick()
    } catch { return }
  }
  if (source && source.isConnected) charBrowser.value?.open(source)
}
function selectCharacterFromBrowser(id: string) {
  charFilter.value = id
}
function clearCharacterFilter() {
  charFilter.value = 'all'
  charTrigger.value?.focus({ preventScroll: true })
}
function handleResetFilters(event: MouseEvent) {
  charBrowserSearch.value = ''
  void resetFromControl(event)
}
// Warm only the viewer code once the grid exists. Originals still load on demand.
watch(listRoot, (grid, _, onCleanup) => {
  if (grid) onCleanup(scheduleIdlePrewarm([() => {
    if (grid.isConnected) prewarmArtworkViewer()
  }], 120))
})
const { columnCount } = useMasonryColumns(listRoot)
function showcaseRatio(entry: ShowcaseEntry) {
  const size = showcasePreviewDimensions(entry)
  return size ? size.width / size.height : .75
}
const showcaseRows = computed(() =>
  buildMasonryGroups([{ key: 'showcase', items: paged.value }], showcaseRatio, columnCount.value)[0]!.rows)
const showcaseEager = computed(() => new Set(paged.value.slice(0, 6).map(entry => entry.id)))
</script>

<style scoped>
@reference "../assets/css/tailwind.css";
:root body .page.showcase-page { --page-max:var(--desktop-workspace-max); width:min(var(--page-max),100%); padding:var(--workspace-pad-top,var(--s-5)) var(--workspace-gutter,var(--s-5)) var(--s-8); }
.showcase-heading { @apply tw:flex tw:justify-between tw:items-center tw:flex-wrap; gap:var(--s-3) var(--s-5); padding-block:0 var(--s-3); }
.heading-title { @apply tw:flex tw:items-baseline tw:flex-wrap; gap:var(--s-2) var(--s-4); margin:0; }
.showcase-heading h1 { font:500 var(--fs-title)/var(--lh-tight) var(--font-serif); margin:0; letter-spacing:0; }
.showcase-heading p { @apply tw:m-0 tw:text-secondary tw:text-body-sm tw:leading-body; }
.showcase-heading .showcase-invitation { margin-top:var(--s-2); font-family:var(--font-serif); }
.collection-count { @apply tw:whitespace-nowrap tw:text-label tw:text-muted; }
.collection-count strong { @apply tw:text-primary tw:font-semibold; font-variant-numeric:tabular-nums; }
.hero-actions .btn { @apply tw:text-label; }
.hero-actions .showcase-refresh { min-width:var(--control-height); padding-inline:var(--s-3); }
.empty-block { padding:var(--s-8) 0; @apply tw:text-center; }

.showcase-page .showcase-toolbar { position:relative; display:flex; flex-wrap:wrap; align-items:center; margin-bottom:var(--s-4); }
.showcase-page .showcase-toolbar.is-albums { width:fit-content; max-width:100%; }
.search-field { flex:1 1 300px; @apply tw:min-w-0; }
.showcase-page .search-row { flex:1 1 min(100%,36rem); min-width:0; }
.showcase-filters { margin:0; flex:1 0 100%; min-width:0; max-width:100%; padding-top:var(--s-2); border-top:1px solid var(--border-soft); }
.showcase-filters > summary { gap:var(--s-3); min-height:var(--control-height); @apply tw:text-secondary tw:text-label; }
.showcase-filters > summary > span:first-child { @apply tw:shrink-0 tw:font-semibold; }
.filter-summary { margin-inline-start:auto; @apply tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap tw:text-muted; }
.filter-summary + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.showcase-filters > summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); @apply tw:rounded-sm; }
.filter-details { @apply tw:flex tw:flex-wrap; align-items:end; gap:var(--s-4); padding:var(--s-2) 0 var(--s-1); }
.filter-dropdowns { @apply tw:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); flex:1 1 320px; @apply tw:min-w-0 tw:gap-s-3 tw:items-center; }
.filter-dropdowns label,.filter-dropdowns .character-filter-field,.rating-options { @apply tw:grid tw:min-w-0 tw:gap-s-2 tw:text-secondary tw:text-label-xs; }
.character-filter-control { position:relative; display:flex; align-items:stretch; min-width:0; }
.character-filter-trigger {
  display:flex; align-items:center; gap:var(--s-2); flex:1 1 auto; min-width:0;
  min-height:var(--control-height); padding:0 var(--s-3);
  border:1px solid var(--border-soft); border-radius:var(--r-md);
  background:var(--bg-surface); color:var(--text-primary);
  font:500 var(--fs-label-sm)/var(--lh-label) var(--font-sans);
  text-align:left; cursor:pointer;
  transition:border-color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.character-filter-control.has-selection .character-filter-trigger { padding-inline-end:calc(var(--s-3) + 28px); border-color:var(--border-strong); background:var(--bg-elevated); }
.character-filter-trigger:hover { border-color:var(--border-strong); background:var(--bg-elevated); }
.character-filter-trigger:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.character-filter-avatar { width:24px; height:24px; flex:none; border-radius:var(--r-sm); overflow:hidden; border:1px solid var(--border-soft); background:var(--bg-base); }
.character-filter-avatar img { display:block; width:100%; height:100%; object-fit:cover; object-position:center 20%; }
.character-filter-icon { width:16px; height:16px; flex:none; color:var(--text-secondary); }
.character-filter-value { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.character-filter-count { flex:none; color:var(--text-muted); font:600 var(--fs-mono-xs)/1 var(--font-mono); font-variant-numeric:tabular-nums; }
.character-filter-search { width:14px; height:14px; flex:none; color:var(--text-muted); }
.character-filter-clear {
  position:absolute; right:var(--s-1); top:50%; transform:translateY(-50%);
  display:grid; place-items:center; width:28px; height:28px; padding:0;
  border:0; border-radius:var(--r-sm); background:transparent; color:var(--text-secondary); cursor:pointer;
  transition:color var(--motion-hover) var(--ease-out), background-color var(--motion-hover) var(--ease-out);
}
.character-filter-clear:hover { color:var(--text-primary); background:var(--bg-hover); }
.character-filter-clear:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.character-filter-clear .archive-icon { width:14px; height:14px; }
.character-browser-notice { @apply tw:flex tw:items-center tw:flex-wrap tw:gap-s-2; }
.rating-options { @apply tw:min-w-0; }
.showcase-results-heading { @apply tw:flex tw:items-baseline tw:justify-between tw:flex-wrap; gap:var(--s-2) var(--s-4); @apply tw:mb-s-4; }
.showcase-results-heading h2 { margin:0; font:600 var(--fs-body)/var(--lh-label) var(--font-sans); }
.showcase-browse-modes,.showcase-result-location { @apply tw:flex tw:items-center tw:gap-s-2; }
.showcase-browse-modes { @apply tw:shrink-0; }
.showcase-browse-modes .filter-pill { @apply tw:inline-flex tw:items-center tw:gap-s-2; }
.showcase-album-back { @apply tw:inline-flex tw:items-center tw:gap-s-1 tw:min-h-[36px] tw:text-secondary tw:text-label; padding:var(--s-1) var(--s-2); border:0; background:transparent; cursor:pointer; }
.showcase-album-back .archive-icon { transform:rotate(90deg); }
.showcase-album-back:hover { @apply tw:text-primary; }
.showcase-album-back:focus-visible { outline:none; box-shadow:var(--focus-shadow); }
.showcase-album-overview,.showcase-results-heading { scroll-margin-top:calc(var(--app-navigation-height,80px) + 160px); }
.showcase-album-overview:focus,.showcase-results-heading:focus { outline:none; }
.result-meta { @apply tw:text-secondary tw:text-label-xs tw:leading-body; }
.result-meta strong { @apply tw:text-primary tw:font-semibold; font-variant-numeric:tabular-nums; }
.showcase-load-status { @apply tw:flex tw:items-center tw:gap-s-3 tw:p-s-3 tw:rounded-md tw:mb-s-4 tw:text-secondary tw:text-label-sm; background:var(--bg-base); }
.showcase-load-status > .archive-icon { flex:0 0 auto; color:var(--accent); }
.showcase-load-status > span { flex:1; min-width:0; overflow-wrap:anywhere; }
.showcase-load-status .btn { flex:0 0 auto; }

/* 虚拟行仍负责分组、测高和末行宽度；实际分配行宽时，直接采用卡片解码后的比例。
   预留两侧边框；同比放大权重，避免单张竖图的 flex-grow 小于 1 时再次缩窄。 */
.showcase-image-browse :deep(.gallery-row-card) { display:contents; }
.showcase-image-browse :deep(.sample) { flex:calc(var(--sample-grow,.75) * 100) 1 2px; }

/* 加载骨架尚无虚拟行。 */
.showcase-grid { --showcase-row-height:calc(340px * var(--desktop-layout-scale,1)); display:flex; flex-wrap:wrap; gap:var(--workspace-panel-gap,var(--s-4)); align-items:start; }
.showcase-grid > :deep(.showcase-skeleton-card) { flex:var(--sample-grow,.75) 1 calc(var(--showcase-row-height,320px) * var(--sample-grow,.75)); max-width:100%; }
/* 最后一行保留正常画幅，不把孤立样张拉成一整屏。 */
.showcase-grid::after { content:''; flex:1000000 1 0; }
.load-wrap { @apply tw:flex tw:justify-center; margin:var(--s-6) 0; }
.load-more { @apply tw:min-w-[190px]; }

@media (max-width:1000px) { .showcase-grid { --showcase-row-height:280px; } }
@media (max-width:768px) {
  .search-row { @apply tw:gap-s-2; }
  .search-field { flex-basis:100%; }
  .filter-dropdowns { flex-basis:100%; }
  .showcase-grid { --showcase-row-height:220px; @apply tw:gap-s-3; }
  .filter-summary { @apply tw:text-label-xs; }
}
@media (max-width:480px) { .hero-actions { @apply tw:gap-s-1; } .hero-actions .btn { padding-inline:var(--s-2); } }
</style>
<style>
/* Reference-specific metadata only; ArtworkViewerStage owns the shared preview. */
.showcase-viewer .viewer-meta { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); margin-bottom:var(--s-3); }
.showcase-viewer .viewer-meta span { max-width:100%; overflow-wrap:anywhere; }
.showcase-viewer .viewer-meta-gen { margin-top:var(--s-3); }
.showcase-viewer .viewer-story { color:var(--text-secondary); font-size:var(--fs-body-sm); line-height:var(--lh-body); margin-bottom:var(--s-4); }
.showcase-viewer .viewer-actions { display:grid; gap:var(--s-2); margin-bottom:var(--s-4); }
</style>
