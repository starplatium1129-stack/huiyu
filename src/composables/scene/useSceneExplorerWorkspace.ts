import { sceneExplorerText as t } from '@/i18n/sceneExplorer'
import { profileLocalStorage as localStorage } from '../../platform/web/profileStorage.ts'
import { useToast } from '@/composables/useToast';
import {
  useSceneExplorerFilters, DEFAULT_RAILS, THEME_DEFS, matchesSeries, matchesTheme, matchesTime,
  primaryCategory, sceneCharacterName as charName, sceneSeasonLabel as seasonLabel,
  sceneTimeLabel as timeLabel, sceneTimeIndexLabel, sceneVisualLabels, type ExplorerScene,
} from './useSceneExplorerFilters';
import { artworkRepository } from '@/storage/artworkRepository';
import { useSceneStore,type CurationData,type SceneBrowseTarget } from '@/stores/sceneStore';
import { quickCreateUrl } from '@/utils/artworkNavigation';
import { buildPreferenceProfile, personalScore, readHiddenScenes, readSceneUsage, sceneUsageScore, analyzeQuery as uxAnalyze, isPersonalFavorite as uxIsFav, matchesSearch as uxMatchesSearch, personalReason as uxPersonalReason, prepareSceneSearch, searchScore as uxSearchScore, tier as uxTier, writeHiddenScenes, type PreferenceProfile, type SceneUsageMap, type SceneUsageRecord, type SceneUXConfig } from '@/utils/sceneUX';
import { captureScrollAnchor,restoreScrollAnchor,watchForUserScroll,type ScrollAnchor } from '@/utils/scrollAnchor';
import { computed,nextTick,onActivated,onDeactivated,onMounted,onUnmounted,ref,shallowRef,watch } from 'vue';
import { useRoute } from 'vue-router';
import { runtimeResourceIdentity } from '@/platform/runtimeUrl';
import { useDocumentVisibility, useIntersectionObserver, useResizeObserver } from '@vueuse/core';

const idOrder = new Intl.Collator(undefined, { numeric: true });
const titleOrder = new Intl.Collator('zh-CN');
const baseOrder = (a: ExplorerScene, b: ExplorerScene) => (typeof a.sortOrder === 'number' ? a.sortOrder : Number.MAX_SAFE_INTEGER)
    - (typeof b.sortOrder === 'number' ? b.sortOrder : Number.MAX_SAFE_INTEGER) || idOrder.compare(a.id, b.id);
const created = (scene: ExplorerScene) => typeof scene.createdAt === 'string' ? Date.parse(scene.createdAt) || 0 : 0;

function orderExplorerScenes(scenes: readonly ExplorerScene[], options: {
    mode: string; curation: SceneUXConfig; profile: PreferenceProfile; usage: SceneUsageMap
    favorites: ReadonlySet<string>; relevance: ReadonlyMap<string, number>
}): ExplorerScene[] {
    const { mode, curation, profile, usage, favorites, relevance } = options;
    const ranks = new Map<string, number>();
    const scores = new Map<string, number>();
    if (mode === 'newest') {
        for (const scene of scenes) scores.set(scene.id, created(scene));
    } else if (mode !== 'title') {
        const needsCuration = mode !== 'used' && mode !== 'favorite';
        if (needsCuration) {
            const groups = [curation.personaCoreSceneIds || curation.signatureSceneIds || [], curation.signatureSceneIds || [], curation.curatedSceneIds || []];
            groups.forEach((ids, group) => ids.forEach((id, index) => {
                if (!ranks.has(id)) ranks.set(id, (3 - group) * 10000 - index);
            }));
        }
        for (const scene of scenes) {
            const curated = needsCuration ? ranks.get(scene.id) ?? 0 : 0;
            const used = mode === 'used' || mode === 'favorite' || mode === 'smart' ? sceneUsageScore(usage[scene.id]) : 0;
            const personal = mode === 'favorite' || mode === 'smart' ? personalScore(scene, profile) : 0;
            scores.set(scene.id, mode === 'used' ? used : mode === 'favorite'
                ? (favorites.has(scene.id) ? 100000 : 0) + personal * 500 + used
                : mode === 'smart' ? used * 400 + personal * 500 + curated : curated);
        }
    }
    return scenes.toSorted((a, b) => {
        const relevant = (relevance.get(b.id) ?? 0) - (relevance.get(a.id) ?? 0);
        if (relevant) return relevant;
        if (mode === 'title') return titleOrder.compare(String(a.title), String(b.title)) || baseOrder(a, b);
        return (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0) || baseOrder(a, b);
    });
}

// Remember only the rendered range; route scroll restoration owns the position.
const browseRanges = new Map<string, number>();
/** Owns workspace state and lifecycle; the view only binds presentation. */
export function useSceneExplorerWorkspace() {
    interface ExplorerCuration extends CurationData, SceneUXConfig {
        moodRails?: Array<{
            character: string;
            icon?: string;
            title: string;
            subtitle: string;
            query: string;
        }>;
        recommendationReasons?: Record<string, string>;
    }
    const PAGE_SIZE = 24;
    const FAV_KEY = 'aics_scene_favorites';
    const route = useRoute();
    const sceneStore = useSceneStore();
    const toast = useToast();
    // loadBrowserScenes supplies an owned snapshot; browsing replaces it, never edits its rows.
    const scenes = shallowRef<ExplorerScene[]>([]);
    const curation = ref<ExplorerCuration>({ curatedSceneIds: [], moodRails: [], signatureSceneIds: [], reviewSceneIds: [] });
    const profile = ref<PreferenceProfile>(buildPreferenceProfile([]));
    const loading = ref(true);
    const loadError = ref('');
    const viewActive = ref(true);
    const listRoot = ref<HTMLElement | null>(null);
    const loadSentinel = ref<HTMLElement | null>(null);
    const drawerScene = ref<ExplorerScene | null>(null);
    const requestedScene = computed(() => route.path === '/scene-explorer' && typeof route.query.scene === 'string' ? route.query.scene : '');
    let handledScene = '', linkedViewer = false, closingLinked = false;
    watch(drawerScene, scene => {
        if (scene) closingLinked = false;
        else { closingLinked = linkedViewer; linkedViewer = false; }
    }, { flush: 'sync' });
    function finishSceneClose() {
        if (!closingLinked) return;
        closingLinked = false;
        if (route.path === '/scene-explorer' && !drawerScene.value && !document.hidden && document.activeElement === document.body)
            document.getElementById('sceneSearch')?.focus({ preventScroll: true });
    }
    function readFavorites() {
        try {
            const value = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
            return new Set<string>(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
        }
        catch {
            return new Set<string>();
        }
    }
    const favs = ref(readFavorites());
    const hiddenIds = ref(readHiddenScenes());
    const localUsage = ref(readSceneUsage());
    const defaultTier = Object.keys(localUsage.value).length || favs.value.size ? 'personal' : 'core';
    const filters = useSceneExplorerFilters(defaultTier);
    const { searchQuery, debouncedQuery, activeTheme, fChar, fSeason, fTime, fSeries,
        fRating, fTier, sortBy, showHidden, resetFilters } = filters;
    /** 首帧数据就绪标记：避免初始化时赋初值触发数据 watch 重复加载 */
    let dataReady = false;
    /**
     * 筛选期间的位置锚点（F3.2）：把列表抽短会让文档变矮，浏览器随即把滚动位置钳掉，
     * 清空筛选后用户就回不到原处（实测 700 → 473）。这里记住塌缩前的位置，等列表长回来再恢复。
     *
     * 只在"还没有待恢复锚点"时重新记：清空筛选那一次读到的是已经被钳掉的位置，
     * 不能拿它当新锚点，否则恢复目标就被自己覆盖掉了。
     * 用户在筛选状态里自己滚动过（真实手势）就放弃恢复，不把人拽回旧位置。
     */
    let filterAnchor: ScrollAnchor | null = null;
    let stopWatchingUserScroll: (() => void) | null = null;
    let cancelFilterRestore: (() => void) | null = null;
    function clearFilterAnchor() {
        filterAnchor = null;
        cancelFilterRestore?.();
        cancelFilterRestore = null;
        stopWatchingUserScroll?.();
        stopWatchingUserScroll = null;
    }
    function holdFilterAnchor() {
        if (!filterAnchor) {
            const captured = captureScrollAnchor();
            if (!captured)
                return;
            filterAnchor = captured;
            stopWatchingUserScroll = watchForUserScroll(clearFilterAnchor);
        }
        // 取消句柄是本组合式函数自己的：筛选随后要写 URL，路由的取消不能连带干掉这一路。
        // 文档还没长回来时原语会超时放弃并把锚点留着，等下一次筛选变化（例如清空）再试。
        cancelFilterRestore?.();
        cancelFilterRestore = restoreScrollAnchor(filterAnchor, {
            shouldContinue: () => filterAnchor !== null,
            onRestored: clearFilterAnchor,
            onAbandoned: () => { cancelFilterRestore = null; },
        });
    }
    watch(debouncedQuery, holdFilterAnchor);
    let loadRevision = 0;
    onUnmounted(() => { dataReady = false; loadRevision++; clearFilterAnchor(); });
    const manualCompanion = ref<'nene' | 'natsume' | null>(null);
    const companionId = computed<'nene' | 'natsume'>(() => {
        if (manualCompanion.value) return manualCompanion.value;
        if (fChar.value === 'natsume')
            return 'natsume';
        if (fChar.value === 'nene')
            return 'nene';
        const q = searchQuery.value.toLowerCase();
        if (q.includes('natsume') || q.includes('夏目'))
            return 'natsume';
        if (q.includes('nene') || q.includes('宁宁'))
            return 'nene';
        return 'nene';
    });
    const browseKey = computed(() => JSON.stringify([runtimeResourceIdentity(), sceneStore.version,
        debouncedQuery.value.trim(), activeTheme.value, fChar.value, fSeason.value, fTime.value,
        fSeries.value, fRating.value, fTier.value, sortBy.value, showHidden.value]));
    const visible = ref(browseRanges.get(browseKey.value) ?? PAGE_SIZE);
    watch(browseKey, key => { visible.value = browseRanges.get(key) ?? PAGE_SIZE; }, { flush: 'sync' });
    watch(visible, count => {
        const key = browseKey.value;
        browseRanges.delete(key);
        if (count > PAGE_SIZE) browseRanges.set(key, count);
        while (browseRanges.size > 16) browseRanges.delete(browseRanges.keys().next().value!);
    }, { flush: 'sync' });
    // --- derived ---
    const moodRails = computed(() => curation.value.moodRails?.length ? curation.value.moodRails : DEFAULT_RAILS);
    const matureCount = computed(() => scenes.value.filter(s => s.mature).length);
    const hiddenCount = computed(() => hiddenIds.value.size);
    const usedCount = computed(() => Object.keys(localUsage.value).length);
    // A core/character shard cannot provide a full-library count.
    const browseTarget = computed<SceneBrowseTarget>(() => requestedScene.value ? 'all' : fChar.value !== 'all'
        ? fChar.value as SceneBrowseTarget
        : debouncedQuery.value.trim() || fTier.value !== 'core' ? 'all' : 'core');
    const favoriteCount = computed(() => browseTarget.value === 'all'
        ? scenes.value.filter(s => favs.value.has(s.id) || uxIsFav(s, profile.value)).length : null);
    const availableCount = computed(() => browseTarget.value === 'all'
        ? scenes.value.filter(s => !hiddenIds.value.has(s.id)).length : null);
    const tierLabel = computed(() => {
        if (showHidden.value)
            return t('hidden');
        if (debouncedQuery.value.trim())
            return t('results');
        return ({ personal: t('myFrequent'), core: t('core'), featured: t('featured'), signature: t('signature'), curated: t('featured'), all: t('entireLibrary') } as Record<string, string>)[fTier.value] || t('scene');
    });
    const classification = computed(() => {
        const config = curation.value;
        const core = new Set(Array.isArray(config.personaCoreSceneIds) ? config.personaCoreSceneIds : []);
        const tiers = new Map<string, ReturnType<typeof uxTier>>();
        // Preserve signature > review > curated precedence, including overlaps.
        for (const name of ['signature', 'review', 'curated'] as const) {
            const ids = config[`${name}SceneIds`];
            if (Array.isArray(ids)) for (const id of ids) if (!tiers.has(id)) tiers.set(id, name);
        }
        return { core, tiers };
    });
    function tier(s: ExplorerScene) { return classification.value.tiers.get(s.id) || 'standard'; }
    function isCore(s: ExplorerScene) { return classification.value.core.has(s.id); }
    function personalReason(s: ExplorerScene) {
        const usage = usageFor(s);
        const localReason = usage
            ? t('usedCount', { count: usage.uses }) + (usage.lastUsed ? ' · ' + t('lastUsed', { when: relativeUsedAt(usage.lastUsed) }) : '')
            : '';
        const r = localReason || uxPersonalReason(s, profile.value) || (curation.value.recommendationReasons || {})[s.id] || '';
        return /实机生成与直接视觉复核/.test(r) ? '' : r;
    }
    function usageFor(s: ExplorerScene): SceneUsageRecord | undefined { return localUsage.value[s.id]; }
    function isPersonalScene(s: ExplorerScene) {
        return Boolean(usageFor(s) || favs.value.has(s.id) || uxIsFav(s, profile.value));
    }
    function relativeUsedAt(timestamp: number) {
        const days = Math.max(0, Math.floor((Date.now() - timestamp) / 86400000));
        return days === 0 ? t('today') : days === 1 ? t('yesterday') : days < 30 ? t('daysAgo', { days }) : t('older');
    }
    const searching = computed(() => !!debouncedQuery.value.trim());
    const queryAnalysis = computed(() => uxAnalyze(debouncedQuery.value, curation.value));
    const searchDocuments = computed(() => searching.value
        ? new Map(scenes.value.map(scene => [scene, prepareSceneSearch(scene, [primaryCategory(scene), sceneTimeIndexLabel(scene.timeOfDay)])])) : null);
    // Release normalized strings when clearing a search, including a cached page.
    watch(searching, active => { if (!active) void searchDocuments.value; }, { flush: 'sync' });
    const themeCandidates = computed(() => {
        // 用 debounce 后的值：直接读 searchQuery 会让下面的过滤+排序在每次击键时重跑
        const q = debouncedQuery.value.trim().toLowerCase();
        const analysis = q ? queryAnalysis.value : undefined;
        const documents = searchDocuments.value;
        const collection = fTier.value, hidden = showHidden.value;
        const needsTier = !hidden && ((!q && collection === 'featured') || !['all', 'personal', 'featured', 'core'].includes(collection));
        return scenes.value.filter(s => {
            if (hidden ? !hiddenIds.value.has(s.id) : hiddenIds.value.has(s.id))
                return false;
            if (!matchesSeries(s, fSeries.value))
                return false;
            if (fChar.value !== 'all' && s.char !== fChar.value)
                return false;
            if (fSeason.value !== 'all' && s.season !== fSeason.value)
                return false;
            if (!matchesTime(s, fTime.value))
                return false;
            if (fRating.value !== 'all' && (s.rating || (s.mature ? 'R18' : 'All')) !== fRating.value)
                return false;
            if (!hidden) {
                if (!q && collection === 'personal' && !isPersonalScene(s))
                    return false;
                if (!q && collection === 'core' && !isCore(s))
                    return false;
                if (needsTier) {
                    const selected = tier(s);
                    if (collection === 'featured' ? selected !== 'signature' && selected !== 'curated' : selected !== collection) return false;
                }
            }
            if (sortBy.value === 'favorite' && !favs.value.has(s.id) && !uxIsFav(s, profile.value))
                return false;
            return !analysis || uxMatchesSearch(documents!.get(s)!, analysis);
        });
    });
    const themeCounts = computed<Record<string, number>>(() => {
        const counts = new Map<string, number>();
        const candidates = themeCandidates.value;
        for (const scene of candidates) {
            const category = primaryCategory(scene);
            counts.set(category, (counts.get(category) ?? 0) + 1);
        }
        return Object.fromEntries(THEME_DEFS.map(theme => [theme.id, theme.id === 'all'
            ? candidates.length : theme.categories.reduce((total, category) => total + (counts.get(category) ?? 0), 0)]));
    });
    function themeCount(id: string) { return themeCounts.value[id] || 0; }
    const filtered = computed(() => {
        const r = activeTheme.value === 'all' ? themeCandidates.value : themeCandidates.value.filter(s => matchesTheme(s, activeTheme.value));
        const analysis = searching.value ? queryAnalysis.value : undefined;
        const documents = searchDocuments.value;
        // 相关度先算一遍存 Map:原先在比较器里每次比较都调 uxSearchScore 两次,
        // 297 条 ≈ 每次重算 4900 次评分,每次还带字符串归一化
        const relevance = new Map<string, number>();
        if (analysis) {
            for (const s of r) {
                relevance.set(s.id, uxSearchScore(documents!.get(s)!, analysis));
            }
        }
        return orderExplorerScenes(r, { mode: sortBy.value, curation: curation.value,
            profile: profile.value, usage: localUsage.value, favorites: favs.value, relevance });
    });
    const paged = computed(() => filtered.value.slice(0, visible.value));
    const documentVisibility = useDocumentVisibility();
    function refreshInfiniteScroll() {
        void nextTick(() => {
            if (!viewActive.value || route.path !== '/scene-explorer' || documentVisibility.value !== 'visible'
                || loading.value || loadError.value || drawerScene.value || visible.value >= filtered.value.length) return;
            const marker = loadSentinel.value;
            if (!marker?.isConnected || !marker.getClientRects().length || marker.getBoundingClientRect().top > window.innerHeight + 600) return;
            visible.value = Math.min(visible.value + PAGE_SIZE, filtered.value.length);
        });
    }
    // Observe the list's end, not html: the desktop shell keeps html viewport-high
    // even when its overflowing document continues below that element's box.
    useIntersectionObserver(loadSentinel, entries => {
        if (entries.some(entry => entry.isIntersecting)) refreshInfiniteScroll();
    }, { rootMargin: '600px 0px' });
    watch([filtered, loading, drawerScene, documentVisibility, viewActive, () => route.path], refreshInfiniteScroll, { flush: 'post' });
    useResizeObserver(listRoot, refreshInfiniteScroll);
    const searchIntent = computed(() => {
        const q = debouncedQuery.value.trim();
        const analysis = queryAnalysis.value;
        return {
            expansion: q && ['personal', 'core', 'featured'].includes(fTier.value) ? t('expandedSearch') : '',
            intents: analysis.intents || [],
            description: q ? t('searchFields') : t('queryHint'),
            personal: profile.value.entries ? t('sortedHistory', { count: profile.value.entries }) : t('noHistory'),
        };
    });
    // Browser rows belong to an immutable snapshot; derive labels only when shown.
    const visualLabels = new WeakMap<ExplorerScene, ReturnType<typeof sceneVisualLabels>>();
    function dv(scene: ExplorerScene) {
        let labels = visualLabels.get(scene);
        if (!labels) { labels = sceneVisualLabels(scene); visualLabels.set(scene, labels); }
        return labels;
    }
    function toggleFav(id: string) {
        const previousFocus = document.activeElement;
        const next = new Set(favs.value);
        if (next.has(id)) next.delete(id); else next.add(id);
        try {
            localStorage.setItem(FAV_KEY, JSON.stringify([...next]));
            favs.value = next;
            restoreRemovedFocus(previousFocus);
        } catch { toast.error(t('favoriteNotSaved')); }
    }
    function toggleHidden(id: string) {
        const previousFocus = document.activeElement;
        const next = new Set(hiddenIds.value);
        if (next.has(id)) next.delete(id); else next.add(id);
        try {
            writeHiddenScenes(next);
            hiddenIds.value = next;
            restoreRemovedFocus(previousFocus);
        } catch { toast.error(t('hiddenNotSaved')); }
    }
    function restoreRemovedFocus(previousFocus: Element | null) {
        void nextTick(() => { if (previousFocus && !previousFocus.isConnected && document.activeElement === document.body) document.getElementById('sceneSearch')?.focus(); });
    }
    function applyMoodRail(rail: {
        character: string;
        query: string;
    }) {
        resetFilters();
        fTier.value = 'all';
        searchQuery.value = rail.query;
        activeTheme.value = 'all';
        if (rail.character === 'nene' || rail.character === 'natsume')
            manualCompanion.value = rail.character;
        nextTick(() => document.getElementById('sceneSearch')?.focus());
    }
    let preferenceLoad: Promise<PreferenceProfile | null> | undefined;
    let loadedTarget: SceneBrowseTarget | undefined, loadedVersion: number | undefined;
    async function refreshScenes(target: SceneBrowseTarget, reuseCatalog = false): Promise<boolean> {
        const revision = ++loadRevision;
        loading.value = true;
        loadError.value = '';
        // Start independent storage and catalog reads together; reuse preferences
        // across filters, but refresh them on an explicit reload or new page visit.
        preferenceLoad ??= artworkRepository.readPreferenceHistory().then(buildPreferenceProfile).catch(() => null);
        try {
            const retained = reuseCatalog && loadedTarget === target && loadedVersion === sceneStore.version;
            const sourceVersion = sceneStore.version;
            const [catalog, nextProfile] = await Promise.all([retained ? null : sceneStore.loadBrowserScenes(target), preferenceLoad]);
            if (revision !== loadRevision) return false;
            if (catalog) {
                scenes.value = catalog.scenes as ExplorerScene[];
                curation.value = catalog.curation as ExplorerCuration;
                loadedTarget = target; loadedVersion = sourceVersion;
            }
            if (nextProfile) profile.value = nextProfile;
            return true;
        } catch (e) {
            if (revision === loadRevision) loadError.value = e instanceof Error ? e.message : String(e);
            return false;
        } finally {
            if (revision === loadRevision) loading.value = false;
        }
    }
    async function openWorkspace(reuseCatalog = false) {
        const openingRevision = ++loadRevision;
        dataReady = false;
        preferenceLoad = undefined;
        // Flush route-derived filters before enabling the user-intent watcher.
        await nextTick();
        if (openingRevision !== loadRevision) return;
        dataReady = true;
        await refreshScenes(browseTarget.value, reuseCatalog);
    }
    function init() { return openWorkspace(); }
    // Query changes only fetch when crossing core/full coverage, never per key.
    watch(browseTarget, target => { if (dataReady) void refreshScenes(target); });
    watch(() => sceneStore.version, () => {
        loadRevision++; loadedTarget = undefined; drawerScene.value = null; handledScene = '';
        if (dataReady) {
            scenes.value = []; curation.value = {};
            void refreshScenes(browseTarget.value);
        }
    });
    watch([requestedScene, loading], ([id, pending]) => {
        if (!id) {
            handledScene = '';
            if (linkedViewer) drawerScene.value = null;
            return;
        }
        if (!dataReady || pending || loadError.value || id === handledScene) return;
        handledScene = id;
        const scene = scenes.value.find(item => item.id === id);
        if (scene) { drawerScene.value = scene; linkedViewer = true; }
        else { if (linkedViewer) drawerScene.value = null; toast.error(t('linkedMissing')); }
    }, { flush: 'post' });
    onMounted(() => { init(); });
    let activatedOnce = false;
    onActivated(() => {
        viewActive.value = true;
        refreshInfiniteScroll();
        if (!activatedOnce) { activatedOnce = true; return; }
        favs.value = readFavorites(); hiddenIds.value = readHiddenScenes(); localUsage.value = readSceneUsage();
        void openWorkspace(true);
    });
    onDeactivated(() => {
        viewActive.value = false;
        dataReady = false; loadRevision++; clearFilterAnchor();
        drawerScene.value = null; handledScene = ''; linkedViewer = false; closingLinked = false;
    });
    return {
        ...filters,
        companionId, scenes, manualCompanion, moodRails, applyMoodRail,
        visible, filtered, listRoot, loadSentinel, tierLabel, usedCount, favoriteCount, hiddenCount, availableCount,
        THEME_DEFS, themeCount, searchIntent, matureCount, loading,
        loadError, init, paged, usageFor, isCore,
        tier, charName, seasonLabel, timeLabel, personalReason, drawerScene, finishSceneClose,
        dv, quickCreateUrl, toggleHidden, hiddenIds, favs, toggleFav,
    };
}
