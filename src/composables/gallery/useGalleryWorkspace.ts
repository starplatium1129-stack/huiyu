import { artworkFacts, createCharacterNameResolver, formatDate, readGalleryThumbnail, sameArtworkMedia, sceneTitle as resolveSceneTitle, watchArtworkMedia } from './galleryHelpers';
import { useMasonryColumns, useGalleryListMotion } from '@/composables/gallery/useGalleryListMotion';
import { useFocusTrap } from '@/composables/useFocusTrap';
import { useArtworkInfoDrawer } from '@/composables/useArtworkViewerSurface';
import { useScrollReveal } from '@/composables/useScrollReveal';
import { useToast } from '@/composables/useToast';
import { jpegThumbDataUrl } from '@/utils/imageThumb';
import { runtimeResourceIdentity } from '@/platform/runtimeUrl';
import { artworkRepository, type TrashEntry } from '@/storage/artworkRepository';
import { useSceneStore } from '@/stores/sceneStore';
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { computed, onActivated, onDeactivated, onMounted, onScopeDispose, onUnmounted, ref, shallowReactive, shallowRef, watch, type ComputedRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { bulkDeleteAction, confirmDeleteAction, toggleFavoriteAction, useGalleryExports, useGalleryTrash } from './galleryMutations';
import { cancelGalleryStorageLoad, loadGalleryStorageAction, type GalleryProject } from './galleryStorage';
import { useGalleryFilters } from './useGalleryFilters';
import { useGalleryComparisonFlow } from './useGalleryComparison';
import { useGalleryViewer } from './useGalleryViewer';
import { useArtworkThumbnailCache } from './useArtworkThumbnailCache';
import { useGalleryCardPreviews } from './useGalleryCardPreviews';
import { everyNonEmpty } from '@/utils/concurrencyContract';

const RATIO_FALLBACK = 0.75;
const RATIO_UPDATE_EPSILON = 0.001;

/** 作品画幅（宽高比）的实测与纠正：真实解码 naturalWidth/Height 优先，元数据兜底。 */
function useArtworkRatios(deps: {
    pending: Set<string>;
    hasThumb: (item: ArtworkRecord) => boolean;
    signal: () => AbortSignal;
    current: (item: ArtworkRecord) => boolean;
    saveThumb: (item: ArtworkRecord, dataUrl: string, imageId: string) => Promise<void>;
}) {
    const measuredRatios = shallowReactive(new Map<string, number>());
    const pendingRatios = new Map<string, number>();
    let ratioFlushRaf: number | null = null;
    let ratioFlushTimer: ReturnType<typeof setTimeout> | null = null;
    function cancelRatioFlush() {
        if (ratioFlushRaf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(ratioFlushRaf);
        if (ratioFlushTimer !== null) clearTimeout(ratioFlushTimer);
        ratioFlushRaf = null;
        ratioFlushTimer = null;
    }
    function flushRatios() {
        ratioFlushRaf = null;
        ratioFlushTimer = null;
        if (!pendingRatios.size) return;
        // Vue batches layout to one frame, and each card tracks only its own key.
        for (const [key, value] of pendingRatios) measuredRatios.set(key, value);
        pendingRatios.clear();
    }
    function scheduleRatioFlush() {
        if (ratioFlushRaf !== null || ratioFlushTimer !== null) return;
        if (typeof requestAnimationFrame === 'function') ratioFlushRaf = requestAnimationFrame(flushRatios);
        else ratioFlushTimer = setTimeout(flushRatios, 16);
    }
    onScopeDispose(() => {
        cancelRatioFlush();
        pendingRatios.clear();
    });
    function sanitizeRatio(r: number): number {
        return Number.isFinite(r) && r > 0 ? r : RATIO_FALLBACK;
    }
    function ratioOf(item: ArtworkRecord): number {
        const key = String(item.id);
        const committed = measuredRatios.get(key);
        const measured = pendingRatios.get(key) ?? committed;
        if (measured) return sanitizeRatio(measured);
        let w = Number(item.width || item.image_width || item.actual?.width);
        let h = Number(item.height || item.image_height || item.actual?.height);
        if (!(w > 0 && h > 0)) {
            const m = String(item.size || '').match(/(\d{2,5})\s*[x×]\s*(\d{2,5})/i);
            if (m) { w = Number(m[1]); h = Number(m[2]); }
        }
        return sanitizeRatio(w > 0 && h > 0 ? w / h : RATIO_FALLBACK);
    }
    async function backfillThumb(item: ArtworkRecord, img: HTMLImageElement) {
        const imageId = item.image_id;
        const signal = deps.signal();
        const runtime = runtimeResourceIdentity();
        if (!imageId || signal.aborted || !deps.current(item) || deps.pending.has(imageId) || deps.hasThumb(item)) return;
        deps.pending.add(imageId);
        try {
            const dataUrl = await jpegThumbDataUrl(img);
            if (dataUrl && !signal.aborted && runtime === runtimeResourceIdentity()
                && deps.current(item) && !deps.hasThumb(item)) await deps.saveThumb(item, dataUrl, imageId);
        } catch { /* 缩略图只是缓存，失败不影响展示 */ }
        finally { deps.pending.delete(imageId); }
    }
    function measure(item: ArtworkRecord, img: HTMLImageElement) {
        if (!img.naturalWidth || !img.naturalHeight) return;
        const r = img.naturalWidth / img.naturalHeight;
        if (Math.abs(ratioOf(item) - r) > RATIO_UPDATE_EPSILON) {
            pendingRatios.set(String(item.id), r);
            scheduleRatioFlush();
        }
        if (img.naturalWidth >= 700) void backfillThumb(item, img);
    }
    function forgetRatio(id: string | number) {
        const key = String(id);
        pendingRatios.delete(key);
        measuredRatios.delete(key);
    }
    return { ratioOf, measure, forgetRatio };
}

/** Owns multi-select state and batch selection helpers on the gallery wall. */
function useGallerySelection(visible: ComputedRef<ArtworkRecord[]>) {
    const selectMode = ref(false);
    const selectedIds = ref(new Set<string | number>());
    let anchor: string | number | null = null;
    function toggleSelectMode() {
        selectMode.value = !selectMode.value;
        if (!selectMode.value) clearSelection();
    }
    function toggleSelect(id: string | number, extend = false) {
        const checked = !selectedIds.value.has(id);
        const start = visible.value.findIndex(item => item.id === anchor);
        const end = visible.value.findIndex(item => item.id === id);
        const range = extend && start >= 0 && end >= 0
            ? visible.value.slice(Math.min(start, end), Math.max(start, end) + 1).map(item => item.id) : [id];
        for (const key of range) {
            if (checked) selectedIds.value.add(key);
            else selectedIds.value.delete(key);
        }
        if (!extend || start < 0) anchor = id;
    }
    const allVisibleSelected = computed(() =>
        everyNonEmpty(visible.value, item => selectedIds.value.has(item.id))
    );
    function selectAllVisible() {
        anchor = null;
        if (allVisibleSelected.value) {
            selectedIds.value = new Set();
            return;
        }
        selectedIds.value = new Set(visible.value.map(item => item.id));
    }
    function clearSelection() {
        anchor = null;
        selectedIds.value = new Set();
    }
    return { selectMode, selectedIds, toggleSelectMode, toggleSelect, allVisibleSelected, selectAllVisible, clearSelection };
}
/** Owns workspace state and lifecycle; the view only binds presentation. */
export function useGalleryWorkspace() {
    const sceneStore = useSceneStore();
    useScrollReveal();
    const { show: showToast } = useToast();
    const route = useRoute();
    const router = useRouter();

    const history = shallowRef<ArtworkRecord[]>([]), projects = shallowRef<GalleryProject[]>([]);
    const galleryLoading = ref(true), galleryIndexLoading = ref(false), galleryError = ref('');
    const infoOpen = ref(false);
    const idleMediaSuspended = ref(false);
    // Legacy/imported artwork IDs may also be Object prototype property names.
    const cardUrls = shallowReactive(new Map<string, string>());
    const collectionPreviewItems = ref<ArtworkRecord[] | null>(null);
    const { urls: thumbUrls, remember: rememberThumbnail, forget: forgetThumbnail, trim: trimThumbnails, retain: retainThumbnails, clear: clearThumbnails } = useArtworkThumbnailCache(() =>
        collectionPreviewItems.value ? new Set(collectionPreviewItems.value.map(item => String(item.id))) : returnThumbIds);
    const missingImageIds = ref(new Set<string | number>());
    /** 已解码预览回填缩略图时，同一张图并发只生成一次 */
    const thumbPending = new Set<string>();
    const { ratioOf, measure, forgetRatio } = useArtworkRatios({
        pending: thumbPending,
        hasThumb: item => Boolean(thumbUrls.get(String(item.id))),
        signal: () => imageReads.signal,
        current: item => mediaActive() && isMediaCurrent(item),
        saveThumb: async (item, dataUrl, imageId) => {
            const epoch = imageEpoch;
            await artworkRepository.setThumbnail(imageId, dataUrl);
            if (mediaActive() && epoch === imageEpoch && isMediaCurrent(item)) rememberThumbnail(item.id, dataUrl);
        },
    });
    /** The card owns decoded visibility; measurement must not delay its first paint. */
    function onHdLoad(item: ArtworkRecord, image: HTMLImageElement) {
        if (isMediaCurrent(item)) measure({ ...item }, image);
    }
    /** 待确认删除的条目 id：删除有回收站兜底，但二次确认仍是防手滑的第一道闸 */
    const pendingDeleteId = ref<string | number | null>(null);
    const deleting = ref(false);
    const deletingIds = shallowReactive(new Set<string | number>());
    const bulkDeleting = ref(false);
    // ── 回收站视图（2026-08-31）：软删条目列表 + 逐条恢复 ────────────────────
    const trashMode = ref(false);
    const trashItems = shallowRef<TrashEntry[]>([]);
    const trashBusy = ref<string | number | null>(null);
    function toggleTrashMode() {
        trashMode.value = !trashMode.value;
        if (trashMode.value)
            void loadTrash();
    }
    /** 读取回收站列表并加载首图缩略图（30 天保留期内缩略图仍在）。 */
    /** 恢复一条软删作品：放回展墙后刷新回收站与主墙。 */
    const closeBtn = ref<HTMLElement | null>(null);
    const viewerEl = ref<HTMLElement | null>(null);
    const infoEl = ref<HTMLElement | null>(null), infoToggleBtn = ref<HTMLButtonElement | null>(null), infoCloseBtn = ref<HTMLButtonElement | null>(null);
    const shellEl = ref<HTMLElement | null>(null);
    const { columnCount } = useMasonryColumns(shellEl);
    let unmounted = false;
    let viewActive = true;
    let imageEpoch = 0;
    let imageReads = new AbortController();

    const {
        favoriteOnly, query: galleryQuery, visibleTotal,
        tagFilter, tagOptions, characterFilter,
        generationOptions, filterSnapshot, applyFilterSnapshot, projectOptions, projectUnavailable,
        projectFilter,
        searchQuery,
        visible,
        favoriteCount,
        countLabel,
        pagedVisible,
        hasMoreToRender,
        masonryGroups,
        resetGalleryFilters,
        restoreFiltersFromQuery,
        restoreDeferredFiltersFromQuery,
        cleanupFilterSync,
        sentinelEl,
    } = useGalleryFilters({
        history,
        loading: galleryLoading, indexLoading: galleryIndexLoading, loadError: galleryError,
        projects,
        ratioOf,
        columnCount,
        route,
        router,
        onFilterReset: () => { clearSelection(); },
        isViewActive: () => viewActive, deferQueryRestore: () => viewerIndex.value >= 0 || current.value !== null,
    });

    const {
        selectMode,
        selectedIds,
        toggleSelectMode,
        toggleSelect,
        allVisibleSelected: allLoadedSelected,
        selectAllVisible: selectLoaded,
        clearSelection,
    } = useGallerySelection(visible);

    const galleryCatalog = galleryQuery.catalog;
    const libraryTotal = computed(() => galleryCatalog.value?.total ?? history.value.length);
    const allVisibleSelected = computed(() => allLoadedSelected.value && visible.value.length === visibleTotal.value);
    let selectingAll = false;
    async function selectAllVisible() { if (selectingAll) return; selectingAll = true; try { if (!galleryQuery.enabled.value || await galleryQuery.all()) selectLoaded(); } finally { selectingAll = false; } }
    const { viewerIndex, viewerUrl, viewerLoadFailed, retryViewerImage, neighborPreviews, current, openViewer, prefetchViewerImage, closeViewer, onViewerClosed: finishViewerClose, step, setViewerMediaSuspended, getViewerRevision } = useGalleryViewer({
        history, visible, hasMore: galleryQuery.hasMore, loadMore: galleryQuery.more, resetControls: () => { infoOpen.value = false; compareMode.value = false; },
    });
    function onViewerClosed() { finishViewerClose(); restoreDeferredFiltersFromQuery(); }

    let galleryReadRevision = 0;
    const {
        compareMode, compareOpen, compareItems, parentImageUrl, parentImageLabel, parentImageStatus,
        retryParentImage, hasComparableImage, setComparisonMediaSuspended,
        compareSelected, closeComparison, refreshComparison, canMarkComparison,
        comparisonMarksMessage, comparisonMarksReading, retryComparisonMarks, saveComparisonMarks,
        captureReadGuard, syncComparisonAfterRead, bumpComparisonRevision, stopComparisonFlow,
    } = useGalleryComparisonFlow({
        history,
        selectedIds,
        route,
        router,
        current,
        cardUrls,
        thumbUrls,
        galleryLoading,
        galleryIndexLoading,
        galleryError,
        isViewActive: () => viewActive,
        isUnmounted: () => unmounted,
        loadGalleryStorage,
    });

    const facts = computed(() => artworkFacts(current.value, sceneStore.loras));
    /* ---------- 工具函数 ---------- */
    function sceneTitle(id: string | null | undefined, item?: ArtworkRecord) {
        return resolveSceneTitle(id, item, sceneStore.sceneTitles, sceneStore.directoryCharacters);
    }
    const resolveCharacterName = computed(() => createCharacterNameResolver(sceneStore.directoryCharacters));
    function characterName(v: string | undefined, item?: ArtworkRecord) { return resolveCharacterName.value(v, item); }
    /** 时间戳兜底：老记录可能把 timestamp 存成字符串，或干脆没有 */
    function stamp(item: ArtworkRecord): number { return artworkTimestamp(item); }


    const visibleIndices = computed(() => new Map(visible.value.map((item, index) => [item.id, index])));
    function indexOf(item: ArtworkRecord) { return visibleIndices.value.get(item.id) ?? -1; }

    function markImageMissing(id: string | number) {
        missingImageIds.value = new Set([...missingImageIds.value, id]);
    }
    function releaseImages(retain: ReadonlySet<string> = new Set()) {
        imageEpoch++;
        imageReads.abort(); imageReads = new AbortController();
        releaseCardImages(retain);
        // Missing results, including temporary read failures, expire on leaving.
        missingImageIds.value = new Set();
    }
    /* ---------- 可见缩略图与按显示像素生成的预览 ---------- */
    const THUMB_CONCURRENCY = 8;
    function mediaActive() { return !unmounted && viewActive && !idleMediaSuspended.value; }
    const { returnThumbIds, viewportItems, releaseCardImage, releaseCardImages, cancelCardHydration, retainCardReads, stopCardObservation, scheduleWallScan, retryCardImage, discardBrokenThumbnail, discardBrokenDerivative, thumbnailBlocked, resetPreviewFailures } = useGalleryCardPreviews({
        shell: shellEl, items: () => pagedVisible.value,
        active: mediaActive, wallActive: () => !trashMode.value && collectionPreviewItems.value === null,
        epoch: () => imageEpoch, signal: () => imageReads.signal, current: item => {
            const index = visibleIndices.value.get(item.id), live = index === undefined ? undefined : visible.value[index];
            return index !== undefined && index < pagedVisible.value.length && sameArtworkMedia(item, live) && item._galleryRevision === live?._galleryRevision;
        },
        urls: cardUrls, thumbnails: thumbUrls, rememberThumbnail, forgetThumbnail, markMissing: markImageMissing,
        missing: id => missingImageIds.value.has(id), hydrateThumbnails: hydrateThumbs, trimThumbnails,
        clearMissing: id => { if (missingImageIds.value.delete(id)) missingImageIds.value = new Set(missingImageIds.value); },
    });
    let thumbHydration: Promise<void> | null = null;
    let thumbsDirty = false;
    function hydrateThumbs(): Promise<void> {
        if (!mediaActive()) return Promise.resolve();
        thumbsDirty = true;
        if (thumbHydration) return thumbHydration;
        const epoch = imageEpoch, visited = new Map<string | number, ArtworkRecord>();
        const signal = imageReads.signal, repository = artworkRepository;
        async function run() {
            do {
                thumbsDirty = false;
                // Watchers and mounting share one batch; a changed page reschedules
                // its remaining reads without fetching the same missing preview twice.
                const demanded = trashMode.value ? [] : collectionPreviewItems.value ?? (repository.getImageThumbnail
                    ? [] : returnThumbIds.size ? viewportItems() : pagedVisible.value.slice(0, 12));
                const pending = demanded.filter(item => item.image_id && !thumbnailBlocked(item.id) && !sameArtworkMedia(visited.get(item.id), item) && !cardUrls.has(String(item.id)) && !thumbUrls.has(String(item.id))).map(item => ({ ...item }));
                let index = 0;
                async function worker() {
                    while (index < pending.length) {
                        if (!mediaActive() || epoch !== imageEpoch || thumbsDirty) return;
                        const item = pending[index++];
                        visited.set(item.id, item);
                        try {
                            const thumb = await readGalleryThumbnail(repository, item.image_id!, 256, signal);
                            if (!mediaActive() || epoch !== imageEpoch || repository !== artworkRepository) { thumb?.release(); return; }
                            if (thumb && !thumbnailBlocked(item.id) && isMediaCurrent(item)) rememberThumbnail(item.id, thumb);
                            else thumb?.release();
                        }
                        catch { /* 缩略图缺失正常，直接走 HD */ }
                    }
                }
                await Promise.all(Array.from({ length: Math.min(THUMB_CONCURRENCY, pending.length) }, () => worker()));
            } while (thumbsDirty && mediaActive() && epoch === imageEpoch);
        }
        thumbHydration = run().finally(() => {
            thumbHydration = null;
            if (thumbsDirty && mediaActive()) void hydrateThumbs();
        });
        return thumbHydration;
    }
    // 父查看器与窄屏信息抽屉叠成两层陷阱：抽屉打开时 Escape 只交给顶层抽屉，
    // 关闭后由子陷阱把焦点还给 .viewer-info-toggle，再由父陷阱管理整个查看器。
    const { returnFocus: viewerReturnFocus } = useFocusTrap(viewerEl, () => viewerIndex.value >= 0, {
        onEscape: closeViewer,
        initialFocus: closeBtn,
    });
    watch(viewerIndex, index => {
        if (index >= 0 || !viewerReturnFocus.value) return;
        const opener = viewerReturnFocus.value;
        const cardId = opener.closest<HTMLElement>('[data-card-id]')?.dataset.cardId;
        const box = opener.getBoundingClientRect();
        if (!opener.isConnected || (cardId && !visible.value.some(item => String(item.id) === cardId))
            || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) {
            const survivingIds = new Set(visible.value.map(item => String(item.id)));
            const nearby = [...(shellEl.value?.querySelectorAll<HTMLElement>('[data-card-id]') ?? [])].find(card => {
                const rect = card.getBoundingClientRect();
                return survivingIds.has(card.dataset.cardId || '') && rect.bottom > 0 && rect.top < innerHeight;
            });
            viewerReturnFocus.value = nearby?.querySelector<HTMLElement>('.artwork-button')
                ?? shellEl.value?.querySelector<HTMLElement>('.gallery-summary') ?? null;
        }
    }, { flush: 'sync' });
    const { compact: narrowViewer, hidden: infoDrawerHidden, toggle: toggleInfoDrawer, close: closeInfoDrawer } = useArtworkInfoDrawer({
        viewer: viewerEl, panel: infoEl, trigger: infoToggleBtn, closeButton: infoCloseBtn,
        viewerCloseButton: closeBtn, open: infoOpen, active: () => viewerIndex.value >= 0,
    });
    /* ---------- 删除 ---------- */
    /**
     * 从作品册移除一幅：历史条目 + IndexedDB 里的原图一起删，
     * 否则图片会变成没人引用的孤儿，继续占着配额。
     */
    /**
     * 收藏切换（2026-08-30 UX 审计：收藏此前是死功能）。
     *
     * 「收藏」筛选与卡片爱心标记一直都在，但全库没有任何写入 `favorite` 的入口，
     * 创建作品时恒为 false —— 于是顶部「收藏 N」永远是 0，角色厨想标精选无门。
     *
     * 乐观更新：大图墙里等一次 KV 往返再变色会有肉眼可见的迟滞。写失败则回滚
     * 并如实告知，不静默吞（与本项目其他存储写入失败的修法一致）。
     */
    /**
     * 释放一张卡片占用的内存：blob URL、LRU 登记、缩略图与尺寸缓存。
     *
     * 单张删除与批量删除共用这一条路径——审计里「数百张大图不卡」靠的就是
     * LRU + 显式 revoke，批量清 500 张如果只改数组不释放，会让 blob 全部泄漏，
     * 等于把最花力气修好的工程又捅一个洞。
     */
    function releaseCardResources(id: string | number) {
        releaseCardImage(id);
        forgetThumbnail(id);
        if (missingImageIds.value.delete(id))
            missingImageIds.value = new Set(missingImageIds.value);
        forgetRatio(id);
    }
    /* ---------- 键盘 ---------- */
    function onKeydown(e: KeyboardEvent) {
        if (viewerIndex.value < 0 || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]')))
            return;
        // Escape 与 Tab 陷阱由 useFocusTrap 处理
        if (narrowViewer.value && infoOpen.value) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault(); return step(e.key === 'ArrowLeft' ? -1 : 1);
        }
        if (e.key.toLowerCase() === 'i') {
            e.preventDefault(); toggleInfoDrawer(e);
            return;
        }
    }
    /* ---------- 初始化 ---------- */
    async function loadGalleryStorage(): Promise<void> {
        const read = ++galleryReadRevision;
        const isCurrent = captureReadGuard(() => !unmounted && viewActive && read === galleryReadRevision);
        if (galleryQuery.enabled.value) await galleryQuery.refresh();
        else await loadGalleryStorageAction({ galleryLoading, galleryIndexLoading, galleryError, history, projects });
        if (!isCurrent() || galleryLoading.value || galleryIndexLoading.value || galleryError.value) return;
        await syncComparisonAfterRead(isCurrent);
    }
    watch([() => route.path, () => sceneStore.version], ([path]) => {
        if (path === '/gallery') void Promise.all([sceneStore.loadCharacterDirectory(), sceneStore.loadSceneTitles(), sceneStore.loadLoraCatalog()])
            .catch(e => console.warn('gallery labels load failed', e));
    }, { immediate: true });
    onMounted(async () => {
        unmounted = false;
        document.addEventListener('keydown', onKeydown);
        restoreFiltersFromQuery();
        await refreshComparison();
        // 回收站懒清理（2026-08-30 UX 审计 P0-8）：真删超期软删条目的图片与
        // 缩略图。不阻塞首屏，失败静默（下次挂载再试）。
        void artworkRepository.purgeExpiredTrash().catch(e => console.warn('[gallery] trash purge failed', e));
        void hydrateThumbs();
        scheduleWallScan();
    });
    // KeepAlive preserves filters, pagination and the return viewport's previews.
    // A long browse must not keep every thumbnail/decoded image while inactive;
    // Keep an original only where the return viewport has no thumbnail fallback;
    // it still shares the bounded LRU and is released on eviction or unmount.
    let activatedOnce = false;
    function suspendIdleMedia() {
        if (!mediaActive() || compareOpen.value || deleting.value || bulkDeleting.value) return;
        idleMediaSuspended.value = true;
        releaseImages();
        clearThumbnails();
        setViewerMediaSuspended(true);
        setComparisonMediaSuspended(true);
        artworkRepository.clearImageDerivatives?.();
        stopCardObservation();
        document.removeEventListener('keydown', onKeydown);
    }
    function resumeIdleMedia() {
        if (!viewActive || !idleMediaSuspended.value) return;
        idleMediaSuspended.value = false;
        document.addEventListener('keydown', onKeydown);
        setViewerMediaSuspended(false);
        setComparisonMediaSuspended(false);
        void hydrateThumbs(); scheduleWallScan();
    }
    function listenForIdleMedia() {
        document.addEventListener('aics:release-idle-gallery-media', suspendIdleMedia);
        document.addEventListener('aics:resume-idle-gallery-media', resumeIdleMedia);
    }
    function stopIdleMediaListener() {
        document.removeEventListener('aics:release-idle-gallery-media', suspendIdleMedia);
        document.removeEventListener('aics:resume-idle-gallery-media', resumeIdleMedia);
    }
    onMounted(listenForIdleMedia);
    onActivated(() => { viewActive = true; resumeIdleMedia(); listenForIdleMedia(); document.addEventListener('keydown', onKeydown); void hydrateThumbs(); scheduleWallScan(); if (!activatedOnce) { activatedOnce = true; return; } void refreshComparison(); });
    onDeactivated(() => {
        stopIdleMediaListener();
        cancelGalleryStorageLoad(history);
        viewActive = false; bumpComparisonRevision(); cleanupFilterSync();
        // The optional comparison panel may still be loading and have no
        // child deactivation hook yet. Its owner must close the intent now.
        closeComparison();
        const keep = collectionPreviewItems.value ? new Set(collectionPreviewItems.value.map(item => String(item.id))) : returnThumbIds;
        // A stored URL is not a decoded fallback (failed/pending thumbnails
        // otherwise leave a black frame when the painted original is revoked).
        if (artworkRepository.getImageDerivative) {
            releaseImages(); clearThumbnails();
        } else {
            releaseImages(new Set([...keep].filter(id => {
                const card = shellEl.value?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"]`);
                return card?.dataset.thumbReady !== 'true';
            })));
            retainThumbnails(keep);
        }
        document.removeEventListener('keydown', onKeydown); stopCardObservation();
    });
    onUnmounted(() => {
        stopIdleMediaListener();
        cancelGalleryStorageLoad(history);
        unmounted = true; bumpComparisonRevision();
        stopComparisonFlow();
        cleanupFilterSync();
        stopCardObservation();
        document.removeEventListener('keydown', onKeydown);
        releaseImages();
        clearThumbnails();
    });
    const mediaRecords = computed(() => [...(collectionPreviewItems.value || []), ...history.value]);
    const isMediaCurrent = watchArtworkMedia(mediaRecords, id => {
        releaseCardImage(id); forgetThumbnail(id); forgetRatio(id);
        resetPreviewFailures(id);
        cancelCardHydration(id);
        if (missingImageIds.value.has(id)) missingImageIds.value = new Set([...missingImageIds.value].filter(value => value !== id));
        void hydrateThumbs(); scheduleWallScan();
    });
    watch(visible, () => {
        const ids = new Set(visible.value.map(item => item.id));
        selectedIds.value = new Set([...selectedIds.value].filter(id => ids.has(id)));
    });
    // Only the displayed image page owns original reads. Album/editor previews
    // and trash hydrate their thumbnails separately; hidden HD work must not block them.
    watch([pagedVisible, collectionPreviewItems, trashMode], () => {
        const ids = new Set(!trashMode.value && collectionPreviewItems.value === null ? pagedVisible.value.map(item => item.id) : []);
        retainCardReads(ids);
        trimThumbnails(); void hydrateThumbs();
        scheduleWallScan();
    });
    watch(masonryGroups, scheduleWallScan);
    const actions = useGalleryExports({ current, visible, history, selectedIds, stamp, sceneTitle, characterName, showToast });
    const { copyPrompt } = actions;
    function downloadCurrent(): Promise<void> { return actions.downloadCurrent(); }
    function bulkDownload(): Promise<void> { return actions.bulkDownload(); }
    const trashActions = useGalleryTrash({ trashMode, trashItems, trashBusy, showToast, loadGalleryStorage });
    const { clearTrash, trashClearing, trashLoading, trashError } = trashActions;
    function loadTrash(): Promise<void> { return trashActions.loadTrash(); }
    function restoreTrashItem(id: string | number): Promise<void> { return trashActions.restoreTrashItem(id); }
    async function toggleFavorite(item: ArtworkRecord): Promise<void> {
        const refresh = await toggleFavoriteAction({ history, showToast, loadGalleryStorage }, history.value.find(entry => entry.id === item.id) ?? item);
        if (refresh && galleryQuery.enabled.value) await loadGalleryStorage();
    }
    const deleteMotion = useGalleryListMotion(shellEl, () => pagedVisible.value, () => galleryLoading.value,
        () => !trashMode.value && collectionPreviewItems.value === null);
    function confirmDelete(item: ArtworkRecord): Promise<void> {
        const epoch = imageEpoch, viewerRevision = getViewerRevision();
        return confirmDeleteAction({ isCurrentView: () => !unmounted && viewActive && epoch === imageEpoch && viewerRevision === getViewerRevision(), showToast, deleting, deletingIds, viewerIndex, visible, indexOf, history, projects, releaseCardResources, pendingDeleteId, closeViewer, openViewer, bulkDeleting, selectedIds, loadGalleryStorage, onDeleted: deleteMotion.forAction() }, item);
    }
    function bulkDelete(): Promise<void> { const epoch = imageEpoch; return bulkDeleteAction({ isCurrentView: () => !unmounted && viewActive && epoch === imageEpoch, showToast, deleting, deletingIds, viewerIndex, visible, indexOf, history, projects, releaseCardResources, pendingDeleteId, closeViewer, openViewer, bulkDeleting, selectedIds, loadGalleryStorage, onDeleted: deleteMotion.forAction() }); }
    return {
closeBtn, viewerEl, infoEl, infoToggleBtn, infoCloseBtn, sentinelEl, shellEl,
        countLabel, searchQuery, favoriteOnly, favoriteCount, projectFilter, projects, tagFilter, tagOptions, characterFilter, collectionPreviewItems,
        generationOptions, filterSnapshot, applyFilterSnapshot, projectOptions, projectUnavailable,
        selectMode, toggleSelectMode, trashMode, toggleTrashMode, trashItems, selectedIds,
        visible, visibleTotal, libraryTotal, galleryCatalog, galleryDirectoryPending: galleryQuery.directoryPending, compareSelected, selectAllVisible, allVisibleSelected, bulkDeleting, bulkDelete,
        compareOpen, compareItems, closeComparison, loadGalleryStorage, trashBusy,
        canMarkComparison, saveComparisonMarks, retryComparisonMarks, comparisonMarksMessage, comparisonMarksReading,
        restoreTrashItem, clearTrash, trashClearing, trashLoading, trashError, loadTrash, galleryLoading, galleryIndexLoading, galleryError, history, resetGalleryFilters,
        masonryGroups, scheduleWallScan, retryCardImage, discardBrokenThumbnail, discardBrokenDerivative, columnCount, pendingDeleteId, ratioOf, deleting, deletingIds, confirmDelete,
        sceneTitle, toggleFavorite, toggleSelect, openViewer, prefetchViewerImage, indexOf, thumbUrls,
        measure, cardUrls, onHdLoad, missingImageIds, formatDate, stamp,
        hasMoreToRender, pagedVisible, viewerIndex, idleMediaSuspended, infoOpen, infoDrawerHidden, toggleInfoDrawer, closeInfoDrawer, closeViewer, onViewerClosed,
        compareMode, hasComparableImage, viewerUrl, viewerLoadFailed, retryViewerImage, neighborPreviews, parentImageUrl, parentImageLabel, parentImageStatus, retryParentImage, current, characterName,
        facts, downloadCurrent, downloading: actions.downloading, bulkDownload, bulkDownloading: actions.bulkDownloading, bulkDownloadProgress: actions.bulkDownloadProgress, copyPrompt, showToast, releaseCardResources,
    };
}
