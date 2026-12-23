import { usePromptDraftRecovery } from './usePromptDraftRecovery'
import { usePromptWorkspaceUi } from './usePromptWorkspaceUi'
import { usePromptRenderControls } from './usePromptRenderControls'
import { usePromptSubmission } from './usePromptSubmission'
import { usePromptResults } from './usePromptResults'
import { onRuntimeChange } from '@/platform/desktop/connection'
import {
  useGeneratedSceneCapture, usePromptVideoBridge,
} from './usePromptResultActions';
import {
    createPromptWorkspaceBindings,
    useDrawingNavigation,
    useGenerationPresentation,
} from './promptPanelBindings';
import { usePromptWorkspaceActions, useResultRestoreOwner } from './usePromptWorkspaceActions';

import { useAnimaInpaint } from '@/composables/generation/useAnimaInpaint';
import { useLegacySdTasks } from '@/composables/generation/useLegacySdTasks';
import { usePromptDeepLink } from '@/composables/prompt/usePromptDeepLink';
import { usePromptSdQueue } from '@/composables/prompt/usePromptSdQueue';
import { legacySdHistoryFields } from '@/application/artwork/taskResultHistory';


import { usePromptLifecycle, usePromptMaterials } from './usePromptLifecycle';
import { promptWorkspaceEntry } from './promptWorkspaceEntry';
import { usePromptHistoryReuse } from './usePromptHistoryApply';
import type { ArtworkRecord } from '@/types/artwork';
import { useDirectorEngine } from '@/composables/scene/useDirectorEngine';
import { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly';
import { usePromptBuilderStore } from '@/stores/promptBuilderStore';
import { useSceneStore } from '@/stores/sceneStore';
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { useCharacterAtmosphere } from '@/composables/useCharacterAtmosphere';
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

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
    const { drawEngine, resultContext, animaCastActive, animaSession } = usePromptSubmission(pb, {
        getRequest: () => engine.buildAnimaRequest(),
        getRestoreOwner,
        restoreResult: owner => tempResultTools.restoreTempResult(owner),
        activateResult: family => engine.setDrawEngine(family, { restoreExistingResult: true, silent: true }),
        async onResult(result) {
            resultRevealUrl.value = result.url
            engine.onAnimaResult(result)
            await tempResultTools.handleAnimaResult(result)
        },
    })
    const { state: animaState, patchState: patchAnimaState, modelId: animaModelId, refreshBackend: refreshAnimaBackend, syncCharacter: syncAnimaCharacter, applyModel, generate: generateAnima, cancel: cancelAnimaJob, clearResult: clearAnimaResult } = animaSession;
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
    const generationPresentation = useGenerationPresentation(engine, () => generationPreparing.value ? tComposablesPrompt('pwPrepDrawing') : inpaintPreparing.value ? tComposablesPrompt('pwPrepOutfit') : hiresPreparing.value ? tComposablesPrompt('pwPrepUpscale') : compositionPreparing.value ? tComposablesPrompt('pwPrepComposition') : '',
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
    // ── SD 出图任务执行 + 队列（已下沉 usePromptSdQueue）──────────────────────
    const { sdErrorReport, runJob, sdQueue, restoredCount } = usePromptSdQueue({
        pb,
        sd,
        setResultContext: (ctx) => { resultContext.value = ctx; },
        onGenerated: url => { resultRevealUrl.value = url; },
    });
    // ── 未入册成片临时缓冲（F2）+ 舞台↔作品册锚点 + 手动入册 ──────────────────
    const { compare, tempResultTools, compareSaving, saveCompareSnapshot, applyCompareSeed } = usePromptResults({
        sdSize,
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
    const { prevResult, compareOpen } = compare;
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
        subscribeRuntime: onRuntimeChange,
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
        captureInterrogateTarget, handleInterrogateError, copyPrompt, cancelGeneration,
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
    const { applyDeepLink, deepLinkNeeded, deepLinkError, retryingDeepLink, retryDeepLink, hasFailedDeepLink, isSceneLink, isAppliedSceneLink, confirmAppliedSceneLink } = usePromptDeepLink({
        pb, route, router, getSettingsRevision: animaSession.getSettingsRevision,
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
    watch(() => promptWorkspaceEntry(route.path, route.query), async (entry, _previous, cleanup) => {
        const q = route.query, sceneLink = isSceneLink(q);
        // Cold scene imports are owned by initialization, not by this cached visit.
        if (route.path !== '/prompt-builder' || sceneLink && !draftRecovery.initialized || !deepLinkNeeded(q)) return;
        let active = true;
        cleanup(() => { active = false; });
        const current = () => active && promptWorkspaceEntry(route.path, route.query) === entry;
        const applied = await applyDeepLink(q, current);
        if (!current() || generationBusy.value) return;
        if (applied) void refreshManagedRoute();
        if (sceneLink && !hasFailedDeepLink(q)) await completeSceneLink(q, current, applied);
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
    const { retryInitialization, completeSceneLink } = usePromptLifecycle({
        draftRecovery, getRestoreOwner,
        router, generationBusy, applyPreparedModel, refreshShotsPending, refreshAnimaBackend, drawEngine, sd,
        pb, sceneCollection, applyDeepLink, hasFailedDeepLink, isSceneLink, isAppliedSceneLink, confirmAppliedSceneLink, route, displayResultUrl, restoreTempResult, sdSize,
        refreshManagedRoute, restorePopularDraft,
        engineOnline, livePrompt, callGenerate, effectiveNegative,
        updateAnimaPromptState, syncManagedRoute, popularBlueprintPool, blueprintCategories,
        popularCategory, syncAnimaCharacter, sceneLimit, applyRecommendedSize, animaSession,
    });
    return {
        capturedScene, capturingScene, captureScene, closeSceneCapture, historyReuse, deepLinkError, retryingDeepLink, retryDeepLink,
        pb, displayResultUrl, resultRevealUrl, currentCharacterThemeStyle, sd,
        animaSession, setDirectorMode, engineOnline, engineStatusText,
        recheckEngineConnection, drawEngineLabel, currentBlueprintData, handleLoadBlueprint, route, currentTraits,
        selectPopularSource, selectPopularCharacter, selectPopularOutfit, resumeHistory, duplicateHistory, deleteHistory,
        handleHistoryToShots, handleHistoryToShotsBatch, generationBusy, generationError, generationStopped, generationStatusText,
        generationProgress, generationPresentation, animaState, drawEngine, inpaintOriginalUrl, inpaintCompareActive,
        shotsPending, transferBusy, prevResult, resultArchived, savingResult, resultTemporary, hasStashedResult,
        getRestoreOwner, displayedResultHistoryId,
        callGenerate, inpaintOpen, inspector, materialDrawer, upscaleCurrentResult, goToVideo,
        addToShots, goToShots, saveResult, compareOpen, onClearResult, onRestoreStashed,
        captureInterrogateTarget, handleInterrogateError, genBarSize, animaBarSizes, generationPresetSummary, generateBlockReason,
        cancelGeneration, outfitOverridden, sdQueue,
        materialBindings, renderBindings, styleBindings, healthBindings, deliveryBindings, dialogBindings, compositionBindings, mossPlan: unified.mossPlan,
        nativeHistoryRecipe, draftReady: computed(() => draftRecovery.initialized),
        recipePreviewContext: { engine: drawEngine, kreaStyleRecipeId: () => animaState.value.kreaStyleRecipeId, animaRequest: () => engine.buildAnimaRequest(true) },
    };
}
