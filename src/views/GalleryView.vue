<template>
  <article class="gallery-shell gallery-page" ref="shellEl" :style="{ '--gallery-dock-height': `${selectionDockHeight}px` }">
    <header class="gallery-intro" data-route-arrive>
      <div class="gallery-heading-copy">
        <h1 class="gallery-title" data-screentone-furniture>我的作品</h1>
        <nav v-if="(projectFilter || characterFilter) && !trashMode && !albumsOpen" class="gallery-breadcrumb" aria-label="画册位置">
          <button type="button" @click="showAlbumOverview(projectFilter ? 'albums' : 'characters')">{{ projectFilter ? '返回画册' : '返回角色' }}</button>
          <ArchiveIcon name="chevron-down" />
          <span aria-current="page">{{ collectionTitle }}</span>
        </nav>
      </div>
      <div class="tw:flex tw:items-center tw:flex-wrap tw:gap-s-2">
        <GalleryBackupTools />
        <RouterLink class="btn btn-primary gallery-create" to="/prompt-builder">
          <ArchiveIcon name="spark" />新建创作
        </RouterLink>
      </div>
    </header>

    <div class="gallery-toolbar" data-fluid-glass="regular" data-liquid-only v-glass-optics aria-label="作品筛选" data-reveal>
      <div class="gallery-browse-controls studio-segments" role="group" aria-label="浏览作品">
      <AnimatedSelection />
      <button class="gallery-filter" :class="{ active: !albumsOpen && !favoriteOnly && !trashMode && !projectFilter && !characterFilter }" type="button"
        :aria-pressed="!albumsOpen && !favoriteOnly && !trashMode && !projectFilter && !characterFilter" @click="trashMode && toggleTrashMode(); showAllWorks()">全部作品</button>
      <button class="gallery-filter" type="button" :class="{ active: (albumsOpen && albumSection === 'characters') || (!albumsOpen && !!characterFilter && !projectFilter) }" :aria-pressed="(albumsOpen && albumSection === 'characters') || (!albumsOpen && !!characterFilter && !projectFilter)" @pointerenter="prewarmAlbumOverview" @focus="prewarmAlbumOverview" @click="showAlbumOverview('characters')"><ArchiveIcon name="character" />按角色 <span>{{ galleryDirectoryPending ? "…" : characterAlbums.length }}</span></button>
      <button class="gallery-filter" type="button" :class="{ active: (albumsOpen && albumSection === 'albums') || (!albumsOpen && !!projectFilter) }" :aria-pressed="(albumsOpen && albumSection === 'albums') || (!albumsOpen && !!projectFilter)" @pointerenter="prewarmAlbumOverview" @focus="prewarmAlbumOverview" @click="showAlbumOverview('albums')"><ArchiveIcon name="book" />按画册 <span>{{ galleryDirectoryPending ? "…" : albums.length }}</span></button>
      <button v-show="!albumsOpen" class="gallery-filter" :class="{ active: favoriteOnly && !trashMode }" type="button" :aria-pressed="favoriteOnly && !trashMode" @click="favoriteOnly = trashMode || !favoriteOnly; trashMode && toggleTrashMode()">
        <ArchiveIcon name="love" /> 收藏 {{ galleryDirectoryPending ? "…" : favoriteCount }}{{ galleryIndexLoading && !galleryDirectoryPending ? '+' : '' }}
      </button>
      </div>
      <StudioSearch v-show="!albumsOpen && !trashMode" v-model="searchQuery" class="gallery-search-field" label="搜索作品" placeholder="搜索场景、角色、标签…" />
      <GalleryRefinement v-if="!trashMode" v-show="!albumsOpen" ref="refinement"
        :filters="filterSnapshot" :projects="projectOptions" :characters="characterOptions" :tags="tagOptions"
        :generation-options="generationOptions" :smart-rule="currentSmartRule" :character-name="characterName"
        :directory-loading="galleryDirectoryPending" :disabled="galleryLoading || !!galleryError || saving" :project-unavailable="projectUnavailable"
        @apply="applyFilterSnapshot" @reset="resetGalleryFilters" @save="newSmartAlbum" @edit="editSmartAlbum(projectFilter)" />
    </div>
    <div v-show="albumsOpen" v-content-motion:up.defer="albumsOpen && albumSection" ref="albumRoot" class="gallery-album-overview" tabindex="-1">
      <AsyncPanel v-if="visitedPanels.albums" :loader="loadAlbumOverview" cache-key="gallery:albums" skeleton="cards" label="画册概览" v-slot="{ component }"><component :is="component" :albums="albumSection === 'characters' ? characterAlbums : albums" :selected-id="selection" :characters="albumSection === 'characters'" :loading="galleryLoading" :index-loading="galleryIndexLoading" :error="galleryError" :busy="saving" :has-history="!!libraryTotal" @select="openCollection" @edit="editSmartAlbum" @remove="removeSmartAlbum" @smart="newSmartAlbum" @manual="startAlbumSelection" @retry="loadGalleryStorage" @images="showAllWorks" @visible="visibleAlbumIds = $event" /></AsyncPanel>
    </div>
    <div v-show="!albumsOpen" v-content-motion:fade.defer="!albumsOpen && (trashMode ? 'trash' : 'works')" class="gallery-image-browse">
    <div ref="imageHeading" class="gallery-summary" aria-live="polite" tabindex="-1">
      <span class="gallery-count"><strong>{{ trashMode ? '回收站' : collectionTitle }}</strong>{{ trashMode ? (trashLoading ? '读取中…' : trashError ? '数量待确认' : `${trashItems.length} 幅作品`) : countLabel }}</span>
      <div class="gallery-manage-controls" role="group" aria-label="管理作品">
        <button v-if="!trashMode" ref="selectionToggle" class="gallery-filter gallery-select-toggle" type="button" :class="{ active: selectMode }" :aria-pressed="selectMode" :disabled="!selectMode && !visible.length" @click="toggleSelectMode"><ArchiveIcon name="pin" />{{ selectMode ? '退出选择' : '选择' }}</button>
        <button class="gallery-filter gallery-trash-toggle" type="button" :class="{ active: trashMode }" :aria-pressed="trashMode" @click="selectMode && toggleSelectMode(); toggleTrashMode()"><ArchiveIcon name="trash" />回收站{{ !trashLoading && !trashError && trashItems.length ? `（${trashItems.length}）` : '' }}</button>
      </div>
    </div>

    <div ref="selectionDock" class="gallery-selection-dock" :data-fluid-glass="selectMode ? 'clear' : undefined" v-glass-optics="selectMode">
    <div v-if="selectMode" class="gallery-bulkbar" role="region" aria-label="批量操作">
      <span class="gallery-bulk-count" aria-live="polite"><ArchiveIcon name="success" />已选 <strong>{{ selectedIds.size }}</strong><span>/ {{ visible.length }}</span></span>
      <span class="gallery-bulk-actions">
        <button class="btn btn-primary btn-sm" type="button" :disabled="selectedIds.size < 2 || selectedIds.size > 4" @pointerenter="prewarmCompare" @focus="prewarmCompare" @click="compareSelected">对比挑选 (2–4)</button>
        <StudioCheckbox :checked="allVisibleSelected" :indeterminate="!allVisibleSelected && visible.some(item => selectedIds.has(item.id))"
          :disabled="!visible.length || galleryIndexLoading || !!galleryError" label="全选当前作品" @update:checked="selectAllVisible">{{ galleryIndexLoading ? '正在加载…' : '全选当前' }}</StudioCheckbox>
        <!-- Keep the confirmation opener focusable while busy; bulkDelete guards re-entry. -->
        <button class="btn btn-danger btn-sm" type="button" :disabled="!selectedIds.size" :aria-disabled="bulkDeleting || undefined"
          @click="bulkDelete">{{ bulkDeleting ? '处理中…' : `移入回收站 (${selectedIds.size})` }}</button>
        <button class="btn btn-ghost btn-sm" type="button" @click="finishSelection">完成</button>
      </span>
    </div>
    <GalleryOrganization v-if="visitedPanels.organization" :active="selectMode" :ids="[...selectedIds]" :projects="projects" @changed="applyOrganizationChanges" @reconcile="loadGalleryStorage" />
    </div>

    <AsyncPanel v-if="visitedPanels.comparison" v-show="compareOpen" :loader="loadCandidateCompare" label="作品对比" v-slot="{ component }"><component :is="component" :open="compareOpen" :items="compareItems" :can-mark="canMarkComparison" :mark="saveComparisonMarks" :retry-marks="retryComparisonMarks" :marks-message="comparisonMarksMessage" :marks-reading="comparisonMarksReading" @close="closeComparison" /></AsyncPanel>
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
        label="正在读取本地作品档案"
      />
      <ArchiveStatePanel
        v-if="galleryError"
        kind="error"
        heading-level="h2"
        :character="activeStudioCharacter"
        :compact="!!history.length"
        title="本地作品档案读取失败"
        :message="galleryError"
      >
        <button class="btn btn-primary" type="button" @click="loadGalleryStorage">重新读取</button>
      </ArchiveStatePanel>
      <ArchiveStatePanel
        v-if="!galleryLoading && !galleryError && !libraryTotal"
        kind="empty"
        heading-level="h2"
        :character="activeStudioCharacter"
        title="展墙还在等你的第一幅作品"
      >
        <template #illustration><img class="gallery-empty-art" :src="galleryEmptyArt" width="1774" height="887" alt="" aria-hidden="true" draggable="false" /></template>
        <RouterLink class="btn btn-primary" to="/prompt-builder">开始绘制</RouterLink>
      </ArchiveStatePanel>
      <ArchiveStatePanel
        v-else-if="!galleryLoading && libraryTotal && !visible.length"
        kind="filtered"
        heading-level="h2"
        :character="activeStudioCharacter"
        :title="galleryIndexLoading ? '正在查找其余作品…' : favoriteOnly ? '还没有收藏的作品' : '当前筛选下没有作品'"
        :message="favoriteOnly ? '在作品卡片上点击爱心，把心仪的画面加入收藏。' : undefined"
      >
        <button class="btn btn-primary" type="button" @click="resetGalleryFilters">{{ favoriteOnly ? '查看全部作品' : '重置筛选' }}</button>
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
                @pointerenter.passive="onCardHover(item, $event)" @pointerleave.passive="onCardLeave" @pointerdown.passive="onCardPress(item)"
                @favorite="toggleFavorite(item)" @request-delete="pendingDeleteId = item.id" @cancel-delete="pendingDeleteId = null"
                @delete="confirmDelete(item)" @measure="measure(item, $event)" @load="onHdLoad(item, $event)" @retry="retryCardImage(item)"
                @thumbnail-error="discardBrokenThumbnail(item)" @image-error="discardBrokenDerivative(item)"
              />
              </template>
            </GalleryVirtualRows>
        </template>
        <!-- 分页哨兵：进入视口即追加下一页（作品很多时避免一次性铺满 DOM） -->
        <div v-if="hasMoreToRender" ref="sentinelEl" class="gallery-more" role="status">
          已显示 {{ pagedVisible.length }} / {{ visibleTotal }} 幅 · 滚动继续加载
        </div>
      </div>
      </template>
    </section>

    </div>
    <AsyncPanel v-if="visitedPanels.editor" v-show="editorOpen" :loader="loadAlbumEditor" label="智能画册编辑" v-slot="{ component }"><component :is="component" v-model:open="editorOpen" v-model:title="editorTitle" v-model:rule="editorRule" :editing="!!editing" :busy="saving" :error="albumError" :count="previewCount" :preview-loading="previewLoading" :preview-error="previewError" :characters="characterOptions" :tags="tagOptions" :projects="manualProjects" :covers="previewCovers" @save="saveSmartAlbum" /></AsyncPanel>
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
          aria-label="作品观赏模式"
          ref="viewerEl"
        >
      <component :is="viewerStageComp" v-if="displayedCurrent && viewerStageComp" :total="visibleTotal" :items="visible" :index="displayedIndex" :active="viewerIndex >= 0 && !idleMediaSuspended" :original="originalViewer"
        :src="viewerUrl" :preview-src="viewerSurface.previewSrc.value" :card-urls="cardUrls" :thumb-urls="thumbUrls" :neighbor-urls="neighborPreviews" :load-failed="viewerLoadFailed" :reload="retryViewerImage"
        :title="(item: ArtworkRecord) => sceneTitle(item.scene, item)" @select="openViewer" @close="closeViewer" @close-button="closeBtn = $event"
        @toggle-original="toggleOriginalViewer" @dismiss-info="closeInfoDrawer">
        <template v-if="(compareMode && hasComparableImage && viewerUrl) || (gestureViewer && current)" #image>
          <div v-if="compareMode && hasComparableImage && viewerUrl" class="viewer-compare-host">
            <ImageCompareSlider
              :before-src="parentImageUrl || thumbUrls.get(String(current!.id)) || ''"
              :after-src="viewerUrl"
              :before-label="parentImageLabel"
              after-label="当前成片"
            />
            <p v-if="parentImageStatus.message" class="viewer-compare-notice" role="status"><span>{{ parentImageStatus.message }}</span><button v-if="parentImageStatus.failed" class="btn btn-ghost btn-sm" type="button" @click="retryComparisonOriginal">重新读取修改前原图</button></p>
          </div>
          <component :is="PhotoSwipeStage" v-else-if="gestureViewer && current && !idleMediaSuspended" :items="visible" :index="displayedIndex" @change="viewerIndex >= 0 && openViewer($event)" @error="failGesture" />
        </template>
        <template #tools>
        <StudioTooltip v-if="hasComparableImage && viewerUrl" :content="compareMode ? '退出对比' : '开启对比滑块'">
          <button class="viewer-compare-toggle" data-fluid-glass="clear" data-liquid-only v-glass-optics :class="{ active: compareMode }" type="button" :aria-pressed="compareMode" @click="compareMode = !compareMode">
            <ArchiveIcon name="spark" /> 对比
          </button>
        </StudioTooltip>
        <button ref="infoToggleBtn" class="viewer-info-toggle" data-fluid-glass="clear" v-glass-optics type="button" aria-label="作品信息" aria-controls="viewer-info" :aria-expanded="infoOpen" @click="toggleInfoDrawer"><ArchiveIcon name="info" /></button>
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
          <div class="viewer-kicker">作品 {{ (viewerIndex >= 0 ? viewerIndex : displayedIndex) + 1 }}</div>
          <button ref="infoCloseBtn" class="viewer-info-close" type="button" @click="closeInfoDrawer">
            <ArchiveIcon name="close" /><span>关闭信息</span>
          </button>
        </header>
        <div class="viewer-info-body">
        <h2 id="viewer-info-title" tabindex="-1" v-content-motion="viewerIndex < 0 ? false : displayedCurrent.id" class="viewer-title">{{ sceneTitle(displayedCurrent.scene, displayedCurrent) }}</h2>
        <div class="viewer-meta">
          <span class="viewer-character-badge"><span class="viewer-character-dot" aria-hidden="true" /><span>{{ characterName(displayedCurrent.character, displayedCurrent) }}</span></span>
          <span class="viewer-date-meta">{{ formatDate(stamp(displayedCurrent)) }}</span>
        </div>
        <blockquote v-if="displayedCurrent.story" class="viewer-story viewer-story-quote">{{ displayedCurrent.story }}</blockquote>
        <div class="viewer-actions viewer-primary-actions" aria-label="作品操作">
          <StudioFavoriteButton class="btn btn-ghost" :active="!!displayedCurrent.favorite" :label="displayedCurrent.favorite ? '取消收藏' : '收藏这幅'"
            :class="{ 'btn-favorite-on': displayedCurrent.favorite }"
            :aria-pressed="!!displayedCurrent.favorite"
            @click="toggleFavorite(displayedCurrent)">
            <span>{{ displayedCurrent.favorite ? '取消收藏' : '收藏这幅' }}</span>
          </StudioFavoriteButton>
          <button class="btn btn-ghost" type="button" :disabled="downloading" :aria-busy="downloading" @click="downloadCurrent"><ArchiveIcon name="download" />{{ downloading ? '正在准备下载…' : '下载原图' }}</button>
          <RouterLink v-if="displayedCurrent.engine !== 'manga-screen' && displayedCurrent.engine !== 'qwen-image'" class="btn btn-primary viewer-remix" :to="`/prompt-builder?remix=${encodeURIComponent(displayedCurrent.id || '')}`"><ArchiveIcon name="spark" /> 沿用配方</RouterLink>
          <RouterLink v-if="displayedCurrent.image_id" class="btn btn-ghost" :to="{ path: '/prompt-builder', query: { editor: 'qwen', artwork: displayedCurrent.id } }"><ArchiveIcon name="image" />用 Qwen 编辑</RouterLink>
          <RouterLink class="btn btn-ghost" :to="{ path: '/studio-projects', query: { artwork: String(displayedCurrent.id), idType: typeof displayedCurrent.id } }"><ArchiveIcon name="folder" />带原图去创作项目</RouterLink>
          <MangaScreenLauncher :source-url="viewerUrl" :artwork="displayedCurrent" :disabled="!viewerUrl || viewerLoadFailed" @saved="loadGalleryStorage" />
        </div>
        <section class="viewer-section" aria-label="作品信息">
          <h3>作品信息</h3>
          <dl class="viewer-record">
            <div><dt>尺寸</dt><dd>{{ displayedCurrent.size || (displayedCurrent.width && displayedCurrent.height ? `${displayedCurrent.width} × ${displayedCurrent.height}` : '未记录') }}</dd></div>
            <div><dt>版本</dt><dd>v{{ displayedCurrent.version || 1 }}</dd></div>
          </dl>
          <GalleryArtworkTags :artwork="displayedCurrent" @filter="filterByTag" />
        </section>
        <details class="viewer-details" :key="displayedCurrent.id">
          <StudioDisclosureSummary><span class="viewer-disclosure-copy">创作参数与 Prompt<small>查看配方</small></span></StudioDisclosureSummary>
          <div data-disclosure-content>
          <div class="viewer-facts">
          <div class="viewer-fact" v-for="f in facts" :key="f.label">
            <small>{{ f.label }}</small>
            <strong>{{ f.value || '—' }}</strong>
          </div>
          </div>
          <div class="viewer-prompt">{{ displayedCurrent.prompt || '未保存 Prompt' }}</div>
          </div>
        </details>
        <details class="viewer-details viewer-more" :key="`tools-${displayedCurrent.id}`">
          <StudioDisclosureSummary><span class="viewer-disclosure-copy">更多操作<small>重跑、复制与管理</small></span></StudioDisclosureSummary>
          <div class="viewer-actions" data-disclosure-content>
          <RouterLink v-if="displayedCurrent.engine !== 'manga-screen' && displayedCurrent.engine !== 'qwen-image'" class="btn btn-ghost" :to="`/prompt-builder?regen=${encodeURIComponent(displayedCurrent.id || '')}`">原参重跑</RouterLink>
          <RouterLink v-if="displayedCurrent.engine === 'qwen-image' && typeof displayedCurrent.taskId === 'string'" class="btn btn-ghost" :to="{ path: '/prompt-builder', query: { editor: 'qwen', job: displayedCurrent.taskId } }">查看 Qwen 原任务</RouterLink>
          <button data-gesture-toggle class="btn btn-ghost" type="button" :aria-pressed="gestureViewer" :aria-busy="gestureLoading" @click="toggleGesture">{{ gestureLoading ? '取消手势加载' : gestureViewer ? '返回原查看器' : '尝试手势观画' }}</button>
          <p v-if="gestureLoading" class="gallery-gesture-feedback" role="status">正在准备手势观画…</p>
          <div v-if="gestureError" class="gallery-gesture-feedback"><span role="alert">手势观画暂未加载。</span><button class="btn btn-ghost btn-sm" type="button" @click="toggleGesture">重新读取</button></div>
          <StudioCopyButton class="btn btn-ghost" label="复制 Prompt" :action="copyPrompt" :content-key="String(displayedCurrent.id)" :disabled="!displayedCurrent.prompt" />
          <button v-if="pendingDeleteId !== displayedCurrent.id" class="btn btn-ghost btn-danger" type="button"
            @click="pendingDeleteId = displayedCurrent.id">删除这幅</button>
          <template v-else>
            <button class="btn btn-danger" type="button" :disabled="deleting"
              @click="confirmDelete(displayedCurrent)">{{ deletingIds.has(displayedCurrent.id) ? '移入回收站中…' : '移入回收站' }}</button>
            <button class="btn btn-ghost" type="button" :disabled="deleting"
              @click="pendingDeleteId = null">取消</button>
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
import '@/assets/css/viewer.css'
import { defineAsyncComponent, onMounted, onUnmounted, shallowRef, watch, type Component } from 'vue'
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

const loadViewerStage = () => import('@/components/gallery/ArtworkViewerStage.vue')
const loadOrbitStage = () => import('@/components/gallery/GalleryOrbitStage.vue')
const loadZoomableViewer = () => import('@/components/visual/ZoomableImageViewer.vue')
const viewerStageComp = shallowRef<Component | null>(peekAsyncPanel(loadViewerStage, 'gallery:viewer-stage'))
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
  void loadAsyncPanel(loadViewerStage, 'gallery:viewer-stage').then(m => { viewerStageComp.value = m.default }).catch(() => {})
  prefetchAsyncPanel(loadOrbitStage, 'gallery:orbit-stage')
  prefetchAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer')
}
async function ensureViewerBundleReady() {
  if (viewerStageComp.value && peekAsyncPanel(loadOrbitStage, 'gallery:orbit-stage') && peekAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer')) return
  const [stageMod] = await Promise.all([
    loadAsyncPanel(loadViewerStage, 'gallery:viewer-stage'),
    loadAsyncPanel(loadOrbitStage, 'gallery:orbit-stage'),
    loadAsyncPanel(loadZoomableViewer, 'gallery:zoomable-viewer'),
  ])
  viewerStageComp.value = stageMod.default
}
let hoverPrefetchTimer: ReturnType<typeof setTimeout> | undefined
function onCardHover(item: ArtworkRecord, event: PointerEvent) {
  if (event.pointerType === 'touch' || selectMode.value) return
  prewarmViewerBundle()
  clearTimeout(hoverPrefetchTimer)
  hoverPrefetchTimer = setTimeout(() => {
    hoverPrefetchTimer = undefined
    prefetchViewerImage(item)
  }, 65)
}
function onCardLeave() {
  clearTimeout(hoverPrefetchTimer)
  hoverPrefetchTimer = undefined
}
function onCardPress(item: ArtworkRecord) {
  if (selectMode.value) return
  clearTimeout(hoverPrefetchTimer)
  hoverPrefetchTimer = undefined
  prewarmViewerBundle()
  prefetchViewerImage(item)
}
function openCardWithTransition(index: number, event: MouseEvent) {
  void openFromCard(index, event, ensureViewerBundleReady)
}
let stopGalleryPrewarm = () => {}
onMounted(() => {
  stopGalleryPrewarm = scheduleIdlePrewarm([prewarmViewerBundle, prewarmAlbumOverview], 120, 60)
})
onUnmounted(() => {
  clearTimeout(hoverPrefetchTimer)
  stopGalleryPrewarm()
})
const galleryEmptyArt = useThemeIllustration(galleryEmptyOriginal, 'collection')

const {
  workspace, gesture, collections, originalViewer, selectionDock, selectionDockHeight,
  retryComparisonOriginal, activeStudioCharacter, viewerCharacterStyle, cardLabels,
  toggleOriginalViewer, viewerSurface, openFromCard, visitedPanels, showAlbumOverview,
  startAlbumSelection, refinement, selectionToggle, finishSelection, filterByTag,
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
  toggleSelect, openViewer, prefetchViewerImage, indexOf, thumbUrls, measure, cardUrls, onHdLoad, missingImageIds, discardBrokenThumbnail, discardBrokenDerivative,
  formatDate, stamp, hasMoreToRender, pagedVisible, viewerIndex, idleMediaSuspended, infoOpen, infoDrawerHidden,
  toggleInfoDrawer, closeInfoDrawer, closeViewer, compareMode, hasComparableImage, viewerUrl,
  viewerLoadFailed, retryViewerImage, neighborPreviews, parentImageUrl, parentImageLabel,
  parentImageStatus, current, characterName, facts, downloadCurrent, downloading, copyPrompt,
} = workspace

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
</script>

<style scoped src="@/assets/css/gallery-view.css"></style>


<style src="@/assets/css/gallery-viewer.css"></style>

<style scoped>
.gallery-gesture-feedback { display:flex; align-items:center; flex-wrap:wrap; gap:var(--s-2); flex-basis:100%; margin:0; color:var(--text-secondary); font:400 var(--fs-label-sm)/var(--lh-body) var(--font-sans); }
</style>
