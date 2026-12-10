import { computed, nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { LocationQueryRaw, RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import type { GalleryCatalog, GalleryCursor, GalleryQuery } from '@/application/artwork/galleryQuery';
import { artworkRepository } from '@/storage/artworkRepository';
import { imageMediaSession } from '@/platform/imageMediaSession';
import { onDesktopRuntime } from '@/platform/desktop/runtime';
import { artworkIdKey, artworkTags, dayGroup, searchHaystack } from './galleryHelpers';
import { buildMasonryGroups, type MasonryGroup } from './useGalleryListMotion';
import {
  artworkCharacterIds,
  beginGalleryProjectRead,
  captureGallerySource,
  createSmartAlbumMatcher,
  galleryProjects,
  UNASSIGNED_CHARACTER_ID,
  type GalleryProject,
} from './galleryStorage';
import { artworkGenerationConditions, emptyGenerationConditions, GENERATION_FILTER_FIELDS, generationConditionOptions, generationConditionLabel, matchesGenerationConditions, normalizeGalleryFilterSnapshot, normalizeGenerationConditions, type GalleryFilterSnapshot } from './galleryGenerationConditions';
import { useBrowseSearch } from '@/composables/useBrowseSearch';

const QUERY_PAGE_SIZE = 24;
const QUERY_MAX_PAGE_SIZE = 200;

/** Only requested pages enter Vue. Counts and cover representatives come from the authority. */
function useGalleryQuery(options: {
  history: Ref<ArtworkRecord[]>; projects: Ref<GalleryProject[]>; loading: Ref<boolean>; reading: Ref<boolean>; error: Ref<string>;
  query: () => GalleryQuery; active: () => boolean;
}) {
  const catalog = shallowRef<GalleryCatalog | null>(null), total = shallowRef(0), cursor = shallowRef<GalleryCursor | null>(null);
  const enabled = shallowRef(!!artworkRepository.readGalleryPage);
  let controller: AbortController | null = null, sequence = 0, started = false, identity = imageMediaSession();
  let flight: Promise<boolean> | null = null, publishingProjects = false, requestedQuery = '';
  function cancel() { sequence++; controller?.abort(); controller = null; options.reading.value = false; flight = null; }
  function invalidate() {
    enabled.value = !!artworkRepository.readGalleryPage;
    if (identity === imageMediaSession()) return;
    identity = imageMediaSession(); cancel(); options.loading.value = false; options.error.value = '作品库连接已变化，请重新读取'; catalog.value = null; cursor.value = null; total.value = 0; options.history.value = []; options.projects.value = [];
  }
  const stopRuntime = onDesktopRuntime(invalidate);
  watch(imageMediaSession, invalidate, { flush: 'sync' });
  function read(reset: boolean, refreshCatalog: boolean, retain = QUERY_PAGE_SIZE): Promise<boolean> {
    if (!enabled.value || !options.active()) return Promise.resolve(false);
    if (!reset && flight) return flight;
    cancel(); started = true;
    const version = sequence, source = captureGallerySource(), abort = new AbortController(); controller = abort;
    const current = () => version === sequence && !abort.signal.aborted && source.isCurrent() && options.active();
    const projectRead = beginGalleryProjectRead(options.projects, source, current);
    const query = structuredClone(options.query()); requestedQuery = JSON.stringify(query);
    const firstCursor = reset ? null : cursor.value;
    const coldWall = reset && refreshCatalog && !catalog.value && cursor.value === null
      && retain <= QUERY_PAGE_SIZE && !options.history.value.length
      && !query.favoriteOnly && !query.projectId && !query.characterId && !query.search && !query.tag
      && !Object.values(query.generation ?? {}).some(Boolean);
    let firstPaint = false;
    options.reading.value = true; options.loading.value = !options.history.value.length; options.error.value = '';
    const operation = (async () => {
      try {
        const [page, initialDirectory, initialProjects] = await Promise.all([
          source.repository.readGalleryPage!(query, firstCursor, abort.signal, Math.min(QUERY_MAX_PAGE_SIZE, Math.max(QUERY_PAGE_SIZE, retain))).then(page => {
            // The page already carries its own validated revision. Show it
            // while the slower directory is still aggregating facet counts.
            // Do not expose its cursor until both snapshots agree.
            if (coldWall && controller === abort && current() && page.items.length) {
              options.history.value = page.items.slice();
              total.value = page.total;
              options.loading.value = false;
              firstPaint = true;
            }
            return page;
          }),
          refreshCatalog ? source.repository.readGalleryCatalog!(abort.signal) : null,
          refreshCatalog ? source.repository.readProjects() : null,
        ]);
        let directory = initialDirectory, projects = initialProjects;
        if (!current()) return false;
        if (!refreshCatalog && (!catalog.value || catalog.value.revision !== page.revision || catalog.value.projectsVersion !== page.projectsVersion)) {
          [directory, projects] = await Promise.all([source.repository.readGalleryCatalog!(abort.signal), source.repository.readProjects()]);
          if (!current()) return false;
        }
        if (directory && (directory.revision !== page.revision || directory.projectsVersion !== page.projectsVersion))
          throw new Error('作品库在读取期间发生变更，请重新读取');
        if (reset && page.items.length < retain) {
          const ids = new Set(page.items.map(item => String(item.id).trim()));
          while (page.items.length < retain && page.nextCursor) {
            const limit = Math.min(QUERY_MAX_PAGE_SIZE, retain - page.items.length);
            const next = await source.repository.readGalleryPage!(query, page.nextCursor, abort.signal, limit);
            if (!current()) return false;
            for (const item of next.items) {
              const id = String(item.id).trim();
              if (ids.has(id)) throw new Error('作品分页含重复记录，请重新读取');
              ids.add(id);
            }
            page.items.push(...next.items); page.nextCursor = next.nextCursor;
          }
        }
        const previous = reset ? [] : options.history.value;
        const ids = new Set(previous.map(item => String(item.id).trim()));
        if (page.items.some(item => ids.has(String(item.id).trim()))) throw new Error('作品分页含重复记录，请重新读取');
        if (!firstPaint) options.history.value = [...previous, ...page.items];
        total.value = page.total; cursor.value = page.nextCursor;
        if (directory) catalog.value = directory;
        if (projects) { publishingProjects = true; try { projectRead.publish(galleryProjects(projects)); } finally { publishingProjects = false; } }
        return true;
      } catch (error) {
        if (current()) options.error.value = error instanceof Error ? error.message : String(error);
        return false;
      } finally {
        source.release(); projectRead.finish();
        if (version === sequence) { options.loading.value = false; options.reading.value = false; controller = null; flight = null; }
      }
    })();
    flight = operation;
    return operation;
  }
  const hasMore = computed(() => cursor.value !== null);
  const directoryPending = computed(() => enabled.value && options.reading.value && !catalog.value);
  async function more() { return !hasMore.value || await read(false, false); }
  async function all() {
    const query = JSON.stringify(options.query()), source = imageMediaSession();
    while (hasMore.value) if (!await read(false, false, QUERY_MAX_PAGE_SIZE) || query !== JSON.stringify(options.query()) || source !== imageMediaSession()) return false;
    return !options.error.value;
  }
  async function refresh() {
    return read(true, true, options.history.value.length);
  }
  watch(() => JSON.stringify(options.query()), nextQuery => {
    if (!started || !enabled.value || requestedQuery === nextQuery) return;
    cancel(); options.history.value = []; cursor.value = null; total.value = 0;
    void read(true, false);
  });
  watch(options.projects, () => { if (started && enabled.value && !publishingProjects) void read(true, true); }, { deep: true, flush: 'sync' });
  onDeactivated(cancel);
  onScopeDispose(() => { cancel(); stopRuntime(); });
  return { enabled, catalog, directoryPending, total, hasMore, more, all, refresh };
}

const generationQueryKeys = { engine: 'gEngine', model: 'gModel', outfit: 'gOutfit', seed: 'gSeed', size: 'gSize', reviewState: 'gState' } as const;

interface UseGalleryFiltersOptions {
  history: Ref<ArtworkRecord[]>;
  indexLoading: Ref<boolean>;
  loading: Ref<boolean>;
  loadError: Ref<string>;
  projects: Ref<GalleryProject[]>;
  ratioOf: (item: ArtworkRecord) => number;
  columnCount: Ref<number>;
  route: RouteLocationNormalizedLoaded;
  router: Router;
  onFilterReset?: () => void;
  isViewActive?: () => boolean;
  deferQueryRestore?: () => boolean;
}

/**
 * Manages gallery filtering (favorites, project, search),
 * pagination, day grouping, and URL query synchronization.
 */
export function useGalleryFilters(options: UseGalleryFiltersOptions) {
  const { history, projects, ratioOf, columnCount, route, router, onFilterReset, isViewActive, deferQueryRestore } = options;

  const favoriteOnly = ref(false);
  const projectFilter = ref('');
  const projectUnavailable = computed(() => !!projectFilter.value && !projects.value.some(project => project.id === projectFilter.value));
  const projectOptions = computed(() => [
    { value: '', label: '全部画册' }, ...projects.value.map(project => ({ value: project.id, label: project.smartRule ? `${project.title} · 智能` : project.title })),
    ...(projectUnavailable.value ? [{ value: projectFilter.value, label: `画册未找到 · ${projectFilter.value}` }] : []),
  ]);
  const characterFilter = ref('');
  const { query: searchQuery, settledQuery, restoreQuery } = useBrowseSearch();
  const tagFilter = ref('');
  const generationConditions = ref(emptyGenerationConditions());
  const query = useGalleryQuery({ history, projects, loading: options.loading, reading: options.indexLoading, error: options.loadError,
    query: () => ({ favoriteOnly: favoriteOnly.value, projectId: projectFilter.value, characterId: characterFilter.value,
      search: settledQuery.value, tag: tagFilter.value, generation: { ...generationConditions.value } }), active: () => isViewActive?.() !== false });
  const generationIndex = computed(() => new Map(history.value.map(item => [item, artworkGenerationConditions(item)])));
  const recordedGenerationOptions = computed(() => generationConditionOptions(generationIndex.value.values(), emptyGenerationConditions()));
  const generationOptions = computed(() => Object.fromEntries(GENERATION_FILTER_FIELDS.map(field => {
    const options = query.enabled.value ? (query.catalog.value?.generation[field] || [])
      .toSorted((a, b) => b.count - a.count || a.value.localeCompare(b.value))
      .map(item => ({ value: item.value, label: `${generationConditionLabel(field, item.value)} · ${item.count}` }))
      : recordedGenerationOptions.value[field], selected = generationConditions.value[field];
    // Recorded counts are positive; the only zero entry is "missing", which
    // sorts before all "v:" values. An unknown selection therefore appends.
    return [field, !selected || options.some(option => option.value === selected) ? options
      : [...options, { value: selected, label: `${generationConditionLabel(field, selected)} · 0` }]];
  })) as ReturnType<typeof generationConditionOptions>);
  const generationFilterCount = computed(() => GENERATION_FILTER_FIELDS.filter(field => generationConditions.value[field]).length);
  const filterSnapshot = computed<GalleryFilterSnapshot>(() => ({
    favoriteOnly: favoriteOnly.value, projectFilter: projectFilter.value, searchQuery: searchQuery.value.trim(),
    tagFilter: tagFilter.value, characterFilter: characterFilter.value, generation: { ...generationConditions.value },
  }));
  const tagOptions = computed(() => {
    const counts = new Map<string, number>();
    if (query.enabled.value) for (const item of query.catalog.value?.tags || []) counts.set(item.value, item.count);
    else for (const item of history.value) for (const tag of artworkTags(item)) counts.set(tag, (counts.get(tag) || 0) + 1);
    if (tagFilter.value && !counts.has(tagFilter.value)) counts.set(tagFilter.value, 0);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([value, count]) => ({ value, label: `${value} · ${count}` }));
  });

  /* ---------- 派生数据 ---------- */
  // Sorting and prompt normalization depend on library metadata, not the current
  // query. Keep these separate so each keystroke only scans the prepared rows.
  const sortedHistory = computed(() => history.value
    .map(item => ({ item, timestamp: artworkTimestamp(item) }))
    .sort((a, b) => b.timestamp - a.timestamp)
    .map(entry => entry.item));
  const selectedProject = computed(() => projects.value.find(item => item.id === projectFilter.value));
  const smartRule = computed(() => selectedProject.value?.smartRule);
  const smartMatcher = computed(() => smartRule.value ? createSmartAlbumMatcher(smartRule.value, projects.value) : null);
  const searching = computed(() => settledQuery.value.trim().length > 0 || Boolean(smartRule.value?.search));
  const searchIndex = computed(() => searching.value
    ? new Map(history.value.map(item => [item, searchHaystack(item)])) : null);
  // A cleared search no longer needs normalized prompts or their reactive
  // dependencies. Force lazy computed invalidation to release that memory even
  // when the cached gallery stays mounted. Nonempty keystrokes reuse the index.
  watch(searching, active => { if (!active) void searchIndex.value; }, { flush: 'sync' });
  const projectIds = computed(() => {
    const project = projects.value.find(item => item.id === projectFilter.value);
    return project && !project.smartRule ? new Set(project.history_ids.map(artworkIdKey)) : null;
  });
  const visible = computed(() => {
    if (query.enabled.value) return history.value;
    const favorites = favoriteOnly.value, tag = tagFilter.value;
    const ids = projectFilter.value ? projectIds.value : null;
    const terms = settledQuery.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const index = searching.value ? searchIndex.value : null;
    const generation = generationFilterCount.value ? generationIndex.value : null;
    const matchesSmart = smartMatcher.value;
    return sortedHistory.value.filter(item => {
      if (projectFilter.value && !selectedProject.value) return false;
      if (matchesSmart && !matchesSmart(item, index?.get(item))) return false;
      if (characterFilter.value) {
        const ids = artworkCharacterIds(item);
        if (characterFilter.value === UNASSIGNED_CHARACTER_ID ? ids.length > 0 : !ids.includes(characterFilter.value)) return false;
      }
      if (favorites && !item.favorite) return false;
      if (ids && !ids.has(artworkIdKey(item.id))) return false;
      if (tag && !artworkTags(item).includes(tag)) return false;
      if (generation && !matchesGenerationConditions(generation.get(item)!, generationConditions.value)) return false;
      return !index || terms.every(term => index.get(item)!.includes(term));
    });
  });

  const favoriteCount = computed(() => query.enabled.value ? query.catalog.value?.favoriteCount || 0 : history.value.filter(i => i.favorite).length);
  const visibleTotal = computed(() => query.enabled.value ? query.total.value : visible.value.length);
  const countLabel = computed(() => options.indexLoading.value ? `已载入 ${visible.value.length} 幅 · 正在读取…`
    : options.loadError.value ? `已载入 ${visible.value.length} 幅 · 数量待确认` : `${visibleTotal.value} 幅作品`);

  /* Rendering and storage pages grow only when the wall or viewer requests more. */
  // Each card owns several interactive controls; bound synchronous mount work.
  const PAGE_SIZE = 12;
  const renderLimit = ref(PAGE_SIZE);
  const pagedVisible = computed(() => visible.value.slice(0, renderLimit.value));
  const hasMoreToRender = computed(() => visible.value.length > pagedVisible.value.length || query.enabled.value && query.hasMore.value);

  /* ---------- 时间分组与按比例展墙 ---------- */
  const groups = computed(() => {
    const buckets = new Map<string, ArtworkRecord[]>();
    pagedVisible.value.forEach(item => {
      const key = dayGroup(artworkTimestamp(item));
      const list = buckets.get(key);
      if (list) list.push(item);
      else buckets.set(key, [item]);
    });
    return [...buckets.entries()].map(([key, items]) => ({ key, items }));
  });

  let previousOrder: Array<{ key: string; ids: Array<string | number> }> = [], previousColumnCount = 0;
  const masonryGroups = computed<MasonryGroup[]>((previous) => {
    const input = groups.value, count = columnCount.value;
    // Decode corrections and appended pages must not destroy already painted
    // rows. A different filter/order or column count starts a fresh layout.
    const keepPlacement = count === previousColumnCount && previousOrder.every((group, index) =>
      input[index]?.key === group.key && group.ids.every((id, itemIndex) => input[index]?.items[itemIndex]?.id === id));
    previousOrder = input.map(group => ({ key: group.key, ids: group.items.map(item => item.id) }));
    previousColumnCount = count;
    return buildMasonryGroups(input, ratioOf, count, keepPlacement ? previous : []);
  });

  function applyFilterSnapshot(raw: GalleryFilterSnapshot) {
    const snapshot = normalizeGalleryFilterSnapshot(raw);
    favoriteOnly.value = snapshot.favoriteOnly;
    projectFilter.value = snapshot.projectFilter;
    characterFilter.value = snapshot.characterFilter;
    restoreQuery(snapshot.searchQuery);
    tagFilter.value = snapshot.tagFilter;
    if (GENERATION_FILTER_FIELDS.some(field => generationConditions.value[field] !== snapshot.generation[field]))
      generationConditions.value = snapshot.generation;
  }
  function resetGalleryFilters() {
    applyFilterSnapshot(normalizeGalleryFilterSnapshot(null));
  }

  /* ---------- 筛选状态进 URL（2026-08-30 UX 审计 P1）---------- */
  let queryRestorePending = false;
  function restoreFiltersFromQuery() {
    if (route.path !== '/gallery') { cleanupFilterSync(); return; }
    if (deferQueryRestore?.()) { queryRestorePending = true; return; }
    queryRestorePending = false;
    const q = route.query;
    applyFilterSnapshot({
      favoriteOnly: q.fav === '1', projectFilter: typeof q.project === 'string' ? q.project : '',
      characterFilter: typeof q.character === 'string' ? q.character : '',
      searchQuery: typeof q.q === 'string' ? q.q : '', tagFilter: typeof q.tag === 'string' ? q.tag : '',
      generation: normalizeGenerationConditions(Object.fromEntries(GENERATION_FILTER_FIELDS.map(field => [field, q[generationQueryKeys[field]]]))),
    });
  }
  function restoreDeferredFiltersFromQuery() {
    // Closing the viewer alone is not a navigation. Its tag action may still
    // be waiting for the URL debounce and must not be replaced by the old URL.
    if (queryRestorePending) restoreFiltersFromQuery();
  }

  let syncTimer: ReturnType<typeof setTimeout> | null = null;

  function syncFiltersToQuery() {
    if (route.path !== '/gallery' || (isViewActive && !isViewActive())) return;
    const q = route.query;
    const fav = q.fav === '1';
    const project = typeof q.project === 'string' ? q.project : '';
    const term = typeof q.q === 'string' ? q.q : '';
    const tag = typeof q.tag === 'string' ? q.tag : '';
    const character = typeof q.character === 'string' ? q.character : '';
    if (fav === favoriteOnly.value && project === projectFilter.value && character === characterFilter.value && term === searchQuery.value.trim() && tag === tagFilter.value
      && GENERATION_FILTER_FIELDS.every(field => (q[generationQueryKeys[field]] || '') === generationConditions.value[field])) {
      cleanupFilterSync();
      return;
    }
    if (syncTimer)
      clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      if (route.path !== '/gallery' || (isViewActive && !isViewActive())) return;
      const query: LocationQueryRaw = { ...route.query };
      for (const field of GENERATION_FILTER_FIELDS) {
        if (generationConditions.value[field]) query[generationQueryKeys[field]] = generationConditions.value[field];
        else delete query[generationQueryKeys[field]];
      }
      if (tagFilter.value) query.tag = tagFilter.value;
      else delete query.tag;
      if (characterFilter.value) query.character = characterFilter.value;
      else delete query.character;
      if (favoriteOnly.value)
        query.fav = '1';
      else
        delete query.fav;
      if (projectFilter.value)
        query.project = projectFilter.value;
      else
        delete query.project;
      const next = searchQuery.value.trim();
      if (next)
        query.q = next;
      else
        delete query.q;
      void router.replace({ query, hash: route.hash });
    }, 300);
  }

  function cleanupFilterSync() {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  }
  onScopeDispose(cleanupFilterSync);

  let pageFrame = 0;
  let pageDisposed = false;
  function cancelPageFill() { cancelAnimationFrame(pageFrame); pageFrame = 0; }
  onScopeDispose(() => { pageDisposed = true; cancelPageFill(); });
  function loadMoreIfNeeded(sentinelEl: HTMLElement | null) {
    if (!sentinelEl || pageDisposed || pageFrame || (isViewActive && !isViewActive()) || !hasMoreToRender.value) return;
    if (sentinelEl && !sentinelEl.getClientRects().length) return;
    // A wide viewport may need several batches. Give each one a rendering
    // opportunity instead of joining all mounts into one nextTick chain.
    pageFrame = requestAnimationFrame(async () => {
      pageFrame = 0;
      if (pageDisposed || (isViewActive && !isViewActive()) || !hasMoreToRender.value) return;
      if (sentinelEl && !sentinelEl.getClientRects().length) return;
      // Filters/scroll can change before this frame; no old rows are captured.
      if (sentinelEl && sentinelEl.getBoundingClientRect().top > window.innerHeight + 800) return;
      if (query.enabled.value && renderLimit.value >= visible.value.length && query.hasMore.value) {
        if (!await query.more() || pageDisposed || isViewActive?.() === false) return;
      }
      renderLimit.value = Math.min(renderLimit.value + PAGE_SIZE, visible.value.length);
      void nextTick(() => {
        if (!sentinelEl || !sentinelEl.getClientRects().length) return;
        if (sentinelEl.getBoundingClientRect().top < window.innerHeight + 800)
          loadMoreIfNeeded(sentinelEl);
      });
    });
  }

  // Rebuild the wall only when the buffered query or another filter commits.
  watch([favoriteOnly, projectFilter, characterFilter, settledQuery, tagFilter, generationConditions], () => {
    renderLimit.value = PAGE_SIZE;
    onFilterReset?.();
  }, { deep: true });
  watch([favoriteOnly, projectFilter, characterFilter, searchQuery, tagFilter, generationConditions], () => {
    // A newer local filter selection takes precedence over a deferred URL.
    queryRestorePending = false;
    syncFiltersToQuery();
  }, { deep: true });
  // Back/forward and cleared URL fields replace the complete filter snapshot.
  const sentinelEl = ref<HTMLElement | null>(null);
  let moreObserver: IntersectionObserver | null = null;
  function observeSentinel() { if ((!isViewActive || isViewActive()) && moreObserver && sentinelEl.value) moreObserver.observe(sentinelEl.value); }
  onMounted(() => {
    moreObserver = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMoreIfNeeded(sentinelEl.value);
    }, { rootMargin: '800px 0px' });
    observeSentinel();
  });
  watch(() => [visible.value.length, options.indexLoading.value], () => { if (!options.indexLoading.value && !options.loadError.value) loadMoreIfNeeded(sentinelEl.value); });
  watch(sentinelEl, () => { moreObserver?.disconnect(); observeSentinel(); });
  onActivated(() => { void nextTick(observeSentinel); });
  onDeactivated(() => { moreObserver?.disconnect(); });
  onScopeDispose(() => { moreObserver?.disconnect(); moreObserver = null; });

  watch(() => [route.path, route.query.fav, route.query.project, route.query.character, route.query.q, route.query.tag,
    ...GENERATION_FILTER_FIELDS.map(field => route.query[generationQueryKeys[field]])], restoreFiltersFromQuery);

  return {
    tagFilter, tagOptions, characterFilter, query, visibleTotal,
    generationOptions, filterSnapshot, applyFilterSnapshot, projectOptions, projectUnavailable,
    favoriteOnly,
    projectFilter,
    searchQuery,
    visible,
    favoriteCount,
    countLabel,
    PAGE_SIZE,
    pagedVisible,
    hasMoreToRender,
    groups,
    masonryGroups,
    resetGalleryFilters,
    restoreFiltersFromQuery,
    restoreDeferredFiltersFromQuery,
    cleanupFilterSync,
    sentinelEl,
  };
}
