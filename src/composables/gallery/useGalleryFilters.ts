import { galleryText as g, galleryWorkCount } from '@/i18n/gallery'
import { computed, nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { LocationQueryRaw, RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import type { GalleryCatalog, GalleryCursor, GalleryQuery } from '@/application/artwork/galleryQuery';
import { artworkRepository } from '@/storage/artworkRepository';
import { imageMediaSession } from '@/platform/imageMediaSession';
import { onRuntimeChange } from '@/platform/desktop/connection';
import { artworkIdKey, artworkTags, dayGroup, searchHaystack } from './galleryHelpers';
import { buildMasonryGroups, type MasonryGroup } from './useGalleryListMotion';
import {
  artworkCharacterIds,
  beginGalleryArtworkRead,
  beginGalleryProjectRead,
  captureGallerySource,
  createSmartAlbumMatcher,
  galleryProjects,
  UNASSIGNED_CHARACTER_ID,
  type GalleryProject,
} from './galleryStorage';
import {
  indexGalleryFilters, emptyGenerationConditions, GENERATION_FILTER_FIELDS, GENERATION_OPTION_FIELDS,
  generationConditionLabel, normalizeGalleryFilterSnapshot, normalizeGenerationConditions,
  type GalleryFilterSnapshot, type GalleryMatches, type GenerationOptions,
} from '@/application/artwork/galleryGenerationConditions';
import { useBrowseSearch } from '@/composables/useBrowseSearch';
import { tComposablesGallery } from '@/i18n/composablesGallery';

const QUERY_PAGE_SIZE = 24;
const QUERY_MAX_PAGE_SIZE = 200;

function cloneGalleryQuery(query: GalleryQuery): GalleryQuery {
  return {
    favoriteOnly: query.favoriteOnly,
    projectId: query.projectId,
    characterId: query.characterId,
    search: query.search,
    tag: query.tag,
    generation: query.generation ? { ...query.generation } : undefined,
  };
}

function sameGalleryQuery(a: GalleryQuery | null, b: GalleryQuery): boolean {
  if (!a) return false;
  if (a.favoriteOnly !== b.favoriteOnly || a.projectId !== b.projectId
    || a.characterId !== b.characterId || a.search !== b.search || a.tag !== b.tag) {
    return false;
  }
  const ag = a.generation, bg = b.generation;
  if (!ag && !bg) return true;
  for (const field of GENERATION_FILTER_FIELDS) {
    if ((ag?.[field] ?? '') !== (bg?.[field] ?? '')) return false;
  }
  return true;
}

/** Only requested pages enter Vue. Counts and cover representatives come from the authority. */
function useGalleryQuery(options: {
  history: Ref<ArtworkRecord[]>; projects: Ref<GalleryProject[]>; loading: Ref<boolean>; reading: Ref<boolean>; error: Ref<string>;
  query: () => GalleryQuery; active: () => boolean;
}) {
  const catalog = shallowRef<GalleryCatalog | null>(null), total = shallowRef(0), cursor = shallowRef<GalleryCursor | null>(null);
  const enabled = shallowRef(!!artworkRepository.readGalleryPage);
  let controller: AbortController | null = null, sequence = 0, started = false, identity = imageMediaSession();
  let flight: Promise<boolean> | null = null, publishingProjects = false, requestedQuery: GalleryQuery | null = null;
  function cancel() { sequence++; controller?.abort(); controller = null; options.reading.value = false; flight = null; }
  function invalidate() {
    enabled.value = !!artworkRepository.readGalleryPage;
    if (identity === imageMediaSession()) return;
    identity = imageMediaSession(); cancel(); options.loading.value = false; options.error.value = tComposablesGallery('gfConnChanged'); catalog.value = null; cursor.value = null; total.value = 0; options.history.value = []; options.projects.value = [];
  }
  const stopRuntime = onRuntimeChange(invalidate);
  watch(imageMediaSession, invalidate, { flush: 'sync' });
  function read(reset: boolean, refreshCatalog: boolean, retain = QUERY_PAGE_SIZE): Promise<boolean> {
    if (!enabled.value || !options.active()) return Promise.resolve(false);
    if (!reset && flight) return flight;
    cancel(); started = true;
    const version = sequence, source = captureGallerySource(), abort = new AbortController(); controller = abort;
    const current = () => version === sequence && !abort.signal.aborted && source.isCurrent() && options.active();
    const projectRead = beginGalleryProjectRead(options.projects, source, current);
    const artworkRead = beginGalleryArtworkRead(options.history);
    const query = cloneGalleryQuery(options.query()); requestedQuery = query;
    const firstCursor = reset ? null : cursor.value;
    const coldWall = reset && refreshCatalog && !catalog.value && cursor.value === null
      && retain <= QUERY_PAGE_SIZE && !options.history.value.length
      && !query.favoriteOnly && !query.projectId && !query.characterId && !query.search && !query.tag
      && !Object.values(query.generation ?? {}).some(Boolean);
    let firstPaint = false;
    const readDirectory = () => Promise.all([
      source.repository.readGalleryCatalog!(abort.signal, 'filters'), source.repository.readProjects(),
    ]);
    options.reading.value = true; options.loading.value = !options.history.value.length; options.error.value = '';
    const operation = (async () => {
      try {
        const [page, initial] = await Promise.all([
          source.repository.readGalleryPage!(query, firstCursor, abort.signal, Math.min(QUERY_MAX_PAGE_SIZE, Math.max(QUERY_PAGE_SIZE, retain))).then(page => {
            // The page already carries its own validated revision. Show it
            // while the slower directory is still aggregating facet counts.
            // Do not expose its cursor until both snapshots agree.
            if (coldWall && controller === abort && current() && page.items.length) {
              options.history.value = artworkRead.apply(page.items.slice());
              total.value = page.total;
              options.loading.value = false;
              firstPaint = true;
            }
            return page;
          }),
          refreshCatalog ? readDirectory() : null,
        ]);
        if (!current()) return false;
        const stale = catalog.value?.revision !== page.revision || catalog.value?.projectsVersion !== page.projectsVersion;
        const [directory, projects] = initial ?? (stale ? await readDirectory() : []);
        if (!current()) return false;
        if (directory && (directory.revision !== page.revision || directory.projectsVersion !== page.projectsVersion))
          throw new Error(tComposablesGallery('gfLibraryChangedRead'));
        // Refresh and select-all share one ID check and publish only a complete set.
        const previous = reset ? [] : options.history.value;
        const ids = new Set(previous.map(item => String(item.id).trim()));
        const items = previous.slice();
        let chunk = page;
        for (;;) {
          for (const item of chunk.items) {
            const id = String(item.id).trim();
            if (ids.has(id)) throw new Error(tComposablesGallery('gfDuplicatePage'));
            ids.add(id);
            items.push(item);
          }
          if (!chunk.nextCursor || items.length >= retain) break;
          const limit = Math.min(QUERY_MAX_PAGE_SIZE, retain - items.length);
          chunk = await source.repository.readGalleryPage!(query, chunk.nextCursor, abort.signal, limit);
          if (!current() || (!reset && options.history.value !== previous)) return false;
        }
        if (!firstPaint || chunk !== page) options.history.value = artworkRead.apply(items);
        total.value = page.total; cursor.value = chunk.nextCursor;
        if (directory) catalog.value = directory;
        if (projects) { publishingProjects = true; try { projectRead.publish(galleryProjects(projects)); } finally { publishingProjects = false; } }
        return true;
      } catch (error) {
        if (current()) options.error.value = error instanceof Error ? error.message : String(error);
        return false;
      } finally {
        source.release(); projectRead.finish(); artworkRead.finish();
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
    const query = cloneGalleryQuery(options.query()), source = imageMediaSession();
    while (hasMore.value) if (!await read(false, false, Infinity) || !sameGalleryQuery(query, options.query()) || source !== imageMediaSession()) return false;
    return !options.error.value;
  }
  async function refresh() {
    return read(true, true, options.history.value.length);
  }
  watch(() => {
    const q = options.query();
    return [q.favoriteOnly, q.projectId, q.characterId, q.search, q.tag,
      ...GENERATION_FILTER_FIELDS.map(field => q.generation?.[field] ?? '')];
  }, (next, prev) => {
    if (prev && next.every((value, index) => value === prev[index])) return;
    if (!started || !enabled.value || sameGalleryQuery(requestedQuery, options.query())) return;
    cancel(); options.history.value = []; cursor.value = null; total.value = 0;
    void read(true, false);
  });
  watch(options.projects, () => { if (started && enabled.value && !publishingProjects) void read(true, true); }, { flush: 'sync' });
  onDeactivated(cancel);
  onScopeDispose(() => { cancel(); stopRuntime(); });
  return { enabled, catalog, directoryPending, total, hasMore, more, all, refresh };
}

const generationQueryKeys = { engine: 'gEngine', model: 'gModel', outfit: 'gOutfit', seed: 'gSeed', size: 'gSize', reviewState: 'gState' } as const;

// Only the extra zero-match option depends on the selection. Keep the sorted menu across edits.
function prepareMenu(source: GalleryMatches | GalleryCatalog['tags'] = [], label = (value: string) => value) {
  const keys = Array.isArray(source) ? new Set(source.map(row => row.value)) : source;
  const rows = Array.isArray(source) ? source.slice() : Array.from(source, ([value, group]) => ({ value, count: group.length }));
  const option = (value: string, count: number) => ({ value, label: `${label(value)} · ${count}` });
  const menu = rows.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).map(({ value, count }) => option(value, count));
  return (selected: string) => !selected || keys.has(selected) ? menu : [...menu, option(selected, 0)];
}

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
    { value: '', label: tComposablesGallery('gfAllAlbums') }, ...projects.value.map(project => ({ value: project.id, label: project.smartRule ? tComposablesGallery('gfSmartAlbumOption', { title: project.title }) : project.title })),
    ...(projectUnavailable.value ? [{ value: projectFilter.value, label: tComposablesGallery('gfAlbumMissing', { id: projectFilter.value }) }] : []),
  ]);
  const characterFilter = ref('');
  const { query: searchQuery, settledQuery, restoreQuery } = useBrowseSearch();
  const tagFilter = ref('');
  const generationConditions = shallowRef(emptyGenerationConditions());
  const query = useGalleryQuery({ history, projects, loading: options.loading, reading: options.indexLoading, error: options.loadError,
    query: () => ({ favoriteOnly: favoriteOnly.value, projectId: projectFilter.value, characterId: characterFilter.value,
      search: settledQuery.value, tag: tagFilter.value, generation: generationConditions.value }), active: () => isViewActive?.() !== false });
  const sortedHistory = computed(() => {
    const items = history.value;
    let ordered = true;
    let previous = Infinity;
    for (let index = 0; index < items.length; index++) {
      const timestamp = artworkTimestamp(items[index]);
      if (timestamp > previous) { ordered = false; break; }
      previous = timestamp;
    }
    if (ordered) return items;
    return items
      .map(item => ({ item, timestamp: artworkTimestamp(item) }))
      .sort((a, b) => b.timestamp - a.timestamp)
      .map(entry => entry.item);
  });
  const local = computed(() => query.enabled.value ? null : indexGalleryFilters(sortedHistory.value, artworkTags));
  const generationMenus = computed(() => GENERATION_OPTION_FIELDS.map(field => ({
    field, menu: prepareMenu(local.value?.[field] ?? query.catalog.value?.generation[field], value => generationConditionLabel(field, value)),
  })));
  const generationOptions = computed(() => Object.fromEntries(generationMenus.value.map(({ field, menu }) =>
    [field, menu(generationConditions.value[field])])) as GenerationOptions);
  const tagMenu = computed(() => prepareMenu(local.value?.tags ?? query.catalog.value?.tags));
  const tagOptions = computed(() => tagMenu.value(tagFilter.value));
  const filterSnapshot = computed<GalleryFilterSnapshot>(() => ({
    favoriteOnly: favoriteOnly.value, projectFilter: projectFilter.value, searchQuery: searchQuery.value.trim(),
    tagFilter: tagFilter.value, characterFilter: characterFilter.value, generation: { ...generationConditions.value },
  }));

  /* ---------- 派生数据 ---------- */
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
    const project = selectedProject.value;
    return project && !project.smartRule ? new Set(project.history_ids.map(artworkIdKey)) : null;
  });
  // Only combined filters need membership lookups. Replacing the index releases them.
  const memberships = new WeakMap<ArtworkRecord[], Set<ArtworkRecord>>();
  function members(group: ArtworkRecord[]) {
    if (!memberships.has(group)) memberships.set(group, new Set(group));
    return memberships.get(group)!;
  }
  const visible = computed(() => {
    if (query.enabled.value) return history.value;
    if (projectFilter.value && !selectedProject.value) return [];
    const groups: ArtworkRecord[][] = [];
    for (const field of GENERATION_FILTER_FIELDS) {
      const value = generationConditions.value[field];
      if (value) groups.push(local.value![field].get(value) ?? []);
    }
    if (tagFilter.value) groups.push(local.value!.tags.get(tagFilter.value) ?? []);
    groups.sort((a, b) => a.length - b.length);
    const candidates = groups.shift() ?? sortedHistory.value;
    if (!candidates.length) return [];
    const remaining = groups.map(members);
    const favorites = favoriteOnly.value, character = characterFilter.value;
    const ids = projectFilter.value ? projectIds.value : null, matchesSmart = smartMatcher.value;
    const terms = settledQuery.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const search = searchIndex.value;
    if (!remaining.length && !favorites && !character && !ids && !matchesSmart && !search) return candidates;
    return candidates.filter(item => {
      if (!remaining.every(group => group.has(item))) return false;
      if (matchesSmart && !matchesSmart(item, search?.get(item))) return false;
      if (character) {
        const roles = artworkCharacterIds(item);
        if (character === UNASSIGNED_CHARACTER_ID ? roles.length > 0 : !roles.includes(character)) return false;
      }
      if (favorites && !item.favorite) return false;
      if (ids && !ids.has(artworkIdKey(item.id))) return false;
      return !search || terms.every(term => search.get(item)!.includes(term));
    });
  });

  const favoriteCount = computed(() => query.enabled.value ? query.catalog.value?.favoriteCount || 0 : history.value.filter(i => i.favorite).length);
  const visibleTotal = computed(() => query.enabled.value ? query.total.value : visible.value.length);
  const countLabel = computed(() => options.indexLoading.value ? g('loadingCount', { count: visible.value.length })
    : options.loadError.value ? g('uncertainCount', { count: visible.value.length }) : galleryWorkCount(visibleTotal.value));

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

  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  function cleanupFilterSync() { clearTimeout(syncTimer); syncTimer = undefined; }
  onScopeDispose(cleanupFilterSync);

  function syncFiltersToQuery() {
    cleanupFilterSync();
    if (route.path !== '/gallery' || isViewActive?.() === false) return;
    const snapshot = filterSnapshot.value;
    const values: Record<string, string> = {
      fav: snapshot.favoriteOnly ? '1' : '', project: snapshot.projectFilter, character: snapshot.characterFilter,
      q: snapshot.searchQuery, tag: snapshot.tagFilter,
    };
    for (const field of GENERATION_FILTER_FIELDS) values[generationQueryKeys[field]] = snapshot.generation[field];
    const changes = Object.entries(values);
    if (changes.every(([key, value]) => (route.query[key] || '') === value)) return;
    syncTimer = setTimeout(() => {
      syncTimer = undefined;
      if (route.path !== '/gallery' || isViewActive?.() === false) return;
      const query: LocationQueryRaw = { ...route.query };
      for (const [key, value] of changes) {
        if (value) query[key] = value;
        else delete query[key];
      }
      void router.replace({ query, hash: route.hash });
    }, 300);
  }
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
  });
  watch([favoriteOnly, projectFilter, characterFilter, searchQuery, tagFilter, generationConditions], () => {
    // A newer local filter selection takes precedence over a deferred URL.
    queryRestorePending = false;
    syncFiltersToQuery();
  });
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
