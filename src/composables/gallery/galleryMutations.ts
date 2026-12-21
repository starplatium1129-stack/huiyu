import { getCurrentInstance, getCurrentScope, onActivated, onDeactivated, onScopeDispose, onUnmounted, readonly, ref, watch, type Ref } from 'vue';
import { captureGallerySource, publishGalleryProjectChange, recordGalleryMutation, stageGalleryFavorite, type GalleryProject } from './galleryStorage';
import { artworkIdKey, safeImageUrl } from './galleryHelpers';
import { confirmAction } from '@/composables/useConfirm';
import { copyText } from '@/utils/clipboard'
import { showCopyResult } from '@/composables/useToast';
import { ARTWORK_DELETE_BATCH_SIZE, ARTWORK_RESTORE_BATCH_SIZE } from '@/application/artwork/artworkRepository';
import type { ArtworkRecord } from '@/types/artwork';
import { storageWriteMessage } from '@/utils/storageKeys';
import { ArtworkMutationUnconfirmedError, ArtworkTrashConflictError } from '@/application/artwork/artworkMutationOutcome';
import { runtimeFetch, runtimeResourceIdentity } from '@/platform/runtimeUrl';
import { getDesktopCapabilities } from '@/platform/desktop/capabilities';
import { onRuntimeChange } from '@/platform/desktop/connection';
import { imageMediaSession } from '@/platform/imageMediaSession';
import { artworkRepository } from '@/storage/artworkRepository';
import { buildArtworkFileName } from '@/utils/artworkDownload';
import { formatA1111Parameters, injectPngMetadata } from '@/utils/pngMetadata';
import { imageFormat } from '@/utils/imageMedia';
import { buildStoreZip, type ZipStoreEntry } from '@/utils/zipStore';
import type { useGalleryWorkspace } from './useGalleryWorkspace';
type Context = Pick<ReturnType<typeof useGalleryWorkspace>, "showToast" | "deleting" | "deletingIds" | "viewerIndex" | "visible" | "indexOf" | "history" | "projects" | "releaseCardResources" | "pendingDeleteId" | "closeViewer" | "openViewer" | "bulkDeleting" | "selectedIds" | "loadGalleryStorage"> & {
    onDeleted?: (ids: Array<string | number>) => void;
    isCurrentView?: () => boolean;
};
export function publishGalleryProjectUpdates(projects: Ref<GalleryProject[]>, source: ReturnType<typeof captureGallerySource>, updated: ReadonlyMap<string, GalleryProject>) {
    if (!updated.size || !source.isCurrent()) return;
    const next = projects.value.map(project => updated.get(artworkIdKey(project.id)) ?? project);
    for (const project of updated.values()) publishGalleryProjectChange(projects, source, project.id, project);
    projects.value = next;
}
function removeConfirmedArtworks(ctx: Context, ids: Array<string | number>, source: ReturnType<typeof captureGallerySource>) {
    const keys = new Set(ids.map(artworkIdKey));
    for (const id of ids) recordGalleryMutation(ctx.history, id, null);
    presentDeleted(ctx, ids);
    ctx.history.value = ctx.history.value.filter(item => !keys.has(artworkIdKey(item.id)));
    if (!source.repository.readGalleryPage) {
        const updated = new Map<string, GalleryProject>();
        for (const project of ctx.projects.value) {
            const history_ids = project.history_ids.filter(id => !keys.has(artworkIdKey(id)));
            if (history_ids.length !== project.history_ids.length) updated.set(artworkIdKey(project.id), { ...project, history_ids });
        }
        publishGalleryProjectUpdates(ctx.projects, source, updated);
    }
    ctx.selectedIds.value = new Set([...ctx.selectedIds.value].filter(id => !keys.has(artworkIdKey(id))));
    const pendingId = ctx.pendingDeleteId.value;
    if (pendingId !== null && keys.has(artworkIdKey(pendingId))) ctx.pendingDeleteId.value = null;
    for (const id of ids) ctx.releaseCardResources(id);
}
interface FavoriteWrite {
    source: ReturnType<typeof captureGallerySource>;
    tail: Promise<void>;
    confirmed: boolean;
    desired: boolean;
    unconfirmed: boolean;
    revision: number;
}
const favoriteWrites = new WeakMap<object, Map<string, FavoriteWrite>>();
function presentDeleted(ctx: Context, ids: Array<string | number>): void {
    if (ctx.isCurrentView?.() === false) return;
    try {
        // Capture presentation synchronously while decoded images and their DOM still exist.
        ctx.onDeleted?.([...ids]);
    }
    catch (error) {
        // A best-effort effect must not turn a confirmed storage write into a deletion failure.
        console.warn('delete artwork presentation failed', error);
    }
}
export async function toggleFavoriteAction(ctx: Pick<Context, 'history' | 'showToast' | 'loadGalleryStorage'>, item: ArtworkRecord): Promise<boolean> {
    const key = artworkIdKey(item.id);
    let writes = favoriteWrites.get(ctx.history);
    if (!writes) {
        writes = new Map();
        favoriteWrites.set(ctx.history, writes);
    }
    let state = writes.get(key);
    if (!state || !state.source.isCurrent()) {
        const confirmed = Boolean(item.favorite);
        state = { source: captureGallerySource(), tail: Promise.resolve(), confirmed, desired: confirmed, unconfirmed: false, revision: 0 };
        writes.set(key, state);
    }
    const currentWrite = state;
    const { source } = currentWrite;
    const revision = ++currentWrite.revision;
    // A gallery refresh carries storage state, not the last click still in flight.
    const desired = currentWrite.desired = !currentWrite.desired;
    const clearIntent = stageGalleryFavorite(ctx.history, item.id, source, desired);
    function updateFavorite(favorite: boolean) {
        const history = ctx.history.value;
        const index = history.findIndex(record => artworkIdKey(record.id) === key);
        if (index >= 0 && Boolean(history[index].favorite) !== favorite) {
            ctx.history.value = history.toSpliced(index, 1, { ...history[index], favorite });
        }
    }
    updateFavorite(desired);
    // Serialize writes for this artwork while immediately reflecting the latest click.
    state.tail = state.tail.then(async () => {
        try {
            if (!source.isCurrent()) return;
            const result = await source.repository.patchArtwork(item.id, { favorite: desired });
            if (!source.isCurrent()) return;
            if (!result.updated)
                throw new Error('没找到这幅作品，收藏没能保存');
            currentWrite.confirmed = desired;
            currentWrite.unconfirmed = false;
            recordGalleryMutation(ctx.history, item.id, { favorite: desired });
            if (revision === currentWrite.revision) updateFavorite(desired);
        }
        catch (error) {
            if (!source.isCurrent()) return;
            if (error instanceof ArtworkMutationUnconfirmedError) currentWrite.unconfirmed = true;
            if (currentWrite.unconfirmed) {
                // An older confirmed value is not a rollback target after a lost
                // commit. Re-read only for the latest click; never replay its write.
                ctx.showToast('收藏结果尚未确认，请以重新读取的作品册为准，核对后再操作', 'warning');
                if (revision === currentWrite.revision) {
                    clearIntent();
                    await ctx.loadGalleryStorage();
                }
            } else if (revision === currentWrite.revision) {
                clearIntent();
                updateFavorite(currentWrite.confirmed);
            }
            if (!currentWrite.unconfirmed) ctx.showToast(storageWriteMessage(error, '收藏状态'), 'error');
        }
        finally {
            if (revision === currentWrite.revision) {
                clearIntent();
                source.release();
                if (writes.get(key) === currentWrite) writes.delete(key);
            }
        }
    });
    await state.tail;
    // Only the last click needs a fresh directory. An unknown result already
    // re-read the authority in its own recovery path.
    return source.isCurrent() && revision === currentWrite.revision && !currentWrite.unconfirmed;
}
export async function confirmDeleteAction(ctx: Context, item: ArtworkRecord): Promise<void> {
    const { showToast, deleting, deletingIds, viewerIndex, visible, closeViewer, openViewer } = ctx;
    if (deleting.value || ctx.bulkDeleting.value)
        return;
    const source = captureGallerySource();
    const paged = Boolean(source.repository.readGalleryPage);
    deleting.value = true;
    deletingIds.add(item.id);
    try {
        const wasOpen = viewerIndex.value >= 0;
        const removedIndex = ctx.indexOf(item);
        // Repository 先完成跨库删除与补偿回滚，再改界面；失败时界面不动作。
        const result = await source.repository.softDeleteArtwork(item.id);
        if (!source.isCurrent()) return;
        if (!result.deleted) {
            showToast('这幅作品已不在作品册，请刷新后重试', 'warning');
            return;
        }
        removeConfirmedArtworks(ctx, [item.id], source);
        // 查看器开着就顺移到下一幅，删到空则关闭
        if (wasOpen && ctx.isCurrentView?.() !== false) {
            if (!visible.value.length)
                closeViewer();
            else
                openViewer(Math.min(Math.max(removedIndex, 0), visible.value.length - 1));
        }
        showToast('已移入回收站，30 天内可撤销', 'info', 5000, {
            label: '撤销',
            onClick: () => { void undoDeleteAction(ctx, item, source); },
        });
        if (paged) await ctx.loadGalleryStorage();
    }
    catch (e) {
        if (!source.isCurrent()) return;
        console.warn('delete artwork failed', e);
        if (e instanceof ArtworkMutationUnconfirmedError) {
            showToast('移入回收站的结果尚未确认，请核对重新读取的作品册和回收站，不要重复删除', 'warning');
            if (ctx.isCurrentView?.() !== false) await ctx.loadGalleryStorage();
        } else if (e instanceof ArtworkTrashConflictError) showToast(e.message, 'warning');
        else showToast('删除失败，请重试');
    }
    finally {
        source.release();
        deletingIds.delete(item.id);
        deleting.value = false;
    }
}
export async function bulkDeleteAction(ctx: Context): Promise<void> {
    const { showToast, viewerIndex, closeViewer, bulkDeleting, deletingIds, selectedIds, loadGalleryStorage } = ctx;
    if (bulkDeleting.value || ctx.deleting.value || !selectedIds.value.size)
        return;
    // Approval belongs to this exact selection and visit, not later UI state.
    const ids = [...selectedIds.value];
    const source = captureGallerySource();
    const paged = Boolean(source.repository.readGalleryPage);
    bulkDeleting.value = true;
    const failed: (string | number)[] = [];
    const confirmed: (string | number)[] = [];
    let conflicts = 0;
    try {
        const ok = await confirmAction({
            title: `把 ${ids.length} 幅作品移入回收站？`,
            message: '保存完成后，作品会从展墙移入回收站。原图保留 30 天，可在提示里一键撤销。',
            confirmLabel: '移入回收站',
            danger: true,
        });
        if (!ok || !source.isCurrent() || ctx.isCurrentView?.() === false)
            return;
        for (const id of ids) deletingIds.add(id);
        let unconfirmed = false;
        for (let offset = 0; offset < ids.length; offset += ARTWORK_DELETE_BATCH_SIZE) {
            if (!source.isCurrent()) return;
            const batch = ids.slice(offset, offset + ARTWORK_DELETE_BATCH_SIZE);
            try {
                const results = await source.repository.softDeleteArtworks(batch);
                const deleted = new Set(results.filter(result => result.deleted).map(result => artworkIdKey(result.id)));
                confirmed.push(...batch.filter(id => deleted.has(artworkIdKey(id))));
                failed.push(...batch.filter(id => !deleted.has(artworkIdKey(id))));
            }
            catch (error) {
                if (error instanceof ArtworkTrashConflictError) conflicts += batch.length;
                else {
                    failed.push(...batch);
                    unconfirmed = true;
                }
            }
        }
        if (!source.isCurrent()) return;
        const done = confirmed.length;
        if (done) {
            removeConfirmedArtworks(ctx, confirmed, source);
            // 查看器可能正指着被删掉的某一幅，先收起来，避免停在一张空图上
            if (viewerIndex.value >= 0 && ctx.isCurrentView?.() !== false)
                closeViewer();
        }
        // The paged catalog owns counts, covers and cursors for artworks outside the loaded wall.
        if (unconfirmed || (done && paged)) await loadGalleryStorage();
        if (!source.isCurrent()) return;
        if (conflicts) {
            const outcomes: string[] = [];
            if (done) outcomes.push(`${done} 幅已移入回收站`);
            if (conflicts) outcomes.push(`${conflicts} 幅所在批次因同编号冲突未删除，请先核对；现有作品与回收站快照均保留`);
            if (failed.length) outcomes.push(`${failed.length} 幅未确认成功，请重新读取后重试`);
            const undoIds = Object.freeze(confirmed.slice());
            showToast(outcomes.join('；'), 'warning', 5000, done ? {
                label: '撤销',
                onClick: () => { void undoBulkDeleteAction(ctx, [...undoIds], source); },
            } : undefined);
        }
        else if (failed.length) {
            showToast(done
                ? `${done} 幅已移入回收站，${failed.length} 幅未确认成功，请重新读取后重试`
                : `尚未确认作品已移入回收站，请重新读取后重试`, 'warning', 5000);
        }
        else {
            showToast(`${done} 幅已移入回收站，30 天内可撤销`, 'info', 6000, {
                label: '撤销',
                onClick: () => { void undoBulkDeleteAction(ctx, ids, source); },
            });
        }
    }
    finally {
        source.release();
        for (const id of ids) deletingIds.delete(id);
        bulkDeleting.value = false;
    }
}
async function undoBulkDeleteAction(ctx: Context, ids: (string | number)[], source: ReturnType<typeof captureGallerySource>): Promise<void> {
    const { showToast, loadGalleryStorage } = ctx;
    let restored = 0;
    let missingImages = 0;
    let missingEntries = 0;
    let unconfirmed = 0;
    let conflicts = 0;
    const requested = ids.slice();
    for (let offset = 0; offset < requested.length; offset += ARTWORK_RESTORE_BATCH_SIZE) {
        if (!source.isCurrent()) return;
        const batch = requested.slice(offset, offset + ARTWORK_RESTORE_BATCH_SIZE);
        try {
            const results = await source.repository.restoreArtworks(batch);
            for (const result of results) {
                if (result.restored)
                    restored += 1;
                else if (result.missingImageIds?.length)
                    missingImages += 1;
                else if (result.code === ArtworkTrashConflictError.code)
                    conflicts += 1;
                else if (result.code && result.code !== 'NOT_FOUND')
                    unconfirmed += 1;
                else
                    missingEntries += 1;
            }
        }
        catch { unconfirmed += batch.length; }
    }
    if (!source.isCurrent()) return;
    await loadGalleryStorage();
    const outcomes: string[] = [];
    if (restored) outcomes.push(`已把 ${restored} 幅放回展墙`);
    if (missingImages) outcomes.push(`${missingImages} 幅原图已缺失，无法完整恢复；回收站快照仍保留`);
    if (missingEntries) outcomes.push(`${missingEntries} 幅已不在回收站`);
    if (conflicts) outcomes.push(`${conflicts} 幅已有同编号作品，请先核对；现有作品与回收站快照均保留`);
    if (unconfirmed) outcomes.push(`${unconfirmed} 幅恢复尚未确认，请重新查看回收站后重试`);
    showToast(outcomes.join('；'), restored === requested.length ? 'success' : 'warning');
}
async function undoDeleteAction(ctx: Context, item: ArtworkRecord, source: ReturnType<typeof captureGallerySource>): Promise<void> {
    const { showToast, loadGalleryStorage } = ctx;
    if (!source.isCurrent()) return;
    try {
        const result = await source.repository.restoreArtwork(item.id);
        if (!source.isCurrent()) return;
        if (!result.restored) {
            showToast(result.missingImageIds?.length
                ? '原图已缺失，无法完整恢复；回收站快照仍保留'
                : '这条作品已不在回收站，无法恢复', 'warning');
            return;
        }
        await loadGalleryStorage();
        showToast('已恢复到作品册');
    }
    catch (e) {
        if (!source.isCurrent()) return;
        console.warn('restore artwork failed', e);
        if (e instanceof ArtworkMutationUnconfirmedError) {
            showToast('恢复结果尚未确认，正在重新读取；请核对作品册和回收站后再操作', 'warning');
            await loadGalleryStorage();
        } else if (e instanceof ArtworkTrashConflictError) showToast(e.message, 'warning');
        else showToast('恢复失败，请重试');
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
    const trashLoading = ref(false), trashError = ref('');
    let loadVersion = 0;
    let restoreVersion = 0;
    let viewRevision = 0;
    let active = true;
    let disposed = false;
    let entriesSource: ReturnType<typeof captureGallerySource> | undefined;
    function invalidateLoads() { loadVersion++; trashLoading.value = false; }
    function invalidateView() { viewRevision++; invalidateLoads(); }
    onDeactivated(() => { active = false; invalidateView(); });
    onUnmounted(() => { disposed = true; active = false; invalidateView(); });
    onActivated(() => {
        const returning = !active;
        active = true;
        if (returning && trashMode.value) void loadTrash();
    });
    // Opening trash is owned by toggleTrashMode; only invalidate on closing here.
    watch(trashMode, visible => { if (!visible) invalidateView(); }, { flush: 'sync' });
    async function loadTrash() {
        if (disposed || !active || !trashMode.value || trashClearing.value) return;
        const version = ++loadVersion;
        const restoration = restoreVersion;
        const source = captureGallerySource();
        const current = () => source.isCurrent() && version === loadVersion && restoration === restoreVersion;
        if (!entriesSource?.isCurrent()) trashItems.value = [];
        trashLoading.value = true;
        trashError.value = '';
        try {
            const entries = await source.repository.listTrash();
            if (!current()) return;
            entries.sort((a, b) => Number(b.deletedAt) - Number(a.deletedAt));
            entriesSource = source;
            trashItems.value = entries;
        } catch (e) {
            if (current()) trashError.value = '暂时无法读取回收站，请重新读取。';
            console.warn('[gallery] load trash failed', e);
        } finally {
            source.release();
            if (version === loadVersion) trashLoading.value = false;
        }
    }

    async function restoreTrashItem(id: string | number) {
        if (trashBusy.value !== null || trashClearing.value) return;
        const source = entriesSource;
        if (!source?.isCurrent()) return loadTrash();
        trashBusy.value = id;
        try {
            const result = await source.repository.restoreArtwork(id);
            if (!source.isCurrent()) return;
            if (result.restored) {
                // A list started before this restore must not republish the removed entry.
                restoreVersion++;
                showToast('已恢复，放回展墙', 'success');
                trashItems.value = trashItems.value.filter(entry => artworkIdKey(entry.id) !== artworkIdKey(id));
                await loadGalleryStorage();
            } else {
                showToast(result.missingImageIds?.length
                    ? '原图已缺失，无法完整恢复；回收站快照仍保留'
                    : '这条作品已不在回收站，无法恢复', 'warning');
                await loadTrash();
            }
        } catch (e) {
            if (!source.isCurrent()) return;
            console.warn('[gallery] restore trash failed', e);
            if (e instanceof ArtworkMutationUnconfirmedError) {
                showToast('恢复结果尚未确认，正在重新读取；请核对展墙和回收站后再操作', 'warning');
                restoreVersion++;
                await Promise.all([loadGalleryStorage(), loadTrash()]);
            } else showToast(e instanceof ArtworkTrashConflictError ? e.message : '恢复失败，请重试', 'warning');
        } finally {
            trashBusy.value = null;
        }
    }

    async function clearTrash() {
        if (disposed || !active || !trashMode.value || trashClearing.value || trashBusy.value !== null || !trashItems.value.length) return;
        const revision = viewRevision;
        const source = entriesSource;
        if (!source?.isCurrent()) return loadTrash();
        const entries = trashItems.value.map(({ id, deletedAt }) => ({ id, deletedAt }));
        trashClearing.value = true;
        let accepted = false;
        try {
            const confirmed = await confirmAction({
                title: `清空回收站中的 ${entries.length} 幅作品？`,
                message: '清空后无法从回收站恢复。仍在其他作品或草稿中使用的图片会保留。',
                confirmLabel: '永久清空', danger: true,
            });
            if (!confirmed || !source.isCurrent() || disposed || !active || !trashMode.value || revision !== viewRevision) return;
            accepted = true;
            invalidateLoads();
            restoreVersion++;
            const { purged } = await source.repository.purgeTrash(entries);
            if (!source.isCurrent()) return;
            showToast(purged ? `已永久清理 ${purged} 幅回收站作品` : '回收站已变化，未删除新的作品', purged ? 'success' : 'info');
        } catch (error) {
            if (!source.isCurrent()) return;
            console.warn('[gallery] clear trash failed', error);
            showToast('清理未完成，请重新查看回收站后重试', 'warning');
        } finally {
            trashClearing.value = false;
            if (accepted || !source.isCurrent() || revision !== viewRevision) await loadTrash();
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
    let disposed = false, viewActive = true;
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
        return await showCopyResult(copyText(item.prompt), 'Prompt 已复制') && !disposed && viewActive && current.value?.id === item.id;
    }

    async function prepareArtworkDownload(
        selected: ArtworkRecord,
        repository: typeof artworkRepository,
        check: () => void,
        signal: AbortSignal,
    ): Promise<PreparedArtworkDownload> {
        let item = { ...selected };
        if (item._gallerySummary) {
            const complete = await repository.readArtwork(item.id, signal);
            check();
            if (!complete) throw new Error('这幅作品已不在作品册');
            item = { ...complete };
        }
        let rawBlob: Blob | null = null;
        let readError: Error | undefined;
        try { rawBlob = item.image_id ? await repository.getImage(String(item.image_id), signal) : null; }
        catch (error) {
            check();
            readError = error instanceof Error ? error : new Error('原图暂时无法读取，请重试');
        }
        check();
        if (!rawBlob) {
            const source = safeImageUrl(item.image_url) || (item.image_data?.startsWith('data:image/') ? item.image_data : '');
            if (!source) throw readError ?? new Error('原图已丢失，无法下载；缩略图不能替代原图');
            const response = await runtimeFetch(source, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
            check();
            if (!response.ok) throw new Error(`原图读取失败（${response.status}），请稍后重试`);
            rawBlob = await response.blob();
        }
        check();
        const buffer = await rawBlob.arrayBuffer();
        check();
        const format = imageFormat(buffer);
        const ts = stamp(item);
        const fileName = buildArtworkFileName({
            title: sceneTitle(item.scene, item),
            character: item.character ? characterName(item.character, item) : undefined,
            timestamp: ts > 0 ? ts : undefined, seed: item.seed, id: item.id, ext: format.ext,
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
        let data = new Uint8Array(buffer);
        let metadataWritten = false;
        if (format.ext === 'png' && metaText) {
            try { data = injectPngMetadata(buffer, metaText); metadataWritten = true; } catch { /* 原始字节仍可保存 */ }
        }
        return { data, fileName, mime: format.mime, metadataWritten, mtime: ts > 0 ? new Date(ts) : new Date() };
    }

    const downloading = ref(false);
    const bulkDownloading = ref(false);
    const bulkDownloadProgress = ref<{ done: number; total: number } | null>(null);

    async function downloadSingleArtwork(selected: ArtworkRecord) {
        if (downloading.value || bulkDownloading.value || disposed || !viewActive) return;
        downloading.value = true;
        const controller = new AbortController();
        downloadController = controller;
        const repository = artworkRepository, session = imageMediaSession(), desktop = getDesktopCapabilities();
        let sourceChanged = false;
        function checkSource() {
            if (!controller.signal.aborted && (repository !== artworkRepository || session !== imageMediaSession())) {
                sourceChanged = true;
                controller.abort(new Error('图片连接已变化，请重新下载原图'));
            }
        }
        const stopRuntime = onRuntimeChange(checkSource);
        const stopResources = watch(runtimeResourceIdentity, checkSource, { flush: 'sync' });
        const check = () => { checkSource(); controller.signal.throwIfAborted(); };
        const canNotify = () => !disposed && viewActive && downloadController === controller;
        try {
            check();
            const prepared = await prepareArtworkDownload(selected, repository, check, controller.signal);
            const detail = prepared.metadataWritten ? '（已嵌入生成参数）' : '（保留原始格式）';
            check();
            if (desktop) {
                try {
                    const result = await desktop.saveImage({ data: prepared.data, name: prepared.fileName });
                    if (!canNotify()) return;
                    if (result.saved) showToast(`已保存到 ${result.filePath || '所选位置'}${detail}`);
                    else if (result.error) showToast(`保存失败：${result.error}`, 'warning');
                    return;
                } catch {
                    checkSource();
                    if (controller.signal.aborted) {
                        if (canNotify() && sourceChanged) showToast('本机保存回执尚未确认；图片连接已变化，请先核对所选位置', 'warning');
                        return;
                    }
                }
            }
            check();
            triggerBlobDownload(new Blob([prepared.data as Uint8Array<ArrayBuffer>], { type: prepared.mime }), prepared.fileName, controller.signal);
            showToast(`已发起原图下载${detail}`);
        } catch (error) {
            if (canNotify() && (!controller.signal.aborted || sourceChanged))
                showToast(error instanceof Error ? error.message : '原图下载失败，请重试', 'warning');
        } finally {
            stopRuntime(); stopResources();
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
        const repository = artworkRepository, session = imageMediaSession(), desktop = getDesktopCapabilities();
        let sourceChanged = false;
        function checkSource() {
            if (!controller.signal.aborted && (repository !== artworkRepository || session !== imageMediaSession())) {
                sourceChanged = true;
                controller.abort(new Error('图片连接已变化，批量下载已停止'));
            }
        }
        const stopRuntime = onRuntimeChange(checkSource);
        const stopResources = watch(runtimeResourceIdentity, checkSource, { flush: 'sync' });
        const check = () => { checkSource(); controller.signal.throwIfAborted(); };
        const canNotify = () => !disposed && viewActive && downloadController === controller;
        let exportToken = '';

        try {
            check();
            let dirHandle: WritableDirectoryHandle | null = null;
            let desktopDirPath = '';

            if (desktop?.pickExportDirectory && desktop.saveImageToExportDir) {
                const picked = await desktop.pickExportDirectory();
                check();
                if (!picked.picked) {
                    if (picked.error && canNotify()) showToast(`选择导出文件夹失败：${picked.error}`, 'warning');
                    return;
                }
                if (!picked.token) throw new Error('未获得导出目录授权凭证，请重试');
                exportToken = picked.token;
                desktopDirPath = picked.dirPath || '所选文件夹';
            } else if (!desktop && typeof window !== 'undefined') {
                const picker = (window as Window & { showDirectoryPicker?: (opts?: { mode?: string }) => Promise<WritableDirectoryHandle> }).showDirectoryPicker;
                if (typeof picker === 'function') {
                    try {
                        dirHandle = await picker({ mode: 'readwrite' });
                        check();
                    } catch (error) {
                        if (error instanceof DOMException && error.name === 'AbortError') return;
                        // Fall back to a single Store-mode ZIP archive when directory picking is blocked.
                        dirHandle = null;
                    }
                }
            }

            let savedCount = 0;
            let failedCount = 0;
            const usedBrowserNames = new Set<string>();
            const zipEntries: ZipStoreEntry[] = [];

            for (let i = 0; i < selectedItems.length; i++) {
                check();
                const item = selectedItems[i]!;
                try {
                    const prepared = await prepareArtworkDownload(item, repository, check, controller.signal);
                    check();
                    if (exportToken && desktop?.saveImageToExportDir) {
                        const result = await desktop.saveImageToExportDir({ token: exportToken, data: prepared.data, name: prepared.fileName });
                        check();
                        if (!result.saved) throw new Error(result.error || '保存失败');
                        savedCount++;
                    } else if (dirHandle) {
                        const fileName = uniqueDirectoryFileName(prepared.fileName, usedBrowserNames);
                        const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
                        const writable = await fileHandle.createWritable();
                        try {
                            await writable.write(prepared.data as Uint8Array<ArrayBuffer>);
                        } finally {
                            await writable.close();
                        }
                        savedCount++;
                    } else {
                        zipEntries.push({ name: prepared.fileName, data: prepared.data, mtime: prepared.mtime });
                        savedCount++;
                    }
                } catch (error) {
                    if (controller.signal.aborted) throw error;
                    failedCount++;
                    console.warn('[gallery] bulk download skipped artwork', item.id, error);
                }
                bulkDownloadProgress.value = { done: i + 1, total: selectedItems.length };
            }

            check();
            if (!savedCount) {
                if (canNotify()) showToast('选中的作品原图暂时都无法读取，未导出任何文件', 'warning');
                return;
            }

            if (zipEntries.length) {
                const zipBlob = buildStoreZip(zipEntries);
                triggerBlobDownload(zipBlob, buildBatchArchiveName(zipEntries.length), controller.signal);
                if (canNotify()) {
                    showToast(
                        failedCount
                            ? `已打包下载 ${savedCount} 幅原图（${failedCount} 幅原图缺失已跳过）`
                            : `已打包下载 ${savedCount} 幅原图`,
                        failedCount ? 'warning' : 'success',
                    );
                }
                return;
            }

            if (canNotify()) {
                const target = desktopDirPath ? `到 ${desktopDirPath}` : '到所选文件夹';
                showToast(
                    failedCount
                        ? `已导出 ${savedCount} 幅原图${target}（${failedCount} 幅原图缺失已跳过）`
                        : `已导出 ${savedCount} 幅原图${target}`,
                    failedCount ? 'warning' : 'success',
                );
            }
        } catch (error) {
            if (canNotify() && (!controller.signal.aborted || sourceChanged)) {
                showToast(error instanceof Error ? error.message : '批量下载失败，请重试', 'warning');
            }
        } finally {
            if (exportToken) {
                void desktop?.finishExportDirectory?.(exportToken).catch(() => {});
            }
            stopRuntime(); stopResources();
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
