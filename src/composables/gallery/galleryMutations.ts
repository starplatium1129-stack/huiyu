import { getCurrentInstance, getCurrentScope, onActivated, onDeactivated, onScopeDispose, onUnmounted, readonly, ref, watch, type Ref } from 'vue';
import type { GalleryProject } from './galleryStorage';
import { artworkIdKey, safeImageUrl } from './galleryHelpers';
import { confirmAction } from '@/composables/useConfirm';
import { copyText } from '@/utils/clipboard';
import { showCopyResult } from '@/composables/useToast';
import { ARTWORK_DELETE_BATCH_SIZE, ARTWORK_RESTORE_BATCH_SIZE } from '@/application/artwork/artworkRepository';
import type { ArtworkRecord } from '@/types/artwork';
import { storageWriteMessage } from '@/utils/storageKeys';
import { ArtworkTrashConflictError } from '@/application/artwork/artworkMutationOutcome';
import { runtimeFetch } from '@/platform/runtimeUrl';
import { getDesktopCapabilities } from '@/platform/desktop/capabilities';
import { artworkRepository } from '@/storage/artworkRepository';
import { buildArtworkFileName } from '@/utils/artworkDownload';
import { formatA1111Parameters, injectPngMetadata, injectPngMetadataBlob } from '@/utils/pngMetadata';
import { imageFormat } from '@/utils/imageMedia';
import { buildStoreZip, buildStoreZipFromBlobs, type ZipBlobEntry } from '@/utils/zipStore';
import type { GalleryExportZipReply, GalleryExportZipRequest } from '@/workers/galleryExport.worker';
import type { useGalleryWorkspace } from './useGalleryWorkspace';
import { tComposablesGallery } from '@/i18n/composablesGallery';

type Context = Pick<ReturnType<typeof useGalleryWorkspace>, 'showToast' | 'deleting' | 'deletingIds' | 'viewerIndex' | 'visible' | 'indexOf' | 'history' | 'projects' | 'releaseCardResources' | 'pendingDeleteId' | 'closeViewer' | 'openViewer' | 'bulkDeleting' | 'selectedIds' | 'loadGalleryStorage'> & {
  onDeleted?: (ids: Array<string | number>) => void;
  isCurrentView?: () => boolean;
};

export function publishGalleryProjectUpdates(projects: Ref<GalleryProject[]>, _source: unknown, updated: ReadonlyMap<string, GalleryProject>) {
  if (!updated.size) return;
  projects.value = projects.value.map(project => updated.get(artworkIdKey(project.id)) ?? project);
}

function presentDeleted(ctx: Context, ids: Array<string | number>): void {
  if (ctx.isCurrentView?.() === false) return;
  try {
    ctx.onDeleted?.([...ids]);
  } catch (error) {
    console.warn('delete artwork presentation failed', error);
  }
}

function removeConfirmedArtworks(ctx: Context, ids: Array<string | number>) {
  const keys = new Set(ids.map(artworkIdKey));
  presentDeleted(ctx, ids);
  ctx.history.value = ctx.history.value.filter(item => !keys.has(artworkIdKey(item.id)));
  if (!artworkRepository.readGalleryPage) {
    const updated = new Map<string, GalleryProject>();
    for (const project of ctx.projects.value) {
      const history_ids = project.history_ids.filter(id => !keys.has(artworkIdKey(id)));
      if (history_ids.length !== project.history_ids.length) updated.set(artworkIdKey(project.id), { ...project, history_ids });
    }
    publishGalleryProjectUpdates(ctx.projects, null, updated);
  }
  ctx.selectedIds.value = new Set([...ctx.selectedIds.value].filter(id => !keys.has(artworkIdKey(id))));
  const pendingId = ctx.pendingDeleteId.value;
  if (pendingId !== null && keys.has(artworkIdKey(pendingId))) ctx.pendingDeleteId.value = null;
  for (const id of ids) ctx.releaseCardResources(id);
}

export async function toggleFavoriteAction(
  ctx: Pick<Context, 'history' | 'showToast' | 'loadGalleryStorage'>,
  item: ArtworkRecord,
): Promise<boolean> {
  const key = artworkIdKey(item.id);
  const previous = Boolean(item.favorite);
  const desired = !previous;

  function updateFavorite(favorite: boolean) {
    const history = ctx.history.value;
    const index = history.findIndex(record => artworkIdKey(record.id) === key);
    if (index >= 0 && Boolean(history[index].favorite) !== favorite) {
      ctx.history.value = history.toSpliced(index, 1, { ...history[index], favorite });
    }
  }

  updateFavorite(desired);
  try {
    const result = await artworkRepository.patchArtwork(item.id, { favorite: desired });
    if (!result.updated) throw new Error(tComposablesGallery('gmNotFoundFavorite'));
    updateFavorite(desired);
    return true;
  } catch (error) {
    updateFavorite(previous);
    ctx.showToast(storageWriteMessage(error, tComposablesGallery('gmFavoriteField')), 'error');
    return false;
  }
}

export async function confirmDeleteAction(ctx: Context, item: ArtworkRecord): Promise<void> {
  const { showToast, deleting, deletingIds, viewerIndex, visible, closeViewer, openViewer } = ctx;
  if (deleting.value || ctx.bulkDeleting.value) return;
  const paged = Boolean(artworkRepository.readGalleryPage);
  deleting.value = true;
  deletingIds.add(item.id);
  try {
    const wasOpen = viewerIndex.value >= 0;
    const removedIndex = ctx.indexOf(item);
    const result = await artworkRepository.softDeleteArtwork(item.id);
    if (!result.deleted) {
      showToast(tComposablesGallery('gmMissingFromLibrary'), 'warning');
      return;
    }
    removeConfirmedArtworks(ctx, [item.id]);
    if (wasOpen && ctx.isCurrentView?.() !== false) {
      if (!visible.value.length) closeViewer();
      else openViewer(Math.min(Math.max(removedIndex, 0), visible.value.length - 1));
    }
    showToast(tComposablesGallery('gmMovedToTrash'), 'info', 5000, {
      label: tComposablesGallery('gmUndo'),
      onClick: () => { void undoDeleteAction(ctx, item); },
    });
    if (paged) await ctx.loadGalleryStorage();
  } catch (e) {
    console.warn('delete artwork failed', e);
    if (e instanceof ArtworkTrashConflictError) showToast(e.message, 'warning');
    else showToast(tComposablesGallery('gmDeleteFailed'));
  } finally {
    deletingIds.delete(item.id);
    deleting.value = false;
  }
}

export async function bulkDeleteAction(ctx: Context): Promise<void> {
  const { showToast, viewerIndex, closeViewer, bulkDeleting, deletingIds, selectedIds, loadGalleryStorage } = ctx;
  if (bulkDeleting.value || ctx.deleting.value || !selectedIds.value.size) return;
  const ids = [...selectedIds.value];
  const paged = Boolean(artworkRepository.readGalleryPage);
  bulkDeleting.value = true;
  const failed: (string | number)[] = [];
  const confirmed: (string | number)[] = [];
  let conflicts = 0;
  try {
    const ok = await confirmAction({
      title: tComposablesGallery('gmBulkDeleteTitle', { count: ids.length }),
      message: tComposablesGallery('gmBulkDeleteMsg'),
      confirmLabel: tComposablesGallery('gmMoveToTrash'),
      danger: true,
    });
    if (!ok || ctx.isCurrentView?.() === false) return;
    for (const id of ids) deletingIds.add(id);
    for (let offset = 0; offset < ids.length; offset += ARTWORK_DELETE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + ARTWORK_DELETE_BATCH_SIZE);
      try {
        const results = await artworkRepository.softDeleteArtworks(batch);
        const deleted = new Set(results.filter(result => result.deleted).map(result => artworkIdKey(result.id)));
        confirmed.push(...batch.filter(id => deleted.has(artworkIdKey(id))));
        failed.push(...batch.filter(id => !deleted.has(artworkIdKey(id))));
      } catch (error) {
        if (error instanceof ArtworkTrashConflictError) conflicts += batch.length;
        else failed.push(...batch);
      }
    }
    const done = confirmed.length;
    if (done) {
      removeConfirmedArtworks(ctx, confirmed);
      if (viewerIndex.value >= 0 && ctx.isCurrentView?.() !== false) closeViewer();
    }
    if (done && paged) await loadGalleryStorage();
    if (conflicts) {
      const outcomes: string[] = [];
      if (done) outcomes.push(tComposablesGallery('gmBulkMoved', { count: done }));
      if (conflicts) outcomes.push(tComposablesGallery('gmBulkConflict', { count: conflicts }));
      if (failed.length) outcomes.push(tComposablesGallery('gmBulkFailed', { count: failed.length }));
      const undoIds = Object.freeze(confirmed.slice());
      showToast(outcomes.join('；'), 'warning', 5000, done ? {
        label: tComposablesGallery('gmUndo'),
        onClick: () => { void undoBulkDeleteAction(ctx, [...undoIds]); },
      } : undefined);
    } else if (failed.length) {
      showToast(done
        ? tComposablesGallery('gmBulkPartial', { done, failed: failed.length })
        : tComposablesGallery('gmBulkNone'), 'warning', 5000);
    } else {
      showToast(tComposablesGallery('gmBulkMovedUndo', { count: done }), 'info', 6000, {
        label: tComposablesGallery('gmUndo'),
        onClick: () => { void undoBulkDeleteAction(ctx, ids); },
      });
    }
  } finally {
    for (const id of ids) deletingIds.delete(id);
    bulkDeleting.value = false;
  }
}

async function undoBulkDeleteAction(ctx: Context, ids: (string | number)[]): Promise<void> {
  const { showToast, loadGalleryStorage } = ctx;
  let restored = 0;
  let missingImages = 0;
  let missingEntries = 0;
  let failed = 0;
  let conflicts = 0;
  const requested = ids.slice();
  for (let offset = 0; offset < requested.length; offset += ARTWORK_RESTORE_BATCH_SIZE) {
    const batch = requested.slice(offset, offset + ARTWORK_RESTORE_BATCH_SIZE);
    try {
      const results = await artworkRepository.restoreArtworks(batch);
      for (const result of results) {
        if (result.restored) restored += 1;
        else if (result.missingImageIds?.length) missingImages += 1;
        else if (result.code === ArtworkTrashConflictError.code) conflicts += 1;
        else if (result.code && result.code !== 'NOT_FOUND') failed += 1;
        else missingEntries += 1;
      }
    } catch {
      failed += batch.length;
    }
  }
  await loadGalleryStorage();
  const outcomes: string[] = [];
  if (restored) outcomes.push(tComposablesGallery('gmUndoRestored', { count: restored }));
  if (missingImages) outcomes.push(tComposablesGallery('gmUndoMissingImg', { count: missingImages }));
  if (missingEntries) outcomes.push(tComposablesGallery('gmUndoGone', { count: missingEntries }));
  if (conflicts) outcomes.push(tComposablesGallery('gmUndoConflict', { count: conflicts }));
  if (failed) outcomes.push(tComposablesGallery('gmUndoUnconfirmed', { count: failed }));
  showToast(outcomes.join('；'), restored === requested.length ? 'success' : 'warning');
}

async function undoDeleteAction(ctx: Context, item: ArtworkRecord): Promise<void> {
  const { showToast, loadGalleryStorage } = ctx;
  try {
    const result = await artworkRepository.restoreArtwork(item.id);
    if (!result.restored) {
      showToast(result.missingImageIds?.length
        ? tComposablesGallery('gmMissingOriginalSingle')
        : tComposablesGallery('gmGoneSingle'), 'warning');
      return;
    }
    await loadGalleryStorage();
    showToast(tComposablesGallery('gmRestoredLibrary'));
  } catch (e) {
    console.warn('restore artwork failed', e);
    if (e instanceof ArtworkTrashConflictError) showToast(e.message, 'warning');
    else showToast(tComposablesGallery('gmRestoreFailed'));
  }
}

type TrashContext = Pick<ReturnType<typeof useGalleryWorkspace>, 'trashMode' | 'trashItems' | 'trashBusy' | 'showToast' | 'loadGalleryStorage'>;

export function useGalleryTrash({ trashMode, trashItems, trashBusy, showToast, loadGalleryStorage }: TrashContext): {
  loadTrash: () => Promise<void>;
  restoreTrashItem: (id: string | number) => Promise<void>;
  clearTrash: () => Promise<void>;
  trashClearing: Ref<boolean>;
  trashLoading: Ref<boolean>;
  trashError: Ref<string>;
} {
  const trashClearing = ref(false);
  const trashLoading = ref(false);
  const trashError = ref('');
  let loadVersion = 0;
  let restoreVersion = 0;
  let viewRevision = 0;
  let active = true;
  let disposed = false;

  function invalidateLoads() { loadVersion++; trashLoading.value = false; }
  function invalidateView() { viewRevision++; invalidateLoads(); }

  onDeactivated(() => { active = false; invalidateView(); });
  onUnmounted(() => { disposed = true; active = false; invalidateView(); });
  onActivated(() => {
    const returning = !active;
    active = true;
    if (returning && trashMode.value) void loadTrash();
  });
  watch(trashMode, visible => { if (!visible) invalidateView(); }, { flush: 'sync' });

  async function loadTrash() {
    if (disposed || !active || !trashMode.value || trashClearing.value) return;
    const version = ++loadVersion;
    const restoration = restoreVersion;
    const current = () => version === loadVersion && restoration === restoreVersion;
    trashLoading.value = true;
    trashError.value = '';
    try {
      const entries = await artworkRepository.listTrash();
      if (!current()) return;
      entries.sort((a, b) => Number(b.deletedAt) - Number(a.deletedAt));
      trashItems.value = entries;
    } catch (e) {
      if (current()) trashError.value = tComposablesGallery('gmTrashReadFailed');
      console.warn('[gallery] load trash failed', e);
    } finally {
      if (version === loadVersion) trashLoading.value = false;
    }
  }

  async function restoreTrashItem(id: string | number) {
    if (trashBusy.value !== null || trashClearing.value) return;
    trashBusy.value = id;
    try {
      const result = await artworkRepository.restoreArtwork(id);
      if (result.restored) {
        restoreVersion++;
        showToast(tComposablesGallery('gmRestoredWall'), 'success');
        trashItems.value = trashItems.value.filter(entry => artworkIdKey(entry.id) !== artworkIdKey(id));
        await loadGalleryStorage();
      } else {
        showToast(result.missingImageIds?.length
          ? tComposablesGallery('gmMissingOriginalSingle')
          : tComposablesGallery('gmGoneSingle'), 'warning');
        await loadTrash();
      }
    } catch (e) {
      console.warn('[gallery] restore trash failed', e);
      showToast(e instanceof ArtworkTrashConflictError ? e.message : tComposablesGallery('gmRestoreFailed'), 'warning');
    } finally {
      trashBusy.value = null;
    }
  }

  async function clearTrash() {
    if (disposed || !active || !trashMode.value || trashClearing.value || trashBusy.value !== null || !trashItems.value.length) return;
    const revision = viewRevision;
    const entries = trashItems.value.map(({ id, deletedAt }) => ({ id, deletedAt }));
    trashClearing.value = true;
    let accepted = false;
    try {
      const confirmed = await confirmAction({
        title: tComposablesGallery('gmClearTrashTitle', { count: entries.length }),
        message: tComposablesGallery('gmClearTrashMsg'),
        confirmLabel: tComposablesGallery('gmClearTrashConfirm'),
        danger: true,
      });
      if (!confirmed || disposed || !active || !trashMode.value || revision !== viewRevision) return;
      accepted = true;
      invalidateLoads();
      restoreVersion++;
      const { purged } = await artworkRepository.purgeTrash(entries);
      showToast(purged ? tComposablesGallery('gmPurgedCount', { count: purged }) : tComposablesGallery('gmPurgedNone'), purged ? 'success' : 'info');
    } catch (error) {
      console.warn('[gallery] clear trash failed', error);
      showToast(tComposablesGallery('gmPurgeIncomplete'), 'warning');
    } finally {
      trashClearing.value = false;
      if (accepted || revision !== viewRevision) await loadTrash();
    }
  }

  return { loadTrash, restoreTrashItem, clearTrash, trashClearing, trashLoading, trashError };
}

type ExportContext = Pick<ReturnType<typeof useGalleryWorkspace>, 'current' | 'visible' | 'history' | 'selectedIds' | 'stamp' | 'sceneTitle' | 'characterName' | 'showToast'>;

interface PreparedArtworkDownload {
  data: Uint8Array;
  fileName: string;
  mime: string;
  metadataWritten: boolean;
  mtime: Date;
}

interface PreparedArtworkBlob {
  blob: Blob;
  fileName: string;
  mime: string;
  metadataWritten: boolean;
  mtime: Date;
}

const BULK_EXPORT_CONCURRENCY = 4;

async function buildStoreZipOffMainThread(entries: readonly ZipBlobEntry[], signal: AbortSignal): Promise<Blob> {
  signal.throwIfAborted();
  if (typeof Worker === 'undefined') {
    const zipEntries = await Promise.all(entries.map(async entry => ({
      name: entry.name,
      data: new Uint8Array(await entry.blob.arrayBuffer()),
      mtime: entry.mtime,
    })));
    signal.throwIfAborted();
    return buildStoreZip(zipEntries);
  }
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const worker = new Worker(new URL('../../workers/galleryExport.worker.ts', import.meta.url), { type: 'module' });
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        worker.terminate();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      worker.onmessage = (event: MessageEvent<GalleryExportZipReply>) => {
        if (settled) return;
        settled = true;
        cleanup();
        if ('blob' in event.data) resolve(event.data.blob);
        else reject(new Error(event.data.error));
      };
      worker.onerror = (event: ErrorEvent) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(event.error ?? new Error(event.message || 'ZIP worker failed'));
      };
      const payload: GalleryExportZipRequest = {
        id: 1,
        entries: entries.map(entry => ({
          name: entry.name,
          blob: entry.blob,
          mtimeMs: (entry.mtime ?? new Date()).getTime(),
        })),
      };
      worker.postMessage(payload);
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return buildStoreZipFromBlobs(entries);
  }
}

interface WritableDirectoryHandle {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<{
    createWritable(): Promise<{ write(data: BufferSource | Blob): Promise<void>; close(): Promise<void> }>;
  }>;
}

function buildBatchArchiveName(count: number): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `huiyu-artworks-${count}-${stamp}.zip`;
}

function uniqueDirectoryFileName(raw: string, used: Set<string>): string {
  const lower = raw.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return raw;
  }
  const dot = raw.lastIndexOf('.');
  const stem = dot > 0 ? raw.slice(0, dot) : raw;
  const ext = dot > 0 ? raw.slice(dot) : '';
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    const key = candidate.toLowerCase();
    if (!used.has(key)) {
      used.add(key);
      return candidate;
    }
  }
  return `${stem}-${Date.now()}${ext}`;
}

export function useGalleryExports({ current, visible, history, selectedIds, stamp, sceneTitle, characterName, showToast }: ExportContext): {
  downloading: Readonly<Ref<boolean>>;
  bulkDownloading: Readonly<Ref<boolean>>;
  bulkDownloadProgress: Readonly<Ref<{ done: number; total: number } | null>>;
  downloadCurrent: () => Promise<void>;
  bulkDownload: () => Promise<void>;
  copyPrompt: () => Promise<boolean>;
} {
  let disposed = false;
  let viewActive = true;
  let downloadController: AbortController | null = null;
  const downloadUrls = new Map<string, number>();

  function releaseDownloadUrl(url: string) {
    window.clearTimeout(downloadUrls.get(url));
    downloadUrls.delete(url);
    URL.revokeObjectURL(url);
  }

  function triggerBlobDownload(blob: Blob, fileName: string, signal: AbortSignal): boolean {
    const url = URL.createObjectURL(blob);
    let anchor: HTMLAnchorElement | undefined;
    let started = false;
    try {
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      started = true;
      return true;
    } finally {
      try { anchor?.remove(); } finally {
        if (started && !signal.aborted) downloadUrls.set(url, window.setTimeout(() => releaseDownloadUrl(url), 60_000));
        else URL.revokeObjectURL(url);
      }
    }
  }

  function stopDownloads() {
    downloadController?.abort();
    downloadController = null;
    for (const url of downloadUrls.keys()) releaseDownloadUrl(url);
  }

  if (getCurrentInstance()) {
    onActivated(() => { viewActive = true; });
    onDeactivated(() => { viewActive = false; stopDownloads(); });
  }
  if (getCurrentScope()) onScopeDispose(() => { disposed = true; stopDownloads(); });

  async function copyPrompt() {
    const item = current.value;
    if (!item?.prompt) return false;
    return await showCopyResult(copyText(item.prompt), tComposablesGallery('gmPromptCopied')) && !disposed && viewActive && current.value?.id === item.id;
  }

  async function loadArtworkBlobAndMeta(selected: ArtworkRecord, signal: AbortSignal) {
    let item = { ...selected };
    if (item._gallerySummary) {
      const complete = await artworkRepository.readArtwork(item.id, signal);
      signal.throwIfAborted();
      if (!complete) throw new Error(tComposablesGallery('gmArtworkMissing'));
      item = { ...complete };
    }
    let rawBlob: Blob | null = null;
    let readError: Error | undefined;
    try {
      rawBlob = item.image_id ? await artworkRepository.getImage(String(item.image_id), signal) : null;
    } catch (error) {
      signal.throwIfAborted();
      readError = error instanceof Error ? error : new Error(tComposablesGallery('gmOriginalUnread'));
    }
    signal.throwIfAborted();
    if (!rawBlob) {
      const source = safeImageUrl(item.image_url) || (item.image_data?.startsWith('data:image/') ? item.image_data : '');
      if (!source) throw readError ?? new Error(tComposablesGallery('gmOriginalLost'));
      const response = await runtimeFetch(source, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      signal.throwIfAborted();
      if (!response.ok) throw new Error(tComposablesGallery('gmOriginalHttpFail', { status: response.status }));
      rawBlob = await response.blob();
    }
    signal.throwIfAborted();
    const headerBuffer = await rawBlob.slice(0, 12).arrayBuffer();
    signal.throwIfAborted();
    const format = imageFormat(headerBuffer);
    const ts = stamp(item);
    const fileName = buildArtworkFileName({
      title: sceneTitle(item.scene, item),
      character: item.character ? characterName(item.character, item) : undefined,
      timestamp: ts > 0 ? ts : undefined,
      seed: item.seed,
      id: item.id,
      ext: format.ext,
    });
    const metaText = formatA1111Parameters({
      prompt: item.prompt ? String(item.prompt) : undefined,
      negative: item.negative ? String(item.negative) : undefined,
      steps: item.steps != null ? Number(item.steps) : undefined,
      sampler: item.sampler ? String(item.sampler) : undefined,
      cfg: item.cfg != null ? Number(item.cfg) : undefined,
      seed: item.seed ?? undefined,
      size: item.size ? String(item.size) : undefined,
      model: item.model ? String(item.model) : undefined,
      character: item.character ? String(item.character) : undefined,
    });
    return { rawBlob, format, fileName, metaText, mtime: ts > 0 ? new Date(ts) : new Date() };
  }

  async function prepareArtworkBlob(selected: ArtworkRecord, signal: AbortSignal): Promise<PreparedArtworkBlob> {
    const { rawBlob, format, fileName, metaText, mtime } = await loadArtworkBlobAndMeta(selected, signal);
    let blob = rawBlob.type === format.mime ? rawBlob : rawBlob.slice(0, rawBlob.size, format.mime);
    let metadataWritten = false;
    if (format.ext === 'png' && metaText) {
      try {
        const injected = await injectPngMetadataBlob(blob, metaText);
        signal.throwIfAborted();
        if (injected) { blob = injected; metadataWritten = true; }
      } catch {
        if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        /* 原始字节仍可保存 */
      }
    }
    return { blob, fileName, mime: format.mime, metadataWritten, mtime };
  }

  async function prepareArtworkDownload(selected: ArtworkRecord, signal: AbortSignal): Promise<PreparedArtworkDownload> {
    const { rawBlob, format, fileName, metaText, mtime } = await loadArtworkBlobAndMeta(selected, signal);
    const buffer = await rawBlob.arrayBuffer();
    signal.throwIfAborted();
    let data = new Uint8Array(buffer);
    let metadataWritten = false;
    if (format.ext === 'png' && metaText) {
      try { data = injectPngMetadata(buffer, metaText); metadataWritten = true; } catch { /* 原始字节仍可保存 */ }
    }
    return { data, fileName, mime: format.mime, metadataWritten, mtime };
  }

  const downloading = ref(false);
  const bulkDownloading = ref(false);
  const bulkDownloadProgress = ref<{ done: number; total: number } | null>(null);

  async function downloadSingleArtwork(selected: ArtworkRecord) {
    if (downloading.value || bulkDownloading.value || disposed || !viewActive) return;
    downloading.value = true;
    const controller = new AbortController();
    downloadController = controller;
    const desktop = getDesktopCapabilities();
    const canNotify = () => !disposed && viewActive && downloadController === controller;
    try {
      if (desktop) {
        const prepared = await prepareArtworkDownload(selected, controller.signal);
        const detail = prepared.metadataWritten ? tComposablesGallery('gmMetaEmbedded') : tComposablesGallery('gmMetaOriginal');
        controller.signal.throwIfAborted();
        try {
          const result = await desktop.saveImage({ data: prepared.data, name: prepared.fileName });
          if (!canNotify()) return;
          if (result.saved) showToast(tComposablesGallery('gmSavedToPath', { path: result.filePath || tComposablesGallery('gmSelectedLocation'), detail }));
          else if (result.error) showToast(tComposablesGallery('gmSaveFailed', { error: result.error }), 'warning');
          return;
        } catch {
          if (controller.signal.aborted) return;
        }
        controller.signal.throwIfAborted();
        triggerBlobDownload(new Blob([prepared.data as Uint8Array<ArrayBuffer>], { type: prepared.mime }), prepared.fileName, controller.signal);
        showToast(tComposablesGallery('gmDownloadStarted', { detail }));
        return;
      }
      const prepared = await prepareArtworkBlob(selected, controller.signal);
      const detail = prepared.metadataWritten ? tComposablesGallery('gmMetaEmbedded') : tComposablesGallery('gmMetaOriginal');
      controller.signal.throwIfAborted();
      triggerBlobDownload(prepared.blob, prepared.fileName, controller.signal);
      showToast(tComposablesGallery('gmDownloadStarted', { detail }));
    } catch (error) {
      if (canNotify() && !controller.signal.aborted) {
        showToast(error instanceof Error ? error.message : tComposablesGallery('gmDownloadFailed'), 'warning');
      }
    } finally {
      if (downloadController === controller) downloadController = null;
      downloading.value = false;
    }
  }

  async function downloadCurrent() {
    const selected = current.value;
    if (!selected) return;
    await downloadSingleArtwork(selected);
  }

  async function bulkDownload() {
    if (downloading.value || bulkDownloading.value || disposed || !viewActive) return;
    const pickedIds = selectedIds.value;
    if (!pickedIds.size) return;
    const selectedItems: ArtworkRecord[] = [];
    const seen = new Set<string>();
    for (const item of visible.value) {
      if (pickedIds.has(item.id)) {
        const key = artworkIdKey(item.id);
        if (!seen.has(key)) { seen.add(key); selectedItems.push(item); }
      }
    }
    if (selectedItems.length < pickedIds.size) {
      for (const item of history.value) {
        if (pickedIds.has(item.id)) {
          const key = artworkIdKey(item.id);
          if (!seen.has(key)) { seen.add(key); selectedItems.push(item); }
        }
      }
    }
    if (!selectedItems.length) return;
    if (selectedItems.length === 1) {
      await downloadSingleArtwork(selectedItems[0]!);
      return;
    }

    bulkDownloading.value = true;
    bulkDownloadProgress.value = { done: 0, total: selectedItems.length };
    const controller = new AbortController();
    downloadController = controller;
    const desktop = getDesktopCapabilities();
    const canNotify = () => !disposed && viewActive && downloadController === controller;
    let exportToken = '';

    try {
      let dirHandle: WritableDirectoryHandle | null = null;
      let desktopDirPath = '';

      if (desktop?.pickExportDirectory && desktop.saveImageToExportDir) {
        const picked = await desktop.pickExportDirectory();
        controller.signal.throwIfAborted();
        if (!picked.picked) {
          if (picked.error && canNotify()) showToast(tComposablesGallery('gmPickDirFailed', { error: picked.error }), 'warning');
          return;
        }
        if (!picked.token) throw new Error(tComposablesGallery('gmNoDirToken'));
        exportToken = picked.token;
        desktopDirPath = picked.dirPath || tComposablesGallery('gmSelectedFolder');
      } else if (!desktop && typeof window !== 'undefined') {
        const picker = (window as Window & { showDirectoryPicker?: (opts?: { mode?: string }) => Promise<WritableDirectoryHandle> }).showDirectoryPicker;
        if (typeof picker === 'function') {
          try {
            dirHandle = await picker({ mode: 'readwrite' });
            controller.signal.throwIfAborted();
          } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') return;
            dirHandle = null;
          }
        }
      }

      let savedCount = 0;
      let failedCount = 0;
      let completedCount = 0;
      let nextIndex = 0;
      const usedBrowserNames = new Set<string>();
      const zipSlots: Array<ZipBlobEntry | undefined> = new Array(selectedItems.length);

      const processItem = async (index: number) => {
        controller.signal.throwIfAborted();
        const item = selectedItems[index]!;
        try {
          if (exportToken && desktop?.saveImageToExportDir) {
            const prepared = await prepareArtworkDownload(item, controller.signal);
            controller.signal.throwIfAborted();
            const result = await desktop.saveImageToExportDir({ token: exportToken, data: prepared.data, name: prepared.fileName });
            controller.signal.throwIfAborted();
            if (!result.saved) throw new Error(result.error || tComposablesGallery('gmSaveFailedShort'));
            savedCount++;
          } else if (dirHandle) {
            const prepared = await prepareArtworkBlob(item, controller.signal);
            controller.signal.throwIfAborted();
            // Allocate unique filename synchronously before any async directory write.
            const fileName = uniqueDirectoryFileName(prepared.fileName, usedBrowserNames);
            const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
            const writable = await fileHandle.createWritable();
            try {
              await writable.write(prepared.blob);
            } finally {
              await writable.close();
            }
            savedCount++;
          } else {
            const prepared = await prepareArtworkBlob(item, controller.signal);
            controller.signal.throwIfAborted();
            zipSlots[index] = { name: prepared.fileName, blob: prepared.blob, mtime: prepared.mtime };
            savedCount++;
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          failedCount++;
          console.warn('[gallery] bulk download skipped artwork', item.id, error);
        } finally {
          completedCount++;
          if (!controller.signal.aborted) {
            bulkDownloadProgress.value = { done: completedCount, total: selectedItems.length };
          }
        }
      };

      const workerCount = Math.min(BULK_EXPORT_CONCURRENCY, selectedItems.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (true) {
          controller.signal.throwIfAborted();
          const index = nextIndex++;
          if (index >= selectedItems.length) return;
          await processItem(index);
        }
      }));

      controller.signal.throwIfAborted();
      if (!savedCount) {
        if (canNotify()) showToast(tComposablesGallery('gmBulkAllFailed'), 'warning');
        return;
      }

      const zipEntries = zipSlots.filter((entry): entry is ZipBlobEntry => Boolean(entry));
      if (zipEntries.length) {
        const zipBlob = await buildStoreZipOffMainThread(zipEntries, controller.signal);
        controller.signal.throwIfAborted();
        triggerBlobDownload(zipBlob, buildBatchArchiveName(zipEntries.length), controller.signal);
        if (canNotify()) {
          showToast(
            failedCount
              ? tComposablesGallery('gmZipDoneSkipped', { saved: savedCount, failed: failedCount })
              : tComposablesGallery('gmZipDone', { saved: savedCount }),
            failedCount ? 'warning' : 'success',
          );
        }
        return;
      }

      if (canNotify()) {
        const target = desktopDirPath ? tComposablesGallery('gmExportTarget', { path: desktopDirPath }) : tComposablesGallery('gmExportTargetDefault');
        showToast(
          failedCount
            ? tComposablesGallery('gmExportDoneSkipped', { saved: savedCount, target, failed: failedCount })
            : tComposablesGallery('gmExportDone', { saved: savedCount, target }),
          failedCount ? 'warning' : 'success',
        );
      }
    } catch (error) {
      if (canNotify() && !controller.signal.aborted) {
        showToast(error instanceof Error ? error.message : tComposablesGallery('gmBulkDownloadFailed'), 'warning');
      }
    } finally {
      if (exportToken) {
        void desktop?.finishExportDirectory?.(exportToken).catch(() => {});
      }
      if (downloadController === controller) downloadController = null;
      bulkDownloadProgress.value = null;
      bulkDownloading.value = false;
    }
  }

  return {
    downloading: readonly(downloading),
    bulkDownloading: readonly(bulkDownloading),
    bulkDownloadProgress: readonly(bulkDownloadProgress),
    downloadCurrent,
    bulkDownload,
    copyPrompt,
  };
}
