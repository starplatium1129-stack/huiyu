import { ref, watch, type Ref } from 'vue'
import { captureAnimaArtworkInput } from '@/application/artwork/animaArtworkInput'
import { runtimeFetch } from '@/platform/runtimeUrl'
import { useTempResult, type TempResultDeps } from './useTempResult'
import { snapshotResult, useCompareSnapshots, type CompareSide, type ResultSnapshot } from './usePromptResultActions'

export function usePromptResults(deps: TempResultDeps & { sdSize: Ref<string> }) {
    const { pb, displayResultUrl, drawEngine, patchAnimaState } = deps
    const tempResultTools = useTempResult(deps)
    const { displayedResultHistoryId, resultArchived, saveCurrentResult } = tempResultTools
    const compare = useCompareSnapshots<ResultSnapshot>({
        build: url => snapshotResult({ ...deps, archivedHistoryId: displayedResultHistoryId.value }, url),
    })
    const compareSaving = ref<Record<CompareSide, boolean>>({ previous: false, current: false })
    watch(displayResultUrl, (url, oldUrl) => {
        if (url && url !== oldUrl) compare.rotate(url)
    })
    watch(displayedResultHistoryId, (historyId) => {
        if (historyId !== null && displayResultUrl.value) {
            compare.markArchived(displayResultUrl.value, historyId);
        }
    }, { flush: 'sync' });
    async function saveCompareSnapshot(side: CompareSide) {
        const snap = side === 'previous' ? compare.prevResult.value : compare.lastResult.value;
        if (!snap || snap.archived || compareSaving.value[side]) return;
        if (side === 'current' && snap.sourceKey === displayResultUrl.value && !resultArchived.value) {
            compareSaving.value = { ...compareSaving.value, current: true };
            try {
                await saveCurrentResult();
            } finally {
                compareSaving.value = { ...compareSaving.value, current: false };
            }
            return;
        }
        const archive = snap.archive;
        if (!archive || archive.kind === 'moss') {
            pb.flash('该画面缺少完整生成记录，可先下载原图');
            return;
        }
        compareSaving.value = { ...compareSaving.value, [side]: true };
        try {
            const response = await runtimeFetch(snap.url, { cache: 'no-store' });
            if (!response.ok) throw new Error('无法读取对比画面');
            const blob = await response.blob();
            if (!blob.size) throw new Error('对比画面数据已失效');
            const input = archive.kind === 'anima'
                ? captureAnimaArtworkInput({ blob, metadata: archive.metadata }, archive.context,
                    { story: archive.story, scene: archive.scene }, archive.taskId)
                : { ...archive.input, blob };
            let saved = null;
            try {
                saved = await pb.commitHistoryEntry(input);
            } catch {
                if (!input.taskId) throw new Error('入册未成功');
            }
            if (!saved && input.taskId) {
                saved = await pb.commitHistoryEntry({ ...input, taskId: undefined });
            }
            if (!saved) {
                pb.flash('入册未成功，请重试或下载原图');
                return;
            }
            compare.markSideArchived(side, saved.id);
            pb.flash(side === 'previous' ? '「上一张」已存入本地作品册' : '「当前画面」已存入本地作品册');
        } catch (error) {
            console.warn('[compare-save]', error);
            pb.flash('入册未成功，请重试或下载原图');
        } finally {
            compareSaving.value = { ...compareSaving.value, [side]: false };
        }
    }
    function applyCompareSeed(seed: number, side: CompareSide) {
        if (!Number.isFinite(seed) || seed < 0) return;
        const normalized = Math.round(seed);
        if (drawEngine.value !== 'sd') {
            patchAnimaState({ seed: normalized });
        } else {
            pb.sdParams.seed = normalized;
            pb.sdParams.seedLock = true;
            pb.markParamTouched('seed');
        }
        pb.flash(`已锁定${side === 'previous' ? '上一张' : '当前'}种子 ${normalized}`);
    }
    return { compare, tempResultTools, compareSaving, saveCompareSnapshot, applyCompareSeed }
}
