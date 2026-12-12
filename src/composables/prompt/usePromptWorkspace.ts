import { artworkRepository } from '@/storage/artworkRepository'
import { dockArtworkIdentity, type StudioDockRecipe } from '@/components/workspace/studioDockContract'
import {
  useGeneratedSceneCapture, usePromptVideoBridge, snapshotResult, useCompareSnapshots,
  type CompareSide, type ResultSnapshot,
} from './usePromptResultActions';
import { captureAnimaArtworkInput } from '@/application/artwork/animaArtworkInput';
import { runtimeFetch } from '@/platform/runtimeUrl';
import {
    BUSY_HINT,
    createPromptWorkspaceBindings,
    useDrawingNavigation,
    useGenerationPresentation,
} from './promptPanelBindings';
import { usePromptWorkspaceActions, useResultRestoreOwner } from './usePromptWorkspaceActions';

import { useAnimaInpaint } from '@/composables/generation/useAnimaInpaint';
import { popularAnimaIssue } from '@/composables/generation/animaRequest';
import { isNoLoraNativeAnimaModel } from '@/utils/loraCatalog';
import { useAnimaSession } from '@/composables/generation/useAnimaSession';
import { readDrawingSettings } from '@/storage/drawingSettings';
import { useLegacySdTasks } from '@/composables/generation/useLegacySdTasks';
import { usePromptDeepLink } from '@/composables/prompt/usePromptDeepLink';
import { usePromptSdQueue } from '@/composables/prompt/usePromptSdQueue';
import { legacySdHistoryFields } from '@/application/artwork/taskResultHistory';

import { useTempResult } from '@/composables/prompt/useTempResult';

import { usePromptLifecycle, usePromptMaterials, type VoiceStudioHandle } from './usePromptLifecycle';
import { usePromptHistoryReuse } from './usePromptHistoryApply';
import type { ArtworkRecord } from '@/types/artwork';
import { useDirectorEngine, type UseDirectorEngineInput } from '@/composables/scene/useDirectorEngine';
import { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly';
import { usePromptBuilderStore } from '@/stores/promptBuilderStore';
import { useSceneStore } from '@/stores/sceneStore';
import type { AnimaResult, AnimaResultContext } from '@/types/anima';
import { captureResultContext as snapshotResultContext } from '@/utils/resultContext';
import { computed, onActivated, onDeactivated, ref, shallowReactive, watch, type Ref } from 'vue';
import { useRoute, useRouter, type RouteLocationNormalizedLoaded } from 'vue-router';
import { AUTO_SAVE_TO_GALLERY_SETTING, DRAW_ENGINE_SETTING, STARTER_MODEL_SETTING, settingsRepository, type DrawEngine } from '@/storage/settingsRepository';
import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere';

/** Shared by cold workspace setup and URL resume; KeepAlive retains this owner. */
function usePromptDraftRecovery(pb: ReturnType<typeof usePromptBuilderStore>) {
    const recovery = shallowReactive({
        initialized: false,
        textRevision: 0,
        restoredRevision: null as number | null,
        restoreDraft,
    });

    // Catalog/profile/backend defaults do not write these two editable text fields.
    // A revision also preserves edits that return to their original text.
    watch([() => pb.story, () => pb.visualDescription], () => {
        if (!recovery.initialized) recovery.textRevision++;
    }, { flush: 'sync' });

    async function restoreDraft(isCurrent = () => true): Promise<boolean> {
        const restored = await pb.restoreDraft(() => isCurrent()
            && (recovery.initialized || recovery.textRevision === 0));
        if (restored && !recovery.initialized) {
            // The synchronous restore itself changes text; only its successful result
            // adopts that revision. Later edits must still block old recipe recovery.
            recovery.restoredRevision = recovery.textRevision;
        }
        return restored;
    }

    return recovery;
}

export type PromptDraftRecovery = ReturnType<typeof usePromptDraftRecovery>;

/** Ephemeral view handles and panel visibility; no generation state. */
function usePromptWorkspaceUi(route: RouteLocationNormalizedLoaded) {
    const router = useRouter();
    const inspector = ref<InstanceType<typeof import('@/components/director/DirectorInspector.vue')['default']> | null>(null);
    const materialDrawer = ref<InstanceType<typeof import('@/components/director/DirectorMaterialDrawer.vue')['default']> | null>(null);
    const voiceStudioRef = ref<VoiceStudioHandle | null>(null);
    const batchOpen = ref(false);
    const batchRunning = ref(false);
    const active = ref(true);
    const autoSaveToGallery = ref(settingsRepository.get(AUTO_SAVE_TO_GALLERY_SETTING) ?? false);
    watch(autoSaveToGallery, value => settingsRepository.set(AUTO_SAVE_TO_GALLERY_SETTING, value));
    onDeactivated(() => { active.value = false; batchOpen.value = false; });
    onActivated(() => { active.value = true; });
    watch([() => route.query.taskCenter, inspector, active], async ([intent, panel, attached], _previous, cleanup) => {
        if (intent !== 'batch' || !panel || !attached) return;
        let current = true;
        cleanup(() => { current = false; });
        // Mount the deferred task tools before opening their modal.
        await panel.selectSection('delivery');
        if (!current) return;
        batchOpen.value = true;
        await router.replace({ path: route.path, query: { ...route.query, taskCenter: undefined }, hash: route.hash });
    }, { immediate: true, flush: 'post' });

    return { inspector, materialDrawer, voiceStudioRef, batchOpen, batchRunning, autoSaveToGallery };
}

type RenderControlInputs = Pick<UseDirectorEngineInput, 'pb' | 'sdSize' | 'drawEngine' | 'animaState' | 'livePrompt'>;

function usePromptRenderControls({ pb, sdSize, drawEngine, animaState, livePrompt }: RenderControlInputs,
    engine: ReturnType<typeof useDirectorEngine>, generationBusy: Readonly<Ref<boolean>>) {
    const { applyRecommendedSize, supportsDualCharacter, currentCapabilities, engineOnline, engineStatusText } = engine;
    // SD 直写 sdSize；Anima/Krea 2 通过底模的尺寸规则同步双引擎。
    const genBarSize = computed({
        get: () => drawEngine.value === 'sd'
            ? sdSize.value
            : `${animaState.value.width}x${animaState.value.height}`,
        set: (value: string) => {
            if (drawEngine.value === 'sd') { sdSize.value = value; pb.markParamTouched('size'); }
            else applyRecommendedSize(value);
        },
    });
    /** 画幅预设保留当前生效尺寸，供紧凑选择器显示。 */
    const animaBarSizes = computed<string[]>(() => {
        const activeModel = animaState.value.models.find(model => model.id === animaState.value.modelId);
        const sizes = activeModel?.sizes?.length ? [...activeModel.sizes] : ['832x1216', '1024x1024', '1216x832'];
        const current = `${animaState.value.width}x${animaState.value.height}`;
        if (!sizes.includes(current)) sizes.unshift(current);
        return sizes;
    });
    function resetSdParams() {
        if (pb.resetParamsToProfile()) {
            applyRecommendedSize(pb.lastRecommendedSize);
            pb.flash('已恢复这套底模的推荐参数');
        } else {
            pb.flash('当前底模没有对应的推荐参数档位，未能恢复');
        }
    }
    function engineTitle(engineName: DrawEngine) {
        if (generationBusy.value) return BUSY_HINT;
        if (engineName === 'sd') return '旧 SD 成片仅供查看';
        if (!pb.isPopular && pb.char === 'triad' && !supportsDualCharacter(engineName)) {
            return '当前引擎不支持旧双角色配置，请重新选择角色';
        }
        return undefined;
    }
    const generateBlockReason = computed(() => {
        if (drawEngine.value === 'sd') return '当前仅查看旧 SD 成片；新生成请切到 Anima 或 Krea 2';
        if (!livePrompt.value) return '先选择场景或填写故事';
        if (drawEngine.value === 'anima' && pb.castRequiresNoLora && !currentCapabilities.value.noLora)
            return '同框创作需要支持无角色 LoRA 的 Anima 底模';
        if (!engineOnline.value) return engineStatusText.value;
        if (pb.isUnbound && !currentCapabilities.value.noLora) return '当前底模不支持无角色创作，请主动选择支持无 LoRA 的底模';
        if (pb.subject.kind === 'popular' && !pb.castRequiresNoLora) {
            const state = animaState.value;
            const model = state.models.find(item => item.id === state.modelId);
            const issue = popularAnimaIssue(pb.subject.characterId, state, currentCapabilities.value.noLora, isNoLoraNativeAnimaModel(model));
            if (issue) return issue;
        }
        if (drawEngine.value === 'anima' && !pb.castRequiresNoLora && !pb.isPopular && !pb.isUnbound) {
            if (pb.char === 'triad' && !currentCapabilities.value.dualCharacter) return '当前模型不支持双角色，请选择单个角色';
            if (currentCapabilities.value.lora && currentCapabilities.value.characterIdentity && (animaState.value.characterLoraEnabled === false ? !currentCapabilities.value.noLora : !animaState.value.loraId))
                return animaState.value.characterLoraEnabled === false ? '当前底模不支持无角色 LoRA，请更换底模或启用角色 LoRA' : '缺少角色 LoRA，请准备角色包，或关闭角色 LoRA';
        }
        return '';
    });
    return { genBarSize, animaBarSizes, resetSdParams, engineTitle, generateBlockReason };
}

/** Owns workspace state and lifecycle; the view only binds presentation. */
export function usePromptWorkspace() {
    const router = useRouter();
    const route = useRoute();
    const pb = usePromptBuilderStore();
    const draftRecovery = usePromptDraftRecovery(pb);
    const sceneStore = useSceneStore();
    const sd = useLegacySdTasks();
    const { inspector, materialDrawer, voiceStudioRef, batchOpen, batchRunning, autoSaveToGallery } = usePromptWorkspaceUi(route);
    const currentCharacterId = computed(() => pb.subject.kind === 'popular' ? pb.subject.characterId : pb.char);
    const currentCharacterThemeStyle = useCharacterAtmosphere(() => currentCharacterId.value, () => sceneStore.drawingProfiles);

    // ── UI state ──────────────────────────────────────────────────────────────
    const sdSize = ref('832x1216');
    // Ephemeral success signal; restored/history images never acquire it.
    const resultRevealUrl = ref('');
    const inpaintPreparing = ref(false);
    const hiresPreparing = ref(false);
    const generationPreparing = ref(false);
    const compositionPreparing = ref(false), cancelCompositionPreparation = ref<(() => void) | null>(null);
    const restore = useResultRestoreOwner(route);
    const { getRestoreOwner } = restore;
    const DIRECTOR_MODE_KEY = 'aics_pb_director_mode';
    const storedDrawEngine = settingsRepository.get(DRAW_ENGINE_SETTING);
    const drawEngine = ref<DrawEngine>(storedDrawEngine === 'krea2' ? 'krea2' : 'anima');
    /**
     * 当前显示结果的冻结上下文（2026-09-06 体验报告 F3）。
     * Anima/Krea 由会话在提交时采样（state.resultContext）；SD 由 usePromptSdQueue
     * 在 runJob 成功时写入本 ref。跨页交接与入册一律读它，不读实时表单。
     */
    const resultContext = ref<AnimaResultContext | null>(null);
    function captureResultContext(): AnimaResultContext {
        return snapshotResultContext(pb, drawEngine.value === 'krea2' ? animaState.value.kreaStyleRecipeId : undefined);
    }
    const animaCastActive = computed(() => drawEngine.value === 'anima' && pb.castRequiresNoLora);
    const animaSession = useAnimaSession({
        getCharacter: () => animaCastActive.value ? 'none' : pb.char,
        isPopular: () => !animaCastActive.value && pb.isPopular,
        getPopularCharacterId: () => !animaCastActive.value && pb.subject.kind === 'popular' ? pb.subject.characterId : null,
        getFamily: () => drawEngine.value === 'krea2' ? 'krea2' : 'anima',
        getRequest: () => buildAnimaRequest(),
        getSubmitContext: captureResultContext,
        onResult: result => onAnimaResult(result),
        getRestoreOwner,
        restoreResult: owner => tempResultTools.restoreTempResult(owner),
        activateResult: family => engine.setDrawEngine(family, { restoreExistingResult: true, silent: true }),
        flash: message => pb.flash(message),
        preferredSize: () => pb.lastRecommendedSize,
    });
    const { state: animaState, patchState: patchAnimaState, modelId: animaModelId, refreshBackend: refreshAnimaBackend, syncCharacter: syncAnimaCharacter, applyModel, generate: generateAnima, cancel: cancelAnimaJob, clearResult: clearAnimaResult } = animaSession;
    const starterModel = settingsRepository.get(STARTER_MODEL_SETTING);
    if (starterModel && drawEngine.value === 'anima' && !readDrawingSettings('anima')) patchAnimaState({ modelId: starterModel });
    // Anima 会话先于引擎协调层创建：请求装配与结果协调经桥接函数转发到
    // useDirectorEngine（生成/结果事件均在 setup 完成后才触发，沿用提升函数模式）。
    function buildAnimaRequest() {
        return engine.buildAnimaRequest();
    }
    // Anima/Krea 结果编排（自动入册 vs 临时缓冲）已下沉 useTempResult.handleAnimaResult。
    async function onAnimaResult(result: AnimaResult) {
        resultRevealUrl.value = result.url;
        engine.onAnimaResult(result);
        await tempResultTools.handleAnimaResult(result);
    }
    // ── Prompt 组装（统一出口，消除视图三元分发）──────────────────────
    watch(animaCastActive, () => {
        syncAnimaCharacter();
        void refreshAnimaBackend();
    });
    const unified = useUnifiedPromptAssembly(pb, sd.checkpoint, drawEngine, animaModelId, computed(() => animaCastActive.value
        || !pb.isPopular && animaState.value.characterLoraEnabled === false ? '' : animaState.value.loraId), computed(() => animaState.value.kreaStyleRecipeId));
    const { currentTraits, modelProfile } = unified.studio;
    const livePrompt = unified.positivePrompt;
    const effectiveNegative = unified.negativePrompt;
    const previewPromptView = unified.previewPrompt;
    const modelProfileView = unified.modelProfile;
    // ── 反推服装顶替（2026-08-29）────────────────────────────────────────────
    const outfitOverridden = computed(() => Boolean(pb.outfitOverride?.tokens.length
        && (!pb.castRequiresNoLora || pb.outfitOverride.presetId)));
    // ── 引擎协调层（2026-08-28 编排下沉）──────────────────────────────────────
    const engine = useDirectorEngine({
        pb,
        sd,
        sdSize,
        drawEngine,
        animaState,
        patchAnimaState,
        refreshAnimaBackend,
        syncAnimaCharacter,
        applyModel,
        cancelAnimaJob,
        clearAnimaResult,
        livePrompt,
        effectiveNegative,
        modelProfileView,
        flash: message => pb.flash(message),
    });
    const { setDrawEngine, applyRecommendedSize, displayResultUrl, displayResultSeed, drawEngineLabel, generationStatusText, engineOnline, generationBusy: engineGenerationBusy, generationProgress, generationError, generationStopped, engineStatusText, recheckEngineConnection, generationPresetSummary, updateAnimaPromptState } = engine;
    const generationBusy = computed(() => engineGenerationBusy.value || generationPreparing.value || inpaintPreparing.value || hiresPreparing.value || compositionPreparing.value);
    const generationPresentation = useGenerationPresentation(engine, () => generationPreparing.value ? '正在准备绘图…' : inpaintPreparing.value ? '正在准备换装…' : hiresPreparing.value ? '正在准备放大原图…' : compositionPreparing.value ? '正在准备构图…' : '',
        () => Boolean(displayResultUrl.value && resultRevealUrl.value === displayResultUrl.value),
        () => { void animaSession.recover(); });
    const { genBarSize, animaBarSizes, resetSdParams, engineTitle, generateBlockReason } =
        usePromptRenderControls({ pb, sdSize, drawEngine, animaState, livePrompt }, engine, generationBusy);
    // ── 热门角色编排层（2026-08-28 编排下沉）──────────────────────────────────
    const materials = usePromptMaterials({
        getAnimaSettingsRevision: animaSession.getSettingsRevision,
        voiceStudioRef,
        pb,
        sd,
        drawEngine,
        setDrawEngine,
        applyRecommendedSize,
        generationBusy,
        animaState,
        patchAnimaState,
        refreshAnimaBackend,
        applyModel,
        sdSize,
        flash: message => pb.flash(message),
    });
    const { popularCategory, showAllBlueprints, refreshManagedRoute, popularBlueprintPool, blueprintCategories, resetBlueprintRotation, selectPopularSource, selectPopularCharacter, selectPopularOutfit, selectBlueprint, applyPreparedModel, syncManagedRoute, restorePopularDraft } = materials.popular;
    const { sceneLimit, sceneCollection, setDirectorMode, selectScene, currentBlueprintData, handleLoadBlueprint } = materials;
    // ── 出图对比（URL 克隆保活归 useCompareSnapshots）────────────────────────
    const compare = useCompareSnapshots<ResultSnapshot>({
        build: (url) => buildResultSnapshot(url),
    });
    const { prevResult, compareOpen } = compare;
    const compareSaving = ref<Record<CompareSide, boolean>>({ previous: false, current: false });
    /** 克隆 URL 前冻结当前成片元数据，异步期间的表单变化不影响快照。 */
    function buildResultSnapshot(sourceUrl: string): ResultSnapshot {
        return snapshotResult({
            animaState,
            drawEngine,
            displayResultSeed,
            pb,
            sdSize,
            sd,
            resultContext,
            livePrompt,
            negativePrompt: effectiveNegative,
            legacyResultFields: () => legacySdHistoryFields({
                params: pb.sdParams, model: pb.sdModelName || sd.checkpoint.value || '', profile: modelProfile.value?.id || '',
                size: sdSize.value, provider: sd.provider.value || 'webui', loras: sd.lastLoras.value,
            }),
            archivedHistoryId: displayedResultHistoryId.value,
        }, sourceUrl);
    }
    watch(displayResultUrl, (url, oldUrl) => {
        if (!url || url === oldUrl) return;
        compare.rotate(url);
    });
    // ── SD 出图任务执行 + 队列（已下沉 usePromptSdQueue）──────────────────────
    const { sdErrorReport, runJob, sdQueue, restoredCount } = usePromptSdQueue({
        pb,
        sd,
        setResultContext: (ctx) => { resultContext.value = ctx; },
        onGenerated: url => { resultRevealUrl.value = url; },
    });
    // ── 未入册成片临时缓冲（F2）+ 舞台↔作品册锚点 + 手动入册 ──────────────────
    const tempResultTools = useTempResult({
        onResultRetained: animaSession.acknowledgeResult,
        onResultDiscarded: animaSession.discardResult,
        pb,
        sd,
        drawEngine,
        animaState,
        patchAnimaState,
        displayResultUrl,
        displayResultSeed,
        generationBusy,
        livePrompt,
        negativePrompt: effectiveNegative,
        legacyResultFields: () => legacySdHistoryFields({
            params: pb.sdParams, model: pb.sdModelName || sd.checkpoint.value || '', profile: modelProfile.value?.id || '',
            size: sdSize.value, provider: sd.provider.value || 'webui', loras: sd.lastLoras.value,
        }),
        resultContext,
        autoSaveToGallery,
        setDrawEngine,
    });
    const { displayedResultHistoryId, resultArchived, savingResult, resultTemporary, saveCurrentResult, restoreTempResult, discardTemp } = tempResultTools;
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
            let saved = null;
            if (archive.kind === 'anima') {
                const input = captureAnimaArtworkInput(
                    { blob, metadata: archive.metadata },
                    archive.context,
                    { story: archive.story, scene: archive.scene },
                    archive.taskId,
                );
                try {
                    saved = await pb.commitHistoryEntry(input);
                } catch {
                    if (!archive.taskId) throw new Error('入册未成功');
                }
                if (!saved && archive.taskId) {
                    const fallbackInput = captureAnimaArtworkInput(
                        { blob, metadata: archive.metadata },
                        archive.context,
                        { story: archive.story, scene: archive.scene },
                        undefined,
                    );
                    saved = await pb.commitHistoryEntry(fallbackInput);
                }
            } else {
                try {
                    saved = await pb.commitHistoryEntry({ ...archive.input, blob });
                } catch {
                    if (!archive.input.taskId) throw new Error('入册未成功');
                }
                if (!saved && archive.input.taskId) {
                    saved = await pb.commitHistoryEntry({ ...archive.input, taskId: undefined, blob });
                }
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
    const { capturedScene, capturingScene, captureScene, closeSceneCapture } = useGeneratedSceneCapture({
        engine: drawEngine, url: displayResultUrl, busy: generationBusy, anima: animaState,
        sdContext: resultContext, sdPrompt: sd.resultPrompt, flash: message => pb.flash(message),
    });
    // ── 出视频 / 分镜短片（编排已下沉 usePromptVideoBridge）──────────────────
    const { goToVideo: goVideoBridge, shotsPending, transferBusy, refreshShotsPending, addToShots, goToShots: goShotsNav, handleHistoryToShots, handleHistoryToShotsBatch } = usePromptVideoBridge({
        getRestoreOwner,
        displayResultUrl,
        drawEngine,
        livePrompt,
        sdResultPrompt: sd.resultPrompt,
        animaState,
        story: () => pb.story,
        sceneId: () => pb.sceneId,
        subject: () => pb.subject,
        resultContext: () => drawEngine.value !== 'sd' ? (animaState.value.resultContext ?? null) : resultContext.value,
        flash: message => pb.flash(message),
    });
    async function goToVideo() { await goVideoBridge(path => router.push(path)); }
    async function goToShots() { await goShotsNav(path => router.push(path)); }
    function saveResult() { return saveCurrentResult(); }
    // ── Anima 智能局部换装（编排已下沉 useAnimaInpaint）───────────────────────
    const inpaintPopularTokens = computed(() => {
        const subject = pb.subject;
        if (subject.kind !== 'popular') return [];
        const match = sceneStore.popularCharacters.find(c => c.id === subject.characterId);
        if (!match) return [];
        return [...(match.exactTokens ?? []), ...(match.identityTokens ?? [])];
    });
    const inpaint = useAnimaInpaint({
        pb,
        drawEngine,
        animaState,
        generateAnima,
        captureAnimaSubmission: animaSession.captureSubmission,
        preparing: inpaintPreparing,
        isPopular: computed(() => pb.isPopular),
        popularIdentityTokens: inpaintPopularTokens,
    });
    const { inpaintOpen, inpaintOriginalUrl, inpaintCompareActive, cancelInpaintPreparation, clearInpaintOriginal } = inpaint;
    const {
        handleInterrogateResult, handleInterrogateError, copyPrompt, cancelGeneration,
        onArtistLimitReached, queuePausedReason, retryAnima, hasStashedResult,
        onRestoreStashed, onClearResult, reuseLastSeed, callGenerate, upscaleCurrentResult,
    } = usePromptWorkspaceActions({
        pb, route, restore, drawEngine, animaSession, engine, livePrompt, previewPromptView,
        generationBusy, resultRevealUrl, generationPreparing, hiresPreparing, compositionPreparing, cancelCompositionPreparation,
        cancelInpaintPreparation, clearInpaintOriginal, discardTemp,
        sdQueue, sdErrorReport, restoredCount,
    });
    const drawingNavigation = useDrawingNavigation();
    const nativeHistoryRecipe = ref<ArtworkRecord | null>(null);
    const historyReuse = usePromptHistoryReuse({
        pb, animaState, patchAnimaState: animaSession.restoreSettings,
        clearAnimaResult, refreshAnimaBackend, setDrawEngine, resetBlueprintRotation, sdSize, drawEngine, generationBusy,
        onApplied: (record, selection) => {
            setDirectorMode('pro');
            if (selection !== 'full' || record.engine !== 'moss-image') return;
            nativeHistoryRecipe.value = record;
            if (drawingNavigation.mode.value === 'moss') return;
            if (!draftRecovery.initialized && route.query.regen === String(record.id)) {
                // Cold history links must survive the model switch so initialization can replay the same recipe.
                void router.replace({ path: route.path, query: { ...route.query, engine: 'moss' }, hash: route.hash });
            } else void drawingNavigation.selectEngine('moss');
        },
    });
    const { applyHistory, resumeHistory, duplicateHistory, deleteHistory, reuseSuccessfulRecipe } = historyReuse;
    watch(() => route.fullPath, () => historyReuse.cancelReuse());
    // ── 深链参数应用（已下沉 usePromptDeepLink）───────────────────────────────
    const { applyDeepLink, deepLinkNeeded, deepLinkError, retryingDeepLink, retryDeepLink, hasFailedDeepLink } = usePromptDeepLink({
        pb, route, getSettingsRevision: animaSession.getSettingsRevision,
        draftRecovery,
        generationBusy,
        sdSize: computed({ get: () => sdSize.value, set: applyRecommendedSize }),
        showAllBlueprints,
        selectPopularSource,
        selectBlueprint,
        selectScene,
        applyHistory,
    });
    // 组件复用 / 后退恢复（bfcache）时 onMounted 不重跑：按「状态与 URL 不一致」重放深链。
    watch(() => route.query, async (q) => {
        if (route.path !== '/prompt-builder' || !deepLinkNeeded(q)) return;
        if (await applyDeepLink(q) && !generationBusy.value) void refreshManagedRoute();
    });
    const {
        compositionBindings, materialBindings, renderBindings, styleBindings,
        healthBindings, deliveryBindings, dialogBindings,
    } = createPromptWorkspaceBindings({
        pb, sceneStore, sd, drawEngine, currentCharacterId, animaSession, engine,
        generationBusy, generationPresentation, unified, materials, sdQueue, runJob,
        inpaint, compare, compareSaving, saveCompareSnapshot, applyCompareSeed, displayedResultHistoryId, inpaintPreparing, compositionPreparing,
        cancelCompositionPreparation, voiceStudioRef, autoSaveToGallery, batchRunning, batchOpen,
        engineTitle, resetSdParams, reuseSuccessfulRecipe, reuseLastSeed, retryAnima,
        onArtistLimitReached, copyPrompt, queuePausedReason,
        retryInitialization: () => retryInitialization(),
    });
    const retryInitialization = usePromptLifecycle({
        draftRecovery, getRestoreOwner,
        router, generationBusy, applyPreparedModel, refreshShotsPending, refreshAnimaBackend, drawEngine, sd, DIRECTOR_MODE_KEY,
        pb, sceneCollection, applyDeepLink, hasFailedDeepLink, route, displayResultUrl, restoreTempResult, sdSize,
        refreshManagedRoute, restorePopularDraft,
        engineOnline, livePrompt, callGenerate, effectiveNegative,
        updateAnimaPromptState, syncManagedRoute, popularBlueprintPool, blueprintCategories,
        popularCategory, syncAnimaCharacter, sceneLimit, applyRecommendedSize, animaSession,
    });
    /** Fill the current canvas through its normal scene/subject actions; never
     * change the route, submit generation, or copy another engine's settings. */
    async function applyDockRecipe(selection: StudioDockRecipe, signal: AbortSignal, owns: () => boolean) {
        const readDraft = () => JSON.stringify({ ...pb.snapshotDraft(), updatedAt: undefined })
        const before = readDraft(), settingsRevision = animaSession.getSettingsRevision()
        const repository = artworkRepository
        const current = () => owns() && !signal.aborted && !generationBusy.value && repository === artworkRepository
            && before === readDraft() && settingsRevision === animaSession.getSettingsRevision()
        const check = () => {
            if (!current()) throw new Error('读取期间画布已变化，原编辑未被替换。')
        }
        check()
        const artwork = selection.kind === 'artwork' ? await repository.readArtwork(selection.artworkId, signal) : null
        check()
        if (selection.kind === 'artwork' && !artwork) throw new Error('这件作品已不在作品册。')
        const identity = selection.kind === 'blueprint' ? { ...selection, kind: 'popular' as const }
            : artwork ? dockArtworkIdentity(artwork) : null
        if (identity?.kind === 'popular' || selection.kind === 'blueprint') {
            const source = selection.kind === 'blueprint' ? selection : identity
            if (!source || !('characterId' in source)) return false
            if (source.blueprintId) await pb.loadPopularCharacter(source.characterId)
            else await pb.loadPopularCatalog()
            check()
            const character = pb.popularCharacters.find(item => item.id === source.characterId)
            const outfit = character?.outfits.find(item => item.id === source.outfitId)
            const blueprint = source.blueprintId ? pb.sceneBlueprints.find(scene => scene.id === source.blueprintId && scene.characterId === source.characterId) : null
            if (!character || !outfit || source.blueprintId && !blueprint) throw new Error('原角色、服装或场景已变更，当前画布未修改。')
            selectPopularSource('popular')
            pb.setPopularSubject(character.id, outfit.id, blueprint?.id ?? null, { outfitExplicit: true })
            if (blueprint) {
                selectBlueprint(blueprint)
                // Original artworks may document a deliberate outfit override.
                if (artwork && blueprint.outfitId && blueprint.outfitId !== outfit.id)
                    pb.setPopularSubject(character.id, outfit.id, blueprint.id, { outfitExplicit: true })
            } else pb.clearRandomVariation()
        } else {
            const sceneId = selection.kind === 'scene' ? selection.sceneId : artwork?.scene
            const scene = typeof sceneId === 'string' ? pb.scenes.find(item => item.id === sceneId) : undefined
            if (selection.kind === 'scene' && !scene) throw new Error('场景已不在画室目录，当前画布未修改。')
            const studioChar = identity?.kind === 'studio' ? identity.character : undefined
            if (!scene && !studioChar && !artwork?.story && !artwork?.visualDescription && !artwork?.prompt)
                throw new Error('原作品未记录可复用的角色或场景配方。')
            if (pb.isPopular || pb.isUnbound) selectPopularSource('studio')
            if (studioChar) pb.setChar(studioChar)
            if (scene) selectScene(scene)
            else pb.clearScene()
        }
        if (artwork) {
            if (typeof artwork.story === 'string' && artwork.story.trim()) pb.setStory(artwork.story)
            if (typeof artwork.visualDescription === 'string' && artwork.visualDescription.trim()) pb.visualDescription = artwork.visualDescription
            else if (!artwork.story && pb.isUnbound && typeof artwork.prompt === 'string') pb.visualDescription = artwork.prompt
        }
        syncManagedRoute()
        return true
    }
    return {
        capturedScene, capturingScene, captureScene, closeSceneCapture, historyReuse, deepLinkError, retryingDeepLink, retryDeepLink,
        pb, displayResultUrl, resultRevealUrl, currentCharacterThemeStyle, sd,
        animaSession, setDirectorMode, engineOnline, engineStatusText,
        recheckEngineConnection, drawEngineLabel, currentBlueprintData, handleLoadBlueprint, route, currentTraits,
        selectPopularSource, selectPopularCharacter, selectPopularOutfit, resumeHistory, duplicateHistory, deleteHistory,
        handleHistoryToShots, handleHistoryToShotsBatch, generationBusy, generationError, generationStopped, generationStatusText,
        generationProgress, generationPresentation, animaState, drawEngine, inpaintOriginalUrl, inpaintCompareActive,
        shotsPending, transferBusy, prevResult, resultArchived, savingResult, resultTemporary, hasStashedResult,
        callGenerate, inpaintOpen, inspector, materialDrawer, upscaleCurrentResult, goToVideo,
        addToShots, goToShots, saveResult, compareOpen, onClearResult, onRestoreStashed,
        handleInterrogateResult, handleInterrogateError, genBarSize, animaBarSizes, generationPresetSummary, generateBlockReason,
        cancelGeneration, outfitOverridden, sdQueue,
        materialBindings, renderBindings, styleBindings, healthBindings, deliveryBindings, dialogBindings, compositionBindings, mossPlan: unified.mossPlan,
        nativeHistoryRecipe, applyDockRecipe, draftReady: computed(() => draftRecovery.initialized),
        recipePreviewContext: { engine: drawEngine, kreaStyleRecipeId: () => animaState.value.kreaStyleRecipeId, animaRequest: () => engine.buildAnimaRequest(true) },
    };
}
