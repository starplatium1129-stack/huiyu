<template>
  <article class="gallery-shell gallery-page" ref="shellEl" :style="{ '--gallery-dock-height': `${selectionDockHeight}px` }">
    <header class="gallery-intro" data-route-arrive>
      <div class="gallery-heading-copy">
        <h1 class="gallery-title" data-screentone-furniture>{{ g('title') }}</h1>
        <nav v-if="(projectFilter || characterFilter) && !trashMode && !albumsOpen" class="gallery-breadcrumb" :aria-label="g('breadcrumb')">
          <button type="button" @click="showAlbumOverview(projectFilter ? 'albums' : 'characters')">{{ projectFilter ? g('backToAlbums') : g('backToCharacters') }}</button>
          <ArchiveIcon name="chevron-down" />
          <span aria-current="page">{{ collectionTitle }}</span>
        </nav>
      </div>
      <div class="tw:flex tw:items-center tw:flex-wrap tw:gap-s-2">
        <GalleryBackupTools />
        <RouterLink class="btn btn-primary gallery-create" to="/prompt-builder">
          <ArchiveIcon name="spark" />{{ g('create') }}
        </RouterLink>
      </div>
    </header>

    <div class="gallery-toolbar" data-fluid-glass="regular" data-liquid-only v-glass-optics :aria-label="g('artworkFilters')" data-reveal>
      <div class="gallery-browse-controls studio-segments" role="group" :aria-label="g('browse')">
      <AnimatedSelection />
      <button class="gallery-filter" :class="{ active: !albumsOpen && !favoriteOnly && !trashMode && !projectFilter && !characterFilter }" type="button"
        :aria-pressed="!albumsOpen && !favoriteOnly && !trashMode && !projectFilter && !characterFilter" @click="trashMode && toggleTrashMode(); showAllWorks()">{{ g('all') }}</button>
      <button class="gallery-filter" type="button" :class="{ active: (albumsOpen && albumSection === 'characters') || (!albumsOpen && !!characterFilter && !projectFilter) }" :aria-pressed="(albumsOpen && albumSection === 'characters') || (!albumsOpen && !!characterFilter && !projectFilter)" @pointerenter="prewarmAlbumOverview" @focus="prewarmAlbumOverview" @click="showAlbumOverview('characters')"><ArchiveIcon name="character" />{{ g('byCharacter') }} <span>{{ galleryDirectoryPending ? "…" : characterAlbums.length }}</span></button>
      <button class="gallery-filter" type="button" :class="{ active: (albumsOpen && albumSection === 'albums') || (!albumsOpen && !!projectFilter) }" :aria-pressed="(albumsOpen && albumSection === 'albums') || (!albumsOpen && !!projectFilter)" @pointerenter="prewarmAlbumOverview" @focus="prewarmAlbumOverview" @click="showAlbumOverview('albums')"><ArchiveIcon name="book" />{{ g('byAlbum') }} <span>{{ galleryDirectoryPending ? "…" : albums.length }}</span></button>
      <button v-show="!albumsOpen" ref="favoriteFilter" class="gallery-filter" @keydown.enter="$event.repeat && $event.preventDefault()" :class="{ active: favoriteOnly && !trashMode }" type="button" :aria-pressed="favoriteOnly && !trashMode" @click="favoriteOnly = trashMode || !favoriteOnly; trashMode && toggleTrashMode()">
        <ArchiveIcon name="love" /> {{ g('favorites') }} {{ galleryDirectoryPending ? "…" : favoriteCount }}{{ galleryIndexLoading && !galleryDirectoryPending ? '+' : '' }}
      </button>
      </div>
      <StudioSearch v-show="!albumsOpen && !trashMode" v-model="searchQuery" class="gallery-search-field" :label="g('search')" :placeholder="g('searchPlaceholder')" />
      <GalleryRefinement v-if="!trashMode" v-show="!albumsOpen" ref="refinement"
        :filters="filterSnapshot" :projects="projectOptions" :characters="characterOptions" :tags="tagOptions"
        :generation-options="generationOptions" :smart-rule="currentSmartRule" :character-name="characterName"
        :directory-loading="galleryDirectoryPending" :disabled="galleryLoading || !!galleryError || saving" :project-unavailable="projectUnavailable"
        @apply="applyFilterSnapshot" @reset="resetGalleryFilters" @save="newSmartAlbum" @edit="editSmartAlbum(projectFilter)" />
    </div>
    <div v-show="albumsOpen" v-content-motion:[albumMotionDir].defer="albumsOpen && albumSection" ref="albumRoot" class="gallery-album-overview" tabindex="-1">
      <AsyncPanel v-if="visitedPanels.albums" :loader="loadAlbumOverview" cache-key="gallery:albums" skeleton="cards" :label="g('albumOverview')" v-slot="{ component }"><component :is="component" @vue:mounted="collections.albumPanelMounted" :albums="albumSection === 'characters' ? characterAlbums : albums" :selected-id="selection" :characters="albumSection === 'characters'" :loading="galleryLoading" :index-loading="galleryIndexLoading" :error="galleryError" :busy="saving" :has-history="!!libraryTotal" @select="openCollection" @edit="editSmartAlbum" @remove="removeSmartAlbum" @smart="newSmartAlbum" @manual="startAlbumSelection" @retry="loadGalleryStorage" @images="showAllWorks" @visible="visibleAlbumIds = $event" /></AsyncPanel>
    </div>
    <div v-show="!albumsOpen" v-content-motion:[browseMotionDir].defer="!albumsOpen && (trashMode ? 'trash' : 'works')" class="gallery-image-browse">
    <div ref="imageHeading" class="gallery-summary" aria-live="polite" tabindex="-1">
      <span class="gallery-count"><strong>{{ trashMode ? g('trash') : collectionTitle }}</strong><template v-if="galleryCountParts">{{ galleryCountParts.before }}<StudioRollingNumber :value="galleryCountParts.value" />{{ galleryCountParts.after }}</template><template v-else>{{ galleryCountText }}</template></span>
      <div class="gallery-manage-controls" role="group" :aria-label="g('manage')">
        <button v-if="!trashMode" ref="selectionToggle" class="gallery-filter gallery-select-toggle" type="button" :class="{ active: selectMode }" :aria-pressed="selectMode" :disabled="!selectMode && !visible.length" @click="toggleSelectMode"><ArchiveIcon name="pin" />{{ selectMode ? g('stopSelecting') : g('select') }}</button>
        <button class="gallery-filter gallery-trash-toggle" type="button" :class="{ active: trashMode }" :aria-pressed="trashMode" @click="selectMode && toggleSelectMode(); toggleTrashMode()"><ArchiveIcon name="trash" />{{ !trashLoading && !trashError && trashItems.length ? g('trashWithCount', { count: trashItems.length }) : g('trash') }}</button>
      </div>
    </div>

    <div ref="selectionDock" class="gallery-selection-dock" :data-fluid-glass="selectMode ? 'clear' : undefined" v-glass-optics="selectMode">
    <FluidTransition small panel=".gallery-bulkbar">
    <div v-if="selectMode" class="gallery-bulkbar" role="region" :aria-label="g('bulkActions')">
      <span class="gallery-bulk-count" aria-live="polite"><ArchiveIcon name="success" />{{ g('selected') }} <strong><StudioRollingNumber :value="selectedIds.size" /></strong><span>/ <StudioRollingNumber :value="visible.length" /></span></span>
      <span class="gallery-bulk-actions">
        <button class="btn btn-primary btn-sm" type="button" :disabled="selectedIds.size < 2 || selectedIds.size > 4" @pointerenter="prewarmCompare" @focus="prewarmCompare" @click="compareSelected">{{ g('compareSelected') }}</button>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="!selectedIds.size || bulkDownloading || downloading" :aria-busy="bulkDownloading || undefined" @click="bulkDownload">
          <ArchiveIcon name="download" />{{ bulkDownloading && bulkDownloadProgress ? g('downloadingBatch', bulkDownloadProgress) : g('downloadSelected', { count: selectedIds.size }) }}
        </button>
        <StudioCheckbox :checked="allVisibleSelected" :indeterminate="!allVisibleSelected && visible.some(item => selectedIds.has(item.id))"
          :disabled="!visible.length || galleryIndexLoading || !!galleryError" :label="g('selectAllLabel')" @update:checked="selectAllVisible">{{ galleryIndexLoading ? g('loading') : g('selectAll') }}</StudioCheckbox>
        <!-- Keep the confirmation opener focusable while busy; bulkDelete guards re-entry. -->
        <button class="btn btn-danger btn-sm" type="button" :disabled="!selectedIds.size" :aria-disabled="bulkDeleting || undefined"
          @click="bulkDelete">{{ bulkDeleting ? g('processing') : g('moveCountToTrash', { count: selectedIds.size }) }}</button>
        <button class="btn btn-ghost btn-sm" type="button" @click="finishSelection">{{ g('done') }}</button>
      </span>
    </div>
    </FluidTransition>
    <GalleryOrganization v-if="visitedPanels.organization" :active="selectMode" :ids="[...selectedIds]" :projects="projects" @changed="applyOrganizationChanges" @reconcile="loadGalleryStorage" />
    </div>

    <AsyncPanel v-if="visitedPanels.comparison" v-show="compareOpen" :loader="loadCandidateCompare" :label="g('compareArtwork')" v-slot="{ component }"><component :is="component" :open="compareOpen" :items="compareItems" :can-mark="canMarkComparison" :mark="saveComparisonMarks" :retry-marks="retryComparisonMarks" :marks-message="comparisonMarksMessage" :marks-reading="comparisonMarksReading" @close="closeComparison" /></AsyncPanel>
    <section aria-live="polite">
      <!-- Keep the trash read slots through close/reopen; deactivation releases queued reads and previews. -->
      <KeepAlive><GalleryTrashWall
        v-if="trashMode && !idleMediaSuspended"
        :column-count="columnCount"
        :trash-items="trashItems"
        :trash-busy="trashBusy"
        :trash-clearing="trashClearing"
        :trash-loading="trashLoading" :trash-error="trashError" @reload="loadTrash"
        @clear="clearTrash"
        @restore="restoreTrashItem"
        @back-to-gallery="toggleTrashMode()"
      /></KeepAlive>
      <template v-if="!trashMode">
      <StudioPageSkeleton
        v-if="galleryLoading"
        class="gallery-loading-wall"
        variant="gallery"
        :label="g('loadingArchive')"
      />
      <ArchiveStatePanel
        v-if="galleryError"
        kind="error"
        heading-level="h2"
        :character="activeStudioCharacter"
        :compact="!!history.length"
        :title="g('archiveFailed')"
        :message="galleryError"
      >
        <button class="btn btn-primary" type="button" @click="loadGalleryStorage">{{ g('retry') }}</button>
      </ArchiveStatePanel>
      <ArchiveStatePanel
        v-if="!galleryLoading && !galleryError && !libraryTotal"
        kind="empty"
        heading-level="h2"
        :character="activeStudioCharacter"
        :title="g('emptyWall')"
      >
        <template #illustration><img class="gallery-empty-art" :src="galleryEmptyArt" width="1774" height="887" alt="" aria-hidden="true" draggable="false" /></template>
        <RouterLink class="btn btn-primary" to="/prompt-builder">{{ g('startDrawing') }}</RouterLink>
      </ArchiveStatePanel>
      <ArchiveStatePanel
        v-else-if="!galleryLoading && libraryTotal && !visible.length"
        kind="filtered"
        heading-level="h2"
        :character="activeStudioCharacter"
        :title="galleryIndexLoading ? g('findingMore') : favoriteOnly ? g('emptyFavorites') : g('emptyFilters')"
        :message="favoriteOnly ? g('favoriteHint') : undefined"
      >
        <button class="btn btn-primary" type="button" @click="resetGalleryFilters">{{ favoriteOnly ? g('showAll') : g('resetFilters') }}</button>
      </ArchiveStatePanel>
      <div v-else-if="!galleryLoading && visible.length" class="gallery-wall" data-route-arrive>
        <template v-for="group in masonryGroups" :key="group.key">
          <h2 class="gallery-section">{{ group.key }}</h2>
            <GalleryVirtualRows
              :rows="group.rows" :ratio-of="ratioOf" :enabled="visible.length >= 120"
              :defer-offscreen="visible.length >= 60" @rendered="scheduleWallScan"
            >
              <template #default="{ item }">
              <GalleryArtworkCard
                :key="item.id" :item="item"
                :title="cardLabels.get(item.id)!.title" :character="cardLabels.get(item.id)!.character"
                :character-accent="cardLabels.get(item.id)!.accent"
                :formatted-date="cardLabels.get(item.id)!.date" :ratio="ratioOf(item)"
                :thumb-urls="thumbUrls" :card-urls="cardUrls"
                :cors="runtimeResourceCors()" :missing="missingImageIds.has(item.id)"
                :selection-mode="selectMode" :selected="selectedIds.has(item.id)"
                :confirming-delete="pendingDeleteId === item.id" :deleting="deletingIds.has(item.id)"
                @select="toggleSelect(item.id, $event)" @open="openCardWithTransition(indexOf(item), $event)"
                @pointerenter.passive="onCardHover($event)" @pointerdown.passive="onCardPress"
                @favorite="toggleCardFavorite(item)" @request-delete="pendingDeleteId = item.id" @cancel-delete="pendingDeleteId = null"
                @delete="confirmDelete(item)" @measure="measure(item, $event)" @load="onHdLoad(item, $event)" @retry="retryCardImage(item)"
                @thumbnail-error="discardBrokenThumbnail(item)" @image-error="discardBrokenDerivative(item)"
              />
              </template>
            </GalleryVirtualRows>
        </template>
        <!-- 分页哨兵：进入视口即追加下一页（作品很多时避免一次性铺满 DOM） -->
        <div v-if="hasMoreToRender" ref="sentinelEl" class="gallery-more" role="status">
          {{ g('loadMore', { shown: pagedVisible.length, total: visibleTotal }) }}
        </div>
      </div>
      </template>
    </section>

    </div>
    <AsyncPanel v-if="visitedPanels.editor" v-show="editorOpen" :loader="loadAlbumEditor" :label="g('editSmartAlbum')" v-slot="{ component }"><component :is="component" v-model:open="editorOpen" v-model:title="editorTitle" v-model:rule="editorRule" :editing="!!editing" :busy="saving" :error="albumError" :count="previewCount" :preview-loading="previewLoading" :preview-error="previewError" :characters="characterOptions" :tags="tagOptions" :projects="manualProjects" :covers="previewCovers" @save="saveSmartAlbum" /></AsyncPanel>
    <!-- 沉浸查看器（Teleport 渲染到 body；放在根元素内保持单根，
         否则多根组件不会继承 AppLayout 注入的 route-view class） -->
    <Teleport to="body">
      <FluidTransition :surface="viewerSurface" @after-leave="finishViewerClose">
        <div
          v-show="viewerIndex >= 0"
          class="art-viewer"
          data-image-transition
          :class="{ open: viewerIndex >= 0, 'info-open': infoOpen }"
          role="dialog"
          aria-modal="true"
          :aria-hidden="viewerIndex >= 0 ? 'false' : 'true'"
          :aria-label="v('viewer')"
          ref="viewerEl"
        >
      <component :is="viewerStageComp" v-if="displayedCurrent && viewerStageComp" :total="visibleTotal" :items="visible" :index="displayedIndex" :active="viewerIndex >= 0 && !idleMediaSuspended" :original="originalViewer"
        :src="viewerUrl" :preview-src="viewerSurface.previewSrc.value" :card-urls="cardUrls" :thumb-urls="thumbUrls" :neighbor-urls="neighborPreviews" :load-failed="viewerLoadFailed" :reload="retryViewerImage"
        :labels="viewerLabels" :title="(item: ArtworkRecord) => sceneTitle(item.scene, item)" @select="openViewer" @close="closeViewer" @close-button="closeBtn = $event"
        @toggle-original="toggleOriginalViewer" @dismiss-info="closeInfoDrawer">
        <template v-if="(compareMode && hasComparableImage && viewerUrl) || (gestureViewer && current)" #image>
          <div v-if="compareMode && hasComparableImage && viewerUrl" class="viewer-compare-host">
            <ImageCompareSlider
              :before-src="parentImageUrl || thumbUrls.get(String(current!.id)) || ''"
              :after-src="viewerUrl"
              :before-label="parentImageLabel"
              :after-label="v('currentImage')"
            />
            <p v-if="parentImageStatus.message" class="viewer-compare-notice" role="status"><span>{{ parentImageStatus.message }}</span><button v-if="parentImageStatus.failed" class="btn btn-ghost btn-sm" type="button" @click="retryComparisonOriginal">{{ v('retryOriginal') }}</button></p>
          </div>
          <component :is="PhotoSwipeStage" v-else-if="gestureViewer && current && !idleMediaSuspended" :items="visible" :index="displayedIndex" @change="viewerIndex >= 0 && openViewer($event)" @error="failGesture" />
        </template>
        <template #tools>
        <StudioTooltip v-if="hasComparableImage && viewerUrl" :content="compareMode ? v('endCompare') : v('startCompare')">
          <button class="viewer-compare-toggle" data-fluid-glass="clear" data-liquid-only v-glass-optics :class="{ active: compareMode }" type="button" :aria-pressed="compareMode" @click="compareMode = !compareMode">
            <ArchiveIcon name="spark" /> {{ v('compare') }}
          </button>
        </StudioTooltip>
        <button ref="infoToggleBtn" class="viewer-info-toggle" data-fluid-glass="clear" v-glass-optics type="button" :aria-label="v('artworkInfo')" aria-controls="viewer-info" :aria-expanded="infoOpen" @click="toggleInfoDrawer"><ArchiveIcon name="info" /></button>
        </template>
      </component>

      <aside
        id="viewer-info"
        ref="infoEl"
        class="viewer-info"
        v-if="displayedCurrent"
        :style="viewerCharacterStyle"
        :inert="infoDrawerHidden"
        :aria-hidden="infoDrawerHidden ? 'true' : undefined"
        aria-labelledby="viewer-info-title"
      >
        <header class="viewer-info-header">
          <div class="viewer-kicker">{{ v('workNumber', { number: (viewerIndex >= 0 ? viewerIndex : displayedIndex) + 1 }) }}</div>
          <button ref="infoCloseBtn" class="viewer-info-close" type="button" @click="closeInfoDrawer">
            <ArchiveIcon name="close" /><span>{{ v('closeInfo') }}</span>
          </button>
        </header>
        <div class="viewer-info-body">
        <h2 id="viewer-info-title" tabindex="-1" v-content-motion="viewerIndex < 0 ? false : displayedCurrent.id" class="viewer-title">{{ sceneTitle(displayedCurrent.scene, displayedCurrent) }}</h2>
        <div class="viewer-meta">
          <span class="viewer-character-badge"><span class="viewer-character-dot" aria-hidden="true" /><span>{{ characterName(displayedCurrent.character, displayedCurrent) }}</span></span>
          <span class="viewer-date-meta">{{ formatDate(stamp(displayedCurrent)) }}</span>
        </div>
        <blockquote v-if="displayedCurrent.story" class="viewer-story viewer-story-quote">{{ displayedCurrent.story }}</blockquote>
        <div class="viewer-actions viewer-primary-actions" :aria-label="v('actions')">
          <StudioFavoriteButton class="btn btn-ghost" :active="!!displayedCurrent.favorite" :label="displayedCurrent.favorite ? v('removeFavorite') : v('addFavorite')"
            :class="{ 'btn-favorite-on': displayedCurrent.favorite }"
            :aria-pressed="!!displayedCurrent.favorite"
            @click="toggleFavorite(displayedCurrent)">
            <span>{{ displayedCurrent.favorite ? v('removeFavorite') : v('addFavorite') }}</span>
          </StudioFavoriteButton>
          <button class="btn btn-ghost" type="button" :disabled="downloading" :aria-busy="downloading" @click="downloadCurrent"><ArchiveIcon name="download" />{{ downloading ? v('preparingDownload') : v('downloadOriginal') }}</button>
          <RouterLink v-if="displayedCurrent.engine !== 'manga-screen' && displayedCurrent.engine !== 'qwen-image'" class="btn btn-primary viewer-remix" :to="`/prompt-builder?remix=${encodeURIComponent(displayedCurrent.id || '')}`"><ArchiveIcon name="spark" /> {{ v('remix') }}</RouterLink>
          <RouterLink v-if="displayedCurrent.image_id" class="btn btn-ghost" :to="{ path: '/prompt-builder', query: { editor: 'qwen', artwork: displayedCurrent.id } }"><ArchiveIcon name="image" />{{ v('qwenEdit') }}</RouterLink>
          <RouterLink class="btn btn-ghost" :to="{ path: '/studio-projects', query: { artwork: String(displayedCurrent.id), idType: typeof displayedCurrent.id } }"><ArchiveIcon name="folder" />{{ v('toProject') }}</RouterLink>
          <MangaScreenLauncher :source-url="viewerUrl" :artwork="displayedCurrent" :disabled="!viewerUrl || viewerLoadFailed" @saved="loadGalleryStorage" />
        </div>
        <section class="viewer-section" :aria-label="v('artworkInfo')">
          <h3>{{ v('artworkInfo') }}</h3>
          <dl class="viewer-record">
            <div><dt>{{ v('dimensions') }}</dt><dd>{{ displayedCurrent.size || (displayedCurrent.width && displayedCurrent.height ? `${displayedCurrent.width} × ${displayedCurrent.height}` : v('missingValue')) }}</dd></div>
            <div><dt>{{ v('version') }}</dt><dd>v{{ displayedCurrent.version || 1 }}</dd></div>
          </dl>
          <GalleryArtworkTags :artwork="displayedCurrent" @filter="filterByTag" />
        </section>
        <details class="viewer-details" :key="displayedCurrent.id">
          <StudioDisclosureSummary><span class="viewer-disclosure-copy">{{ v('parameters') }}<small>{{ v('viewRecipe') }}</small></span></StudioDisclosureSummary>
          <div data-disclosure-content>
          <div class="viewer-facts">
          <div class="viewer-fact" v-for="f in facts" :key="f.label">
            <small>{{ f.label }}</small>
            <strong>{{ f.value || '—' }}</strong>
          </div>
          </div>
          <div class="viewer-prompt">{{ displayedCurrent.prompt || v('noPrompt') }}</div>
          </div>
        </details>
        <details class="viewer-details viewer-more" :key="`tools-${displayedCurrent.id}`">
          <StudioDisclosureSummary><span class="viewer-disclosure-copy">{{ v('moreActions') }}<small>{{ v('moreActionDetails') }}</small></span></StudioDisclosureSummary>
          <div class="viewer-actions" data-disclosure-content>
          <RouterLink v-if="displayedCurrent.engine !== 'manga-screen' && displayedCurrent.engine !== 'qwen-image'" class="btn btn-ghost" :to="`/prompt-builder?regen=${encodeURIComponent(displayedCurrent.id || '')}`">{{ v('rerun') }}</RouterLink>
          <RouterLink v-if="displayedCurrent.engine === 'qwen-image' && typeof displayedCurrent.taskId === 'string'" class="btn btn-ghost" :to="{ path: '/prompt-builder', query: { editor: 'qwen', job: displayedCurrent.taskId } }">{{ v('qwenJob') }}</RouterLink>
          <button data-gesture-toggle class="btn btn-ghost" type="button" :aria-pressed="gestureViewer" :aria-busy="gestureLoading" @click="toggleGesture">{{ gestureLoading ? v('cancelGesture') : gestureViewer ? v('backToViewer') : v('gestureView') }}</button>
          <p v-if="gestureLoading" class="gallery-gesture-feedback" role="status">{{ v('preparingGesture') }}</p>
          <div v-if="gestureError" class="gallery-gesture-feedback"><span role="alert">{{ v('gestureUnavailable') }}</span><button class="btn btn-ghost btn-sm" type="button" @click="toggleGesture">{{ v('retry') }}</button></div>
          <StudioCopyButton class="btn btn-ghost" :label="v('copyPrompt')" :action="copyPrompt" :content-key="String(displayedCurrent.id)" :disabled="!displayedCurrent.prompt" />
          <button v-if="pendingDeleteId !== displayedCurrent.id" class="btn btn-ghost btn-danger" type="button"
            @click="pendingDeleteId = displayedCurrent.id">{{ v('deleteWork') }}</button>
          <template v-else>
            <button class="btn btn-danger" type="button" :disabled="deleting"
              @click="confirmDelete(displayedCurrent)">{{ deletingIds.has(displayedCurrent.id) ? v('movingToTrash') : v('moveToTrash') }}</button>
            <button class="btn btn-ghost" type="button" :disabled="deleting"
              @click="pendingDeleteId = null">{{ v('cancel') }}</button>
          </template>
          </div>
        </details>
        </div>
      </aside>
        </div>
      </FluidTransition>
    </Teleport>
  </article>

</template>

<script setup lang="ts">
import { galleryText as g, galleryWorkCount } from '@/i18n/gallery'
import type { galleryViewerText } from '@/i18n/galleryViewer'
import '@/assets/css/viewer.css'
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, shallowRef, watch, type Component } from 'vue'
import type { ArtworkRecord } from '@/types/artwork'
import { runtimeResourceCors } from '@/platform/runtimeUrl'
import { contentMotion as vContentMotion } from '@/directives/contentMotion'
import { glassOptics as vGlassOptics } from '@/utils/fluidGlass'
import FluidTransition from '@/components/visual/FluidTransition.vue'
import GalleryRefinement from '@/components/gallery/GalleryRefinement.vue'
import StudioCheckbox from '@/components/ui/StudioCheckbox.vue'
import StudioSearch from '@/components/ui/StudioSearch.vue'
import AnimatedSelection from '@/components/visual/AnimatedSelection.vue'
import StudioTooltip from '@/components/ui/StudioTooltip.vue'
import StudioCopyButton from '@/components/ui/StudioCopyButton.vue'
import StudioDisclosureSummary from '@/components/ui/StudioDisclosureSummary.vue'
import StudioFavoriteButton from '@/components/ui/StudioFavoriteButton.vue'
import StudioRollingNumber from '@/components/ui/StudioRollingNumber.vue'
import GalleryArtworkCard from '@/components/gallery/GalleryArtworkCard.vue'
import GalleryVirtualRows from '@/components/gallery/GalleryVirtualRows.vue'
import GalleryArtworkTags from '@/components/gallery/GalleryArtworkTags.vue'
import AsyncPanel from '@/components/ui/AsyncPanel.vue'
import StudioPageSkeleton from '@/components/ui/StudioPageSkeleton.vue'
import ArchiveStatePanel from '@/components/visual/ArchiveStatePanel.vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import galleryEmptyOriginal from '@/assets/illustrations/atelier-gallery-1408.webp'
import { useThemeIllustration } from '@/composables/useThemeIllustration'
import { useGalleryViewController } from '@/composables/gallery/useGalleryViewController'
import { artworkIdKey } from '@/composables/gallery/galleryHelpers'
import { captureGallerySource, recordGalleryMutation, type GalleryProject } from '@/composables/gallery/galleryStorage'
import { publishGalleryProjectUpdates } from '@/composables/gallery/galleryMutations'
import type { ArtworkOrganizationChange } from '@/application/artwork/organization'
import { loadAsyncPanel, peekAsyncPanel, prefetchAsyncPanel, scheduleIdlePrewarm } from '@/utils/asyncPanelCache'

// Fetch the viewer's copy with its existing lazy stage, not the wall.
const viewerText = shallowRef<typeof galleryViewerText>()
const v: typeof galleryViewerText = (key, values) => viewerText.value?.(key, values) ?? ''
const viewerLabels = computed(() => ({ close: v('close'), previous: v('previous'), next: v('next'),
  imageFailed: v('viewerImageFailed'), orbit: v('orbitView'), zoom: v('zoomOriginal'),
}))
const loadViewerStage = () => import('@/components/gallery/GalleryViewerBundle').then(bundle => {
  viewerText.value = bundle.galleryViewerText
  return bundle
})
const loadOrbitStage = () => import('@/components/gallery/GalleryOrbitStage.vue')
const loadZoomableViewer = () => import('@/components/visual/ZoomableImageViewer.vue')
const viewerStageComp = shallowRef<Component | null>(null)
const GalleryBackupTools = defineAsyncComponent(() => import('@/components/gallery/GalleryBackupTools.vue'))
const GalleryOrganization = defineAsyncComponent(() => import('@/components/gallery/GalleryOrganization.vue'))
const GalleryTrashWall = defineAsyncComponent(() => import('@/components/gallery/GalleryTrashWall.vue'))
const MangaScreenLauncher = defineAsyncComponent(() => import('@/components/manga/MangaScreenLauncher.vue'))
const ImageCompareSlider = defineAsyncComponent(() => import('@/components/visual/ImageCompareSlider.vue'))
const loadCandidateCompare = () => import('@/components/gallery/CandidateCompare.vue')
const loadAlbumOverview = () => import('@/components/gallery/GalleryAlbumOverview.vue')
const loadAlbumEditor = () => import('@/components/gallery/GallerySmartAlbumEditor.vue')
function prewarmAlbumOverview() { prefetchAsyncPanel(loadAlbumOverview, 'gallery:albums') }
function prewarmCompare() { prefetchAsyncPanel(loadCandidateCompare) }
function prewarmViewerBundle() {
  void loadAsyncPanel(loadViewerStage).then(m => { viewerStageComp.value = m.default }).catch(() => {})
  prefetchAsyncPanel(loadOrbitStage, 'gallery:orbit-stage')
  prefetchAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer')
}
async function ensureViewerBundleReady() {
  if (viewerStageComp.value && peekAsyncPanel(loadOrbitStage, 'gallery:orbit-stage') && peekAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer')) return
  const [stageMod] = await Promise.all([
    loadAsyncPanel(loadViewerStage),
    loadAsyncPanel(loadOrbitStage, 'gallery:orbit-stage'),
    loadAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer'),
  ])
  viewerStageComp.value = stageMod.default
}
function onCardHover(event: PointerEvent) {
  if (event.pointerType !== 'touch' && !selectMode.value) prewarmViewerBundle()
}
function onCardPress() {
  if (!selectMode.value) prewarmViewerBundle()
}
function openCardWithTransition(index: number, event: MouseEvent) {
  void openFromCard(index, event, ensureViewerBundleReady)
}
let stopGalleryPrewarm = () => {}
onMounted(() => {
  stopGalleryPrewarm = scheduleIdlePrewarm([prewarmViewerBundle, prewarmAlbumOverview], 120, 60)
})
onUnmounted(() => {
  stopGalleryPrewarm()
})
const galleryEmptyArt = useThemeIllustration(galleryEmptyOriginal, 'collection')

const {
  workspace, gesture, collections, originalViewer, selectionDock, selectionDockHeight,
  retryComparisonOriginal, activeStudioCharacter, viewerCharacterStyle, cardLabels,
  toggleOriginalViewer, viewerSurface, openFromCard, visitedPanels, showAlbumOverview,
  startAlbumSelection, refinement, selectionToggle, favoriteFilter, toggleCardFavorite, finishSelection, filterByTag,
  displayedCurrent, displayedIndex, finishViewerClose,
} = useGalleryViewController()
watch(displayedCurrent, value => { if (value && !viewerStageComp.value) prewarmViewerBundle() }, { immediate: true, flush: 'sync' })

const { PhotoSwipeStage, gestureViewer, gestureLoading, gestureError, failGesture, toggleGesture } = gesture

const {
  tagOptions, characterFilter, generationOptions, filterSnapshot, applyFilterSnapshot, projectOptions,
  projectUnavailable, closeBtn, viewerEl, infoEl, infoToggleBtn, infoCloseBtn, sentinelEl, shellEl,
  countLabel, searchQuery, favoriteOnly, favoriteCount, projectFilter, projects, selectMode,
  toggleSelectMode, trashMode, toggleTrashMode, trashItems, selectedIds, visible, visibleTotal,
  libraryTotal, galleryDirectoryPending, compareSelected, selectAllVisible, allVisibleSelected, bulkDeleting, bulkDelete,
  compareOpen, compareItems, closeComparison, loadGalleryStorage, trashBusy, restoreTrashItem,
  clearTrash, trashClearing, trashLoading, trashError, loadTrash, galleryLoading, galleryIndexLoading,
  galleryError, canMarkComparison, saveComparisonMarks, retryComparisonMarks, comparisonMarksMessage,
  comparisonMarksReading, history, resetGalleryFilters, masonryGroups, scheduleWallScan, retryCardImage,
  columnCount, pendingDeleteId, ratioOf, deleting, deletingIds, confirmDelete, sceneTitle, toggleFavorite,
  toggleSelect, openViewer, indexOf, thumbUrls, measure, cardUrls, onHdLoad, missingImageIds, discardBrokenThumbnail, discardBrokenDerivative,
  formatDate, stamp, hasMoreToRender, pagedVisible, viewerIndex, idleMediaSuspended, infoOpen, infoDrawerHidden,
  toggleInfoDrawer, closeInfoDrawer, closeViewer, compareMode, hasComparableImage, viewerUrl,
  viewerLoadFailed, retryViewerImage, neighborPreviews, parentImageUrl, parentImageLabel,
  parentImageStatus, current, characterName, facts, downloadCurrent, downloading, bulkDownload, bulkDownloading, bulkDownloadProgress, copyPrompt,
} = workspace

const galleryCountText = computed(() => (
  trashMode.value
    ? (trashLoading.value ? g('reading') : trashError.value ? g('countUnknown') : galleryWorkCount(trashItems.value.length))
    : countLabel.value
))
const galleryCountParts = computed(() => {
  if (trashMode.value && (trashLoading.value || trashError.value)) return null
  const value = trashMode.value
    ? trashItems.value.length
    : (galleryIndexLoading.value || galleryError.value ? visible.value.length : visibleTotal.value)
  const text = galleryCountText.value
  const token = String(value)
  const at = text.indexOf(token)
  if (at < 0) return null
  return { before: text.slice(0, at), value, after: text.slice(at + token.length) }
})

function applyOrganizationChanges(changes: ArtworkOrganizationChange[]) {
  const source = captureGallerySource()
  try {
    const paged = Boolean(source.repository.readGalleryPage)
    const patches = new Map<string, Partial<ArtworkRecord>>()
    for (const { id, after } of changes) {
      const patch: Partial<ArtworkRecord> = {}
      if (after.project) patch.project = after.project.present && after.project.value != null ? String(after.project.value) : undefined
      if (after.collectionTags) patch.collectionTags = after.collectionTags.present ? after.collectionTags.value : undefined
      patches.set(artworkIdKey(id), patch)
      recordGalleryMutation(history, id, patch)
    }
    const loadedIds = new Set<string>()
    history.value = history.value.map(item => {
      const key = artworkIdKey(item.id)
      const patch = patches.get(key)
      if (!patch) return item
      loadedIds.add(key)
      return { ...item, ...patch }
    })
    if (paged) return

    const projectsById = new Map(projects.value.map(project => [artworkIdKey(project.id), project]))
    const updated = new Map<string, GalleryProject>()
    for (const { id, before, after } of changes) {
      const key = artworkIdKey(id)
      if (!after.memberships || !loadedIds.has(key)) continue
      const positions = new Map<string, number | undefined>()
      for (const entry of before.memberships ?? []) positions.set(artworkIdKey(entry.projectId), undefined)
      for (const entry of after.memberships) positions.set(artworkIdKey(entry.projectId), entry.position)
      for (const [projectKey, position] of positions) {
        const project = updated.get(projectKey) ?? projectsById.get(projectKey)
        if (!project) continue
        const historyIds = project.history_ids.filter(value => artworkIdKey(value) !== key)
        if (position !== undefined) historyIds.splice(position, 0, id)
        updated.set(projectKey, { ...project, history_ids: historyIds })
      }
    }
    publishGalleryProjectUpdates(projects, source, updated)
  } finally {
    source.release()
  }
}

const {
  albums, characterAlbums, albumSection, visibleAlbumIds, selection, characterOptions, manualProjects,
  collectionTitle, currentSmartRule, albumsOpen, albumRoot, imageHeading, showAllWorks, openCollection,
  editorOpen, editorTitle, editorRule, editing, saving, error: albumError, previewCount, previewLoading,
  previewError, previewCovers, newSmartAlbum, editSmartAlbum, removeSmartAlbum, save: saveSmartAlbum,
} = collections
const albumMotionDir = ref<'left' | 'right'>('right')
const browseMotionDir = ref<'left' | 'fade'>('fade')
watch([albumsOpen, albumSection], ([nextOpen, nextSection], [prevOpen, prevSection]) => {
  const rank = (open: boolean, section: string) => (!open ? 0 : section === 'characters' ? 1 : 2)
  const nextRank = rank(nextOpen, nextSection)
  const prevRank = rank(prevOpen, prevSection)
  if (nextOpen) albumMotionDir.value = nextRank >= prevRank ? 'right' : 'left'
  else browseMotionDir.value = prevOpen ? 'left' : 'fade'
}, { flush: 'sync' })
</script>

<style scoped src="@/assets/css/gallery-view.css"></style>


<style src="@/assets/css/gallery-viewer.css"></style>

<style scoped>
.gallery-gesture-feedback { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); flex-basis:100%; margin:0; color:var(--text-secondary); font:400 var(--fs-label-sm)/var(--lh-body) var(--font-sans); }
</style>
