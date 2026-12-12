<template>
  <article class="page showcase-page">
    <header class="showcase-heading" data-route-arrive>
      <div class="heading-copy tw:min-w-0">
        <div class="heading-title"><h1 data-screentone-furniture>参考画册</h1><span class="collection-count"><strong>{{ manifestLoading && !entries.length ? '—' : entries.length }}</strong> 幅</span></div>
      </div>
      <div class="hero-actions tw:flex tw:gap-s-2 tw:flex-wrap"><button class="btn btn-primary" type="button" :disabled="manifestLoading || !filtered.length" @click="openRandom"><ArchiveIcon name="spark" /> 随机样张</button><RouterLink to="/scene-explorer" class="btn btn-ghost"><ArchiveIcon name="scene" />场景画廊</RouterLink><button class="btn btn-ghost showcase-refresh" type="button" :disabled="manifestLoading" :aria-label="manifestLoading ? '正在读取画册' : '刷新画册'" @click="loadManifest(true)"><ArchiveIcon name="refresh" /></button></div>
    </header>

    <div class="browse-toolbar showcase-toolbar" :class="{ 'is-albums': albumsOpen }" data-fluid-glass="regular" data-liquid-only v-glass-optics aria-label="样张筛选" data-reveal>
      <div class="search-row tw:flex tw:items-center tw:gap-s-3 tw:flex-wrap">
        <div class="showcase-browse-modes studio-segments" role="group" aria-label="画册浏览方式"><AnimatedSelection /><button class="filter-pill" type="button" :class="{ active: !albumsOpen }" :aria-pressed="!albumsOpen" @click="showImages">{{ !selectedAlbum && typeFilter === 'all' ? '全部样张' : '画册样张' }}</button><button class="filter-pill" type="button" :class="{ active: albumsOpen }" :aria-pressed="albumsOpen" @click="showAlbums"><ArchiveIcon name="book" />按画册 <span>{{ albums.length }}</span></button></div>
        <StudioSearch v-show="!albumsOpen" ref="searchInput" v-model="searchQuery" class="search-field" id="showcaseSearch" label="搜索画册" placeholder="搜索样张、角色或场景…" />
        <div v-show="!albumsOpen" class="filter-group studio-segments tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center" data-fluid-glass role="group" aria-label="样张来源">
          <AnimatedSelection />
          <button v-for="opt in SCOPE_OPTS" :key="opt.v" class="filter-pill" :class="{active:scope===opt.v}" type="button" :aria-pressed="scope===opt.v" @click="scope=opt.v">{{ opt.l }}</button>
        </div>
        <button v-if="hasFilters && !albumsOpen" class="btn btn-quiet btn-sm" type="button" @click="resetFromControl">清除筛选</button>
      </div>
      <details v-show="!albumsOpen" class="showcase-filters" @toggle="onFilterDisclosure">
        <StudioDisclosureSummary><span>细选画册</span><span class="filter-summary">{{ filterSummary }}</span></StudioDisclosureSummary>
        <div class="filter-details" data-disclosure-content>
          <div v-if="filtersVisited" class="filter-group filter-dropdowns tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center">
            <label for="showcaseTypeSelect">作品类型
              <StudioSelect id="showcaseTypeSelect" v-model="typeFilter" label="筛选作品类型"
                :options="typeOptions" /></label>
            <label for="showcaseCharSelect">角色筛选
              <StudioSelect id="showcaseCharSelect" v-model="charFilter" label="筛选角色"
                :options="characterOptions" /></label>
          </div>
          <div class="rating-options"><span>内容分级</span><div class="filter-group studio-segments studio-segments--compact tw:flex tw:gap-s-1 tw:flex-wrap tw:items-center" data-fluid-glass role="group" aria-label="内容分级">
            <AnimatedSelection />
            <button v-for="opt in RATING_OPTS" :key="opt.v" class="filter-pill" :class="{active:ratingFilter===opt.v}" type="button" :aria-pressed="ratingFilter===opt.v" @click="ratingFilter=opt.v">{{ opt.l }}</button>
          </div></div>
        </div>
      </details>
    </div>

    <!-- Cached entries stay in place during background revalidation. -->
    <div v-if="entries.length && reloadError" class="showcase-load-status" role="status"><ArchiveIcon name="warning" /><span>{{ reloadError }}</span><button v-if="!manifestLoading" class="btn btn-quiet btn-sm" type="button" @click="loadManifest(true)">重试</button></div>
    <div v-show="albumsOpen" v-content-motion:up.defer="albumsOpen" ref="albumRoot" class="showcase-album-overview" tabindex="-1">
      <ShowcaseAlbums v-if="albumsOpen && albums.length && !unavailable" :albums="albums" :selected="albumSelection" :thumb-src="thumbSrc" :image-src="entry => assets.imageUrl(entry.id)" :aria-busy="manifestLoading" @select="openAlbum" />
      <ShowcaseLoadingGrid v-if="manifestLoading && !entries.length" albums />
      <ArchiveStatePanel v-else-if="unavailable || (!manifestLoading && !albums.length)" compact heading-level="h3" :character="activeStudioCharacter" :kind="unavailable ? 'error' : 'empty'" :title="unavailable ? '画册读取失败' : '暂未收录画册'"><button class="btn btn-ghost" type="button" @click="showImages">返回样张展墙</button></ArchiveStatePanel>
    </div>
    <div v-show="!albumsOpen" v-content-motion:up.defer="!albumsOpen" class="showcase-image-browse">
    <div ref="imageHeading" class="showcase-results-heading" tabindex="-1"><div class="showcase-result-location"><button v-if="selectedAlbum || typeFilter !== 'all'" type="button" class="showcase-album-back" @click="showAlbums"><ArchiveIcon name="chevron-down" />返回画册</button><h2>{{ selectedAlbum?.title || (typeFilter === 'all' ? '全部样张' : typeLabel(typeFilter)) }}</h2></div><span class="result-meta" id="resultMeta" role="status"><strong>{{ paged.length }}</strong> / {{ filtered.length }}</span></div>
    <ArchiveStatePanel
      v-if="unavailable"
      class="empty empty-block"
      kind="error"
      heading-level="h3"
      :character="activeStudioCharacter"
      title="展示素材暂未连接"
      message="请确认离线素材包已正确导入，或先浏览灵感场景。"
    >
      <button class="btn btn-primary" type="button" @click="loadManifest(true)">重新加载画册</button>
      <RouterLink class="btn btn-ghost" to="/scene-explorer">先逛灵感场景</RouterLink>
    </ArchiveStatePanel>

    <ShowcaseLoadingGrid v-else-if="manifestLoading && !entries.length" />

    <ArchiveStatePanel
      v-else-if="!filtered.length"
      heading-level="h3"
      :character="activeStudioCharacter"
      :kind="entries.length ? 'filtered' : 'empty'"
      :title="entries.length ? '没有匹配的参考样张' : '画册暂未收录样张'"
    >
      <template v-if="activeStudioCharacter" #chibi><AtelierEmptyArt :character="activeStudioCharacter" variant="chibi" /></template>
      <button v-if="hasFilters" class="btn btn-primary" type="button" @click="resetFromControl">重置筛选</button>
      <RouterLink v-else class="btn btn-primary" to="/scene-explorer">去逛灵感场景</RouterLink>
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
      <button class="btn btn-ghost load-more" type="button" @click="loadMore">加载更多 (+{{ filtered.length - paged.length }})</button>
    </div>
    </div>

    <!-- 查看器 dialog -->
    <Teleport to="body">
      <!-- 必须用 showModal() 打开（见 openViewer）：设 open 属性只是非模态 dialog，
           没有 top layer、没有 ::backdrop，背景不 inert，Tab 能直接跑到下面的网格里 -->
      <dialog ref="dialogEl" class="art-viewer showcase-viewer" :class="{ 'info-open': viewerInfoOpen }" data-image-transition aria-label="样张查看器" @click.self="closeViewer" @cancel.prevent="viewerInfoOpen ? closeViewerInfo() : closeViewer()">
        <template v-if="viewerMounted && currentEntry">
          <ArtworkViewerStage :items="filtered" :index="currentIdx" :active="viewerMounted && !viewerClosing" :original="originalViewer"
            :src="imgSrc(currentEntry)" :preview-src="viewerSurface.previewSrc.value" :thumbnail-for="thumbSrc" :title="entry => entry.title"
            @select="openViewer(filtered[$event].id)" @close="closeViewer" @toggle-original="toggleOriginalViewer" @dismiss-info="closeViewerInfo"
            @error="viewerImageFailed = true" @close-button="viewerClose = $event">
            <template #tools><button ref="viewerInfoToggle" class="viewer-info-toggle" data-fluid-glass="clear" v-glass-optics type="button" aria-label="作品信息" aria-controls="showcase-viewer-info" :aria-expanded="viewerInfoOpen" @click="openViewerInfo"><ArchiveIcon name="info" /></button></template>
          </ArtworkViewerStage>
          <aside id="showcase-viewer-info" ref="viewerInfoEl" class="viewer-info" :style="viewerCharacterStyle" :inert="narrowViewer && !viewerInfoOpen" :aria-hidden="narrowViewer && !viewerInfoOpen ? true : undefined" aria-labelledby="showcase-viewer-title">
            <header class="viewer-info-header"><span class="viewer-kicker">参考画册</span><button ref="viewerInfoClose" class="viewer-info-close" type="button" @click="closeViewerInfo"><ArchiveIcon name="close" />关闭信息</button></header>
            <div class="viewer-info-body">
            <h2 id="showcase-viewer-title" class="viewer-title">{{ currentEntry.title }}</h2>
            <div class="viewer-meta">
              <span class="viewer-character-badge"><span class="viewer-character-dot" aria-hidden="true" /><span>{{ charLabel(currentEntry.char) }}</span></span>
              <span>{{ ratingLabel(currentEntry.rating) }}</span>
              <span>{{ currentEntry.category }}</span>
            </div>
            <blockquote v-if="viewerStory" class="viewer-story viewer-story-quote">{{ viewerStory }}</blockquote>
            <button v-if="viewerDetailsFailed" type="button" class="btn btn-ghost btn-sm" @click="viewerDetailsAttempt++">重试读取作品详情</button>
            <div class="viewer-actions">
              <template v-if="destinationError">
                <span role="status">{{ destinationError }}</span>
                <button type="button" class="btn btn-ghost" @click="retryDestination">重试</button>
              </template>
              <span v-else-if="!workspaceTarget" role="status">正在读取角色场景…</span>
              <StudioTooltip v-else :content="viewerClosing ? null : workspaceTarget.hint">
                <RouterLink class="btn btn-primary" :to="workspaceTarget.to"><ArchiveIcon name="spark" /> {{ workspaceTarget.label }}</RouterLink>
              </StudioTooltip>
            </div>
            <details v-if="viewerMeta" class="viewer-details"><StudioDisclosureSummary>创作参数</StudioDisclosureSummary><dl class="viewer-record viewer-meta-gen" data-disclosure-content>
              <div v-if="viewerMeta.engine"><dt>引擎</dt><dd>{{ viewerMeta.engine }}</dd></div>
              <div v-if="viewerMeta.checkpoint"><dt>底模</dt><dd>{{ viewerMeta.checkpoint }}</dd></div>
              <div v-if="viewerMeta.model"><dt>模型</dt><dd>{{ viewerMeta.model }}</dd></div>
              <div v-if="viewerMeta.loraId"><dt>LoRA</dt><dd>{{ viewerMeta.loraId }}<template v-if="viewerMeta.loraVersion"> · v{{ viewerMeta.loraVersion }}</template></dd></div>
              <div v-if="viewerMeta.seed !== undefined"><dt>Seed</dt><dd class="mono">{{ viewerMeta.seed }}</dd></div>
              <div v-if="viewerMeta.steps !== undefined"><dt>步数</dt><dd class="mono">{{ viewerMeta.steps }}</dd></div>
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
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import '@/assets/css/viewer.css'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import AtelierEmptyArt from '@/components/visual/AtelierEmptyArt.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import ArtworkViewerStage, { prewarmArtworkViewer } from '@/components/gallery/ArtworkViewerStage.vue'
import { scheduleIdlePrewarm } from '@/utils/asyncPanelCache'
import GalleryVirtualRows from '@/components/gallery/GalleryVirtualRows.vue'
import { buildMasonryGroups, useMasonryColumns } from '@/composables/gallery/useGalleryListMotion'
import type { ShowcaseEntry } from '@/utils/showcaseManifest'
import ShowcaseAlbums from '@/components/showcase/ShowcaseAlbums.vue'
import ShowcaseSampleCard from '@/components/showcase/ShowcaseSampleCard.vue'
import ShowcaseLoadingGrid from '@/components/showcase/ShowcaseLoadingGrid.vue'
import { useShowcaseView } from '@/composables/useShowcaseView'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'

const StudioSelect = defineAsyncComponent(() => import('@/components/ui/StudioSelect.vue'))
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
  typeOptions, characterOptions, filtered, paged, listRoot,
  currentIdx, currentEntry, viewerStory, viewerMeta, viewerDetailsFailed, viewerDetailsAttempt,
  destinationError, retryDestination, workspaceTarget,
  openViewer, toggleOriginalViewer, closeViewer, openRandom, resetFromControl, loadManifest,
} = useShowcaseView()
// Warm only the viewer code once the grid exists. Originals still load on demand.
watch(listRoot, (grid, _, onCleanup) => {
  if (grid) onCleanup(scheduleIdlePrewarm([() => {
    if (grid.isConnected) prewarmArtworkViewer()
  }], 120))
})
const { columnCount } = useMasonryColumns(listRoot)
const showcaseRatio = (entry: ShowcaseEntry) =>
  (entry.thumbWidth || entry.width || 3) / (entry.thumbHeight || entry.height || 4)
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
.showcase-filters { margin:0; min-width:min(100%,160px); max-width:100%; }
.showcase-filters[open] { flex-basis:100%; }
.showcase-filters > summary { gap:var(--s-3); min-height:var(--control-height); @apply tw:text-secondary tw:text-label; }
.showcase-filters > summary > span:first-child { @apply tw:shrink-0 tw:font-semibold; }
.filter-summary { margin-inline-start:auto; @apply tw:overflow-hidden tw:text-ellipsis tw:whitespace-nowrap tw:text-muted; }
.filter-summary + :deep(.studio-disclosure-chevron) { margin-inline-start:0; }
.showcase-filters > summary:focus-visible { outline:none; box-shadow:var(--focus-shadow); @apply tw:rounded-sm; }
.filter-details { @apply tw:flex tw:flex-wrap; align-items:end; gap:var(--s-4); padding:var(--s-3) 0 0; border-top:1px solid var(--border-soft); }
.filter-dropdowns { @apply tw:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); flex:1 1 320px; @apply tw:min-w-0 tw:gap-s-3 tw:items-center; }
.filter-dropdowns label,.rating-options { @apply tw:grid tw:min-w-0 tw:gap-s-2 tw:text-secondary tw:text-label-xs; }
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

/* 按原始比例分配行宽：横图获得更多空间，同一行画面等高；DOM 与键盘顺序不变。 */
.showcase-grid { --showcase-row-height:calc(340px * var(--desktop-layout-scale,1)); display:flex; flex-wrap:wrap; gap:var(--workspace-panel-gap,var(--s-4)); align-items:start; }
.showcase-grid > :deep(.sample),.showcase-grid > :deep(.showcase-skeleton-card) { flex:var(--sample-grow,.75) 1 calc(var(--showcase-row-height,320px) * var(--sample-grow,.75)); max-width:100%; }
.showcase-grid > :deep(.sample:nth-child(n+9)) { content-visibility:auto; contain-intrinsic-size:auto none auto calc(var(--showcase-row-height, 340px) + 76px); }
@supports not (content-visibility: auto) {
  .showcase-grid > :deep(.sample:nth-child(n+9)) { contain:layout style paint; }
}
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
