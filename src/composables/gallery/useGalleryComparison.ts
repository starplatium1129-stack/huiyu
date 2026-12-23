import { computed, onActivated, onDeactivated, onUnmounted, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue';
import { imageMediaSession } from '@/platform/imageMediaSession';
import { onRuntimeChange } from '@/platform/desktop/connection';
import { artworkRepository } from '@/storage/artworkRepository';
import { resolveRuntimeUrl, runtimeResourceCors, runtimeResourceIdentity } from '@/platform/runtimeUrl';
import { captureGallerySource } from './galleryStorage';
import { readGalleryDerivative, safeImageUrl, sameArtworkMedia } from './galleryHelpers';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import type { ArtworkRecord } from '@/types/artwork';
import type { ArtworkDerivativeLease } from '@/application/artwork/artworkRepository';
import { tComposablesGallery } from '@/i18n/composablesGallery';

interface UseGalleryComparisonOptions {
  history: Ref<ArtworkRecord[]>;
  selectedIds: Ref<Set<string | number>>;
  route: RouteLocationNormalizedLoaded;
  current: ComputedRef<ArtworkRecord | null>;
  cardUrls: ReadonlyMap<string, string>;
  thumbUrls: ReadonlyMap<string, string>;
}

/** Owns multi-artwork comparison modal state and parent-child comparison images. */
export function useGalleryComparison(options: UseGalleryComparisonOptions) {
  const { history, selectedIds, route, current, cardUrls, thumbUrls } = options;

  const compareMode = ref(false);
  const compareOpen = ref(false);
  const compareIds = ref<string[]>([]);

  // Once read, this complete pair snapshot outranks the independently paged wall.
  const linkedRecords = shallowRef<ArtworkRecord[] | null>(null);
  const linkedParent = shallowRef<ArtworkRecord | null>(null);
  const comparisonReading = ref(false);
  let comparisonRead: AbortController | null = null;
  let linkRead: AbortController | null = null, parentLookup: AbortController | null = null;
  const compareItems = computed(() => compareIds.value.flatMap(id => {
    const item = (linkedRecords.value ?? history.value).find(item => String(item.id) === id);
    return item ? [item] : [];
  }));

  function compareSelected() {
    linkedRecords.value = null;
    compareIds.value = [...selectedIds.value].map(String).slice(0, 4);
    compareOpen.value = compareIds.value.length >= 2;
  }

  async function refreshComparisonRecords(isCurrent: () => boolean): Promise<boolean> {
    linkRead?.abort();
    comparisonRead?.abort();
    const abort = new AbortController(), source = captureGallerySource(), ids = [...compareIds.value];
    comparisonRead = abort; comparisonReading.value = true;
    try {
      // The refreshed wall can omit this entire pair. Read every comparison ID,
      // including selected items, and retain confirmed deletions as absent.
      const records = await Promise.all(ids.map(id => source.repository.readArtwork(id, abort.signal)));
      if (abort.signal.aborted || !source.isCurrent() || !isCurrent()
        || ids.length !== compareIds.value.length || ids.some((id, index) => id !== compareIds.value[index])) return false;
      linkedRecords.value = records.filter((item): item is ArtworkRecord => !!item);
      return true;
    } catch { return false; }
    finally {
      source.release();
      if (comparisonRead === abort) { comparisonRead = null; comparisonReading.value = false; }
    }
  }

  async function compareFromRoute() {
    if (route.path !== '/gallery' || typeof route.query.compare !== 'string')
      return;
    linkRead?.abort(); const abort = new AbortController(); linkRead = abort;
    const source = captureGallerySource(), ids = route.query.compare.split(',').slice(0, 4);
    try {
      const records = await Promise.all(ids.map(id => source.repository.readArtwork(id, abort.signal)));
      if (abort.signal.aborted || !source.isCurrent() || route.query.compare !== ids.join(',')) return;
      linkedRecords.value = records.filter((item): item is ArtworkRecord => !!item);
      compareIds.value = ids; compareOpen.value = compareItems.value.length >= 2;
    } catch { if (!abort.signal.aborted) compareOpen.value = false; }
    finally { source.release(); if (linkRead === abort) linkRead = null; }
  }

  const parentArtwork = computed(() => {
    const pId = current.value?.parent_id;
    if (pId === null || pId === undefined || pId === '')
      return null;
    return history.value.find(h => String(h.id) === String(pId)) || (String(linkedParent.value?.id) === String(pId) ? linkedParent.value : null);
  });

  watch(() => current.value?.parent_id, id => {
    parentLookup?.abort(); linkedParent.value = null;
    if (id === undefined || id === null || id === '' || history.value.some(item => String(item.id) === String(id))) return;
    const abort = new AbortController(), source = captureGallerySource(); parentLookup = abort;
    void source.repository.readArtwork(id as string | number, abort.signal).then(item => {
      if (!abort.signal.aborted && source.isCurrent() && current.value?.parent_id === id) linkedParent.value = item;
    }).catch(() => {}).finally(() => { source.release(); if (parentLookup === abort) parentLookup = null; });
  });
  let linkSession = imageMediaSession();
  function invalidateLinks() { if (linkSession !== imageMediaSession()) { linkSession = imageMediaSession(); releaseParent(); releaseLinks(); } }
  const stopRuntime = onRuntimeChange(invalidateLinks);
  watch(imageMediaSession, invalidateLinks, { flush: 'sync' });
  function releaseLinks() { linkRead?.abort(); comparisonRead?.abort(); parentLookup?.abort(); linkedRecords.value = null; linkedParent.value = null; }
  // A filtered/off-page parent must not depend on having visited its wall card.
  // Own one preview separately: wall LRU eviction must never revoke our Blob URL.
  const parentPreview = ref(''), parentLoading = ref(false), parentError = ref(''), parentOriginal = ref(false);
  let parentObjectUrl = '', version = 0, active = true, disposed = false;
  let parentLease: ArtworkDerivativeLease | null = null, mediaSuspended = false;
  let parentRead: AbortController | null = null;
  let parentTimer: ReturnType<typeof setTimeout> | undefined;
  let relation: { child: ArtworkRecord; parent: ArtworkRecord } | null = null;
  let readingOriginal = false;
  function releaseParent() {
    version++;
    clearTimeout(parentTimer);
    parentRead?.abort(); parentRead = null;
    if (parentObjectUrl) URL.revokeObjectURL(parentObjectUrl);
    parentLease?.release(); parentLease = null;
    parentObjectUrl = ''; parentPreview.value = ''; parentLoading.value = false; parentError.value = '';
    relation = null; parentOriginal.value = false; readingOriginal = false;
  }
  async function loadParent() {
    const retained = relation && sameArtworkMedia(relation.child, current.value ?? undefined)
      && relation.child.parent_id === current.value?.parent_id
      && sameArtworkMedia(relation.parent, parentArtwork.value ?? undefined);
    if (!retained) releaseParent();
    if (!active || mediaSuspended || disposed || !current.value || !parentArtwork.value) return;
    const child = { ...current.value }, parent = { ...parentArtwork.value };
    relation = { child, parent };
    // A mode toggle upgrades this pair; it never discards a usable preview or
    // downgrades an owned original. An original already in flight can finish.
    if (parentOriginal.value || (!compareMode.value && parentPreview.value)
      || (parentRead && (!compareMode.value || readingOriginal))) return;
    clearTimeout(parentTimer);
    parentRead?.abort();
    const token = ++version, controller = new AbortController();
    parentRead = controller; readingOriginal = compareMode.value;
    const isCurrent = () => active && !disposed && token === version && !controller.signal.aborted
      && sameArtworkMedia(child, current.value ?? undefined) && child.parent_id === current.value?.parent_id
      && sameArtworkMedia(parent, parentArtwork.value ?? undefined);
    async function publishOriginal(source: string, owned = false) {
      const image = new Image();
      let candidate = owned ? source : '', settle: ((ready: boolean) => void) | undefined;
      const release = () => {
        image.removeAttribute('src');
        if (candidate) { URL.revokeObjectURL(candidate); candidate = ''; }
      };
      const abort = () => { release(); settle?.(false); };
      try {
        if (!isCurrent()) return false;
        const resolved = resolveRuntimeUrl(source), cors = runtimeResourceCors();
        if (!resolved) return false;
        if (cors) image.crossOrigin = cors;
        image.decoding = 'async';
        const decoded = await new Promise<boolean>(resolve => {
          settle = resolve;
          controller.signal.addEventListener('abort', abort, { once: true });
          image.src = resolved;
          void image.decode().then(() => resolve(image.complete && image.naturalWidth > 0 && image.naturalHeight > 0), () => resolve(false));
        });
        if (!decoded || !isCurrent()) return false;
        if (parentObjectUrl && parentObjectUrl !== source) URL.revokeObjectURL(parentObjectUrl);
        parentLease?.release(); parentLease = null;
        parentObjectUrl = candidate; candidate = '';
        parentPreview.value = source; parentOriginal.value = true;
        return true;
      } catch { return false; }
      finally { controller.signal.removeEventListener('abort', abort); release(); }
    }
    const cached = thumbUrls.get(String(parent.id));
    if (!compareMode.value && cached?.startsWith('data:image/')) { parentPreview.value = cached; parentRead = null; return; }
    parentLoading.value = true; parentError.value = '';
    const timer = setTimeout(() => {
      if (!isCurrent()) return;
      parentError.value = tComposablesGallery('gcmpTimeout');
      controller.abort(); parentRead = null; parentLoading.value = false; readingOriginal = false;
    }, 35_000);
    parentTimer = timer;
    try {
      if (parent.image_id) {
        // Desktop derives missing thumbnails locally. Legacy web records may
        // lack one, so only that miss/failure needs a separately owned original.
        const lease = readingOriginal ? null : await readGalleryDerivative(artworkRepository, parent.image_id, undefined, controller.signal).catch(() => null);
        if (!isCurrent()) { lease?.release(); return; }
        if (lease) { parentLease = lease; parentPreview.value = lease.url; return; }
        readingOriginal = true;
        const blob = await artworkRepository.getImage(parent.image_id, controller.signal).catch(() => null);
        if (!isCurrent()) return;
        // Keep the proven preview until these exact original bytes are paintable.
        if (blob?.size && await publishOriginal(URL.createObjectURL(blob), true)) return;
      }
      // A failed original read must not replace a proven preview with an
      // unverified fallback. Records without stored originals still use theirs.
      if (isCurrent() && (!parentPreview.value || !parent.image_id)) {
        const source = parent._gallerySummary ? await artworkRepository.readArtwork(parent.id, controller.signal) : parent;
        if (!isCurrent()) return;
        const fallback = safeImageUrl(source?.image_url) || (source?.image_data?.startsWith('data:image/') ? source.image_data : '');
        if (fallback) await publishOriginal(fallback);
      }
    } catch {
      if (isCurrent()) parentError.value = tComposablesGallery('gcmpUnread');
    } finally {
      clearTimeout(timer);
      if (isCurrent()) {
        if (readingOriginal && !parentOriginal.value && !parentError.value) parentError.value = tComposablesGallery('gcmpUnread');
        parentLoading.value = false; parentRead = null; readingOriginal = false;
      }
    }
  }
  watch(() => {
    const child = current.value, parent = parentArtwork.value;
    return [child?.id, child?.parent_id, child?.image_id, child?.image_url, child?.image_data,
      parent?.id, parent?.image_id, parent?.image_url, parent?.image_data];
  }, (next, previous) => {
    if (!previous || next.some((value, index) => value !== previous[index])) void loadParent();
  }, { immediate: true });
  // Wall images are display-sized previews now. Original comparison owns its
  // own source, so zoom/detail never depends on the wall's resolution or LRU.
  watch(compareMode, () => { void loadParent(); });
  // current remains set through the viewer leave transition; its final close
  // clears it. Deactivation/unmount must release immediately, including reads.
  onDeactivated(() => { active = false; releaseParent(); releaseLinks(); });
  onActivated(() => { const returning = !active; active = true; if (returning && current.value) void loadParent(); });
  onUnmounted(() => { disposed = true; stopRuntime(); releaseParent(); releaseLinks(); });

  const parentImageUrl = computed(() => {
    if (!parentArtwork.value)
      return '';
    const pId = parentArtwork.value.id;
    return (compareMode.value ? parentPreview.value || cardUrls.get(String(pId)) : cardUrls.get(String(pId)) || parentPreview.value) || thumbUrls.get(String(pId)) || '';
  });

  const hasComparableImage = computed(() => {
    if (!current.value)
      return false;
    return Boolean(parentArtwork.value || parentImageUrl.value || thumbUrls.get(String(current.value.id)));
  });
  const parentImageLabel = computed(() => parentOriginal.value ? tComposablesGallery('gcmpLabelOriginal') : parentImageUrl.value ? tComposablesGallery('gcmpLabelPreview') : tComposablesGallery('gcmpLabelThumb'));
  const parentImageStatus = computed(() => ({
    failed: Boolean(parentError.value),
    message: parentLoading.value ? tComposablesGallery('gcmpLoading', { keep: parentImageUrl.value ? tComposablesGallery('gcmpKeepPreview') : '' })
      : parentError.value ? tComposablesGallery(parentImageUrl.value ? 'gcmpErrKeep' : 'gcmpErrRetry', { err: parentError.value }) : '',
  }));
  async function retryParentImage() { if (!parentLoading.value) await loadParent(); }
  function setComparisonMediaSuspended(suspended: boolean) {
    mediaSuspended = suspended;
    if (suspended) releaseParent();
    else if (current.value) void loadParent();
  }

  return {
    compareMode,
    compareOpen,
    compareItems,
    compareSelected,
    compareFromRoute,
    refreshComparisonRecords, comparisonReading,
    parentImageUrl,
    parentImageLabel, parentImageStatus, retryParentImage,
    hasComparableImage, setComparisonMediaSuspended,
  };
}

interface UseGalleryComparisonFlowOptions {
  history: Ref<ArtworkRecord[]>;
  selectedIds: Ref<Set<string | number>>;
  route: RouteLocationNormalizedLoaded;
  router: Router;
  current: ComputedRef<ArtworkRecord | null>;
  cardUrls: ReadonlyMap<string, string>;
  thumbUrls: ReadonlyMap<string, string>;
  galleryLoading: Readonly<Ref<boolean>>;
  galleryIndexLoading: Readonly<Ref<boolean>>;
  galleryError: Readonly<Ref<string>>;
  isViewActive: () => boolean;
  isUnmounted: () => boolean;
  loadGalleryStorage: () => Promise<void>;
}

/** Coordinates gallery comparison modal state, route query synchronization, and optimistic write safety. */
export function useGalleryComparisonFlow(options: UseGalleryComparisonFlowOptions) {
  const {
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
    isViewActive,
    isUnmounted,
    loadGalleryStorage,
  } = options;

  const {
    compareMode,
    compareOpen,
    compareItems,
    compareSelected: openSelectedComparison,
    compareFromRoute: openRouteComparison,
    refreshComparisonRecords,
    comparisonReading,
    parentImageUrl,
    parentImageLabel,
    parentImageStatus,
    retryParentImage,
    hasComparableImage,
    setComparisonMediaSuspended,
  } = useGalleryComparison({
    history,
    selectedIds,
    route,
    current,
    cardUrls,
    thumbUrls,
  });

  const requestedComparison = computed(() => (route.path === '/gallery' && typeof route.query.compare === 'string' ? route.query.compare : ''));
  let comparisonOwner = '';
  let dismissedComparison = '';
  let comparisonRevision = 0;

  function compareSelected() {
    comparisonRevision++;
    comparisonOwner = '';
    dismissedComparison = requestedComparison.value;
    openSelectedComparison();
  }

  function closeComparison() {
    if (!compareOpen.value) return;
    retireComparisonIntent();
  }

  function retireComparisonIntent() {
    const owner = comparisonOwner;
    comparisonRevision++;
    comparisonOwner = '';
    compareOpen.value = false;
    // Retire a route intent even while its refresh or lazy panel is pending.
    dismissedComparison = requestedComparison.value || owner;
    if (!owner || isUnmounted() || !isViewActive() || requestedComparison.value !== owner) return;
    const query = { ...route.query };
    delete query.compare;
    void router.replace({ query, hash: route.hash });
  }

  async function refreshComparison() {
    const request = requestedComparison.value;
    const revision = ++comparisonRevision;
    await loadGalleryStorage();
    if (
      isUnmounted()
      || !isViewActive()
      || revision !== comparisonRevision
      || !request
      || request !== requestedComparison.value
      || request === dismissedComparison
    ) return;
    await openRouteComparison();
    if (isUnmounted() || !isViewActive() || revision !== comparisonRevision) return;
    comparisonOwner = compareOpen.value ? request : '';
  }

  let comparisonSession = imageMediaSession();
  let comparisonRepository = artworkRepository;
  let comparisonSourceRevision = 0;
  let comparisonWriteRevision = 0;
  const comparisonMarkPending = ref(false);
  const comparisonNeedsRead = ref(false);
  const comparisonMarkOutcome = ref<'saved' | 'unconfirmed' | ''>('');
  const comparisonMarksReading = computed(() => galleryLoading.value || galleryIndexLoading.value || comparisonReading.value);

  function comparisonMetadataReady() {
    return !isUnmounted() && isViewActive() && !comparisonMarkPending.value && !comparisonNeedsRead.value
      && !comparisonMarksReading.value && !galleryError.value;
  }

  function canMarkComparison() {
    return compareOpen.value && comparisonMetadataReady();
  }

  const comparisonMarksMessage = computed(() => {
    if (comparisonMarkPending.value) return '';
    if (comparisonMetadataReady()) return comparisonMarkOutcome.value === 'unconfirmed' ? tComposablesGallery('gcmpRereadCheck') : '';
    if (comparisonMarkOutcome.value === 'saved') return tComposablesGallery('gcmpSavedReread');
    if (comparisonMarkOutcome.value === 'unconfirmed') return tComposablesGallery('gcmpUnconfirmedReread');
    return tComposablesGallery('gcmpNotReady');
  });

  async function retryComparisonMarks() {
    if (!isUnmounted() && isViewActive() && compareOpen.value && !comparisonMarkPending.value && !comparisonMarksReading.value) {
      await loadGalleryStorage();
    }
  }

  async function saveComparisonMarks(write: () => Promise<void>) {
    if (!canMarkComparison()) return;
    const sourceRevision = comparisonSourceRevision;
    const source = artworkRepository;
    const session = imageMediaSession();
    const currentSource = () => sourceRevision === comparisonSourceRevision && source === artworkRepository && session === imageMediaSession();
    comparisonMarkPending.value = true;
    comparisonNeedsRead.value = true;
    comparisonMarkOutcome.value = '';
    comparisonWriteRevision++;
    let saved = false;
    try {
      await write();
      saved = true;
    } catch {
      /* Sequential desktop patches may have committed a prefix. Re-read, never replay. */
    } finally {
      comparisonMarkPending.value = false;
      comparisonWriteRevision++;
    }
    // Modal close does not cancel an admitted write or lose its refresh
    // requirement. Source invalidation, however, cannot refresh a new owner.
    if (isUnmounted() || !currentSource()) return;
    comparisonMarkOutcome.value = saved ? 'saved' : 'unconfirmed';
    if (isViewActive()) await loadGalleryStorage();
  }

  function refreshComparisonSession() {
    const next = imageMediaSession();
    if (next === comparisonSession && comparisonRepository === artworkRepository) return;
    comparisonSession = next;
    comparisonRepository = artworkRepository;
    comparisonSourceRevision++;
    comparisonNeedsRead.value = true;
    comparisonMarkOutcome.value = '';
    retireComparisonIntent();
  }

  function captureReadGuard(baseCheck: () => boolean) {
    const write = comparisonWriteRevision;
    const sourceRevision = comparisonSourceRevision;
    const source = artworkRepository;
    const session = imageMediaSession();
    const comparison = comparisonRevision;
    return () =>
      baseCheck()
      && write === comparisonWriteRevision
      && sourceRevision === comparisonSourceRevision
      && source === artworkRepository
      && session === imageMediaSession()
      && comparison === comparisonRevision
      && !comparisonMarkPending.value;
  }

  async function syncComparisonAfterRead(isCurrent: () => boolean) {
    comparisonNeedsRead.value = true;
    if (await refreshComparisonRecords(isCurrent) && isCurrent()) comparisonNeedsRead.value = false;
  }

  const stopComparisonRuntime = onRuntimeChange(refreshComparisonSession);
  const stopComparisonResources = watch(runtimeResourceIdentity, refreshComparisonSession, { flush: 'sync' });
  // Filter URL sync replaces query too. Watch the two values independently so
  // it cannot reload/remount the wall and detach an open viewer's focus target.
  watch([requestedComparison, () => route.query.batch], ([request], [previous]) => {
    comparisonRevision++;
    if (request !== previous) {
      dismissedComparison = '';
      if (comparisonOwner) {
        comparisonOwner = '';
        compareOpen.value = false;
      }
    }
    if (isViewActive() && route.path === '/gallery') void refreshComparison();
  }, { flush: 'sync' });

  function bumpComparisonRevision() {
    comparisonRevision++;
  }

  function stopComparisonFlow() {
    stopComparisonRuntime();
    stopComparisonResources();
  }

  return {
    compareMode,
    compareOpen,
    compareItems,
    parentImageUrl,
    parentImageLabel,
    parentImageStatus,
    retryParentImage,
    hasComparableImage,
    setComparisonMediaSuspended,
    requestedComparison,
    compareSelected,
    closeComparison,
    retireComparisonIntent,
    refreshComparison,
    canMarkComparison,
    comparisonMarksMessage,
    comparisonMarksReading,
    comparisonMarkPending,
    retryComparisonMarks,
    saveComparisonMarks,
    captureReadGuard,
    syncComparisonAfterRead,
    bumpComparisonRevision,
    stopComparisonFlow,
  };
}
