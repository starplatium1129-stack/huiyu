import { directorPreferences } from '@/storage/directorPreferences'
import { computed, getCurrentInstance, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { applyGeneratedSceneSettings, useDirectorDerived } from '@/composables/scene/directorScenes';
import { useDirectorPopular, type UseDirectorPopularInput } from '@/composables/scene/useDirectorPopular';
import type { useDirectorEngine } from '@/composables/scene/useDirectorEngine';
import type { useAnimaSession } from '@/composables/generation/useAnimaSession';
import type { ResultRestoreOwner } from '@/composables/generation/animaSessionContract';
import type { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly';
import type { Scene } from '@/stores/promptBuilderStore';
import { kreaStyleFields, kreaStylesFromState } from '@/utils/kreaStyleSelection';
import { readHiddenScenes, recordSceneUsage, rememberRecent } from '@/utils/sceneUX';
import type { usePromptDeepLink } from './usePromptDeepLink';
import { promptWorkspaceEntry } from './promptWorkspaceEntry';
import type { PromptDraftRecovery } from './usePromptDraftRecovery';
import type { useTempResult } from './useTempResult';
import type { usePromptVideoBridge } from './usePromptResultActions';
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type SceneCollection = 'core' | 'curated' | 'all';
export type VoiceStudioHandle = { setSuggestedCaption?: (caption: string) => void };

interface PromptMaterialsInput extends UseDirectorPopularInput {
    voiceStudioRef: Ref<VoiceStudioHandle | null>;
    getAnimaSettingsRevision?: () => number;
}

/** Owns material browsing and selection; scene/character business state stays in the store. */
export function usePromptMaterials(input: PromptMaterialsInput) {
    const { pb, sdSize, drawEngine, setDrawEngine, applyRecommendedSize, patchAnimaState, refreshAnimaBackend, voiceStudioRef, animaState, generationBusy } = input;
    const sceneLimit = ref(20);
    const sceneCollection = ref<SceneCollection>('core');
    const hiddenSceneIds = ref(readHiddenScenes());
    const derived = useDirectorDerived({ pb, hiddenSceneIds, sceneCollection, sceneLimit, sdSize });
    const popular = useDirectorPopular(input);

    function setDirectorMode(mode: 'basic' | 'pro') {
        pb.directorMode = mode;
        sceneCollection.value = mode === 'basic' ? 'core' : 'all';
        sceneLimit.value = 20;
        popular.syncManagedRoute();
    }
    function setSceneCollection(collection: SceneCollection) {
        if (collection === 'all' && pb.directorMode === 'basic') {
            setDirectorMode('pro');
            return;
        }
        sceneCollection.value = collection;
        sceneLimit.value = 20;
    }
    function selectScene(scene: Scene) {
        if (generationBusy.value) { pb.flash(tComposablesPrompt('plBusyScene')); return; }
        // Refresh the studio model whitelist immediately when leaving a popular character.
        if (pb.isPopular) void refreshAnimaBackend();
        pb.loadScene(scene);
        pb.applyModelProfile(pb.sdModelName, { applySize: false });
        applyRecommendedSize(pb.lastRecommendedSize);
        patchAnimaState({ styleLoraId: '' });
        voiceStudioRef.value?.setSuggestedCaption?.(scene.story ?? '');
        rememberRecent(scene);
        recordSceneUsage(scene);
        sceneLimit.value = 20;
        popular.syncManagedRoute();
        if (scene.generatedRecipe) {
            try { pb.flash(tComposablesPrompt('plLoadedGenScene', { summary: applyGeneratedSceneSettings(scene.generatedRecipe, input).join(tComposablesPrompt('pwaClauseJoiner')) }), 9000); }
            catch (error) { pb.flash(error instanceof Error ? error.message : tComposablesPrompt('plGenRecipeLoadFailed'), 9000, 'warning'); }
        }
    }
    const currentBlueprintData = computed(() => ({
        ...pb.snapshotDraft(),
        drawEngine: drawEngine.value,
        size: drawEngine.value === 'sd' ? sdSize.value : `${animaState.value.width}x${animaState.value.height}`,
        anima: {
            modelId: animaState.value.modelId, loraId: animaState.value.loraId, characterLoraEnabled: animaState.value.characterLoraEnabled,
            loraStrength: animaState.value.loraStrength, styleLoraId: '', ...kreaStyleFields(kreaStylesFromState(animaState.value)),
            kreaStyleRecipeId: animaState.value.kreaStyleRecipeId,
            width: animaState.value.width, height: animaState.value.height,
            steps: animaState.value.steps, cfg: animaState.value.cfg,
            sampler: animaState.value.sampler, scheduler: animaState.value.scheduler,
            seed: animaState.value.seed, hiresFix: animaState.value.hiresFix,
            hiresScale: animaState.value.hiresScale, hiresDenoise: animaState.value.hiresDenoise,
            hiresUpscaler: animaState.value.hiresUpscaler, hiresSteps: animaState.value.hiresSteps, hiresCfg: animaState.value.hiresCfg,
            teaCache: animaState.value.teaCache, teaCacheThresh: animaState.value.teaCacheThresh,
        },
    }));
    let blueprintRevision = 0, blueprintActive = true;
    const stopBlueprint = () => { blueprintActive = false; blueprintRevision++; };
    if (getCurrentInstance()) {
        onActivated(() => { blueprintActive = true; });
        onDeactivated(stopBlueprint);
    }
    onScopeDispose(stopBlueprint);
    async function handleLoadBlueprint(data: Record<string, unknown>, signal?: AbortSignal) {
        const revision = ++blueprintRevision;
        const current = () => blueprintActive && revision === blueprintRevision && !signal?.aborted && !generationBusy.value;
        if (!blueprintActive || signal?.aborted) return;
        if (generationBusy.value) { pb.flash(tComposablesPrompt('plBusyBlueprint')); return; }
        try {
            const { loadBlueprint, parsePromptBuilderDraft } = await import('./promptBlueprintActions');
            const draft = parsePromptBuilderDraft({ ...data, updatedAt: data.updatedAt ?? data.exportedAt ?? Date.now() });
            if (draft?.subject === 'popular' && draft.characterId) {
                if (draft.blueprintId) await pb.loadPopularCharacter(draft.characterId);
                else await pb.loadPopularCatalog();
            }
            if (!current()) return;
            const result = await loadBlueprint(data, {
                pb, selectScene, setDrawEngine, sdSize, setDirectorMode, isCurrent: current, getDrawEngine: () => drawEngine.value, getAnimaSettingsRevision: input.getAnimaSettingsRevision,
                selectPopularSource: popular.selectPopularSource, selectBlueprint: popular.selectBlueprint,
                applyRecommendedSize, refreshAnimaBackend, animaState, patchAnimaState,
            });
            if (!current()) return;
            pb.flash(result.applied
                ? `${result.message}${result.warnings.length ? `（${result.warnings.join('；')}）` : ''}`
                : tComposablesPrompt('plBlueprintNotLoaded', { message: result.message }));
        } catch { if (current()) pb.flash(tComposablesPrompt('plBlueprintInterrupted')); }
    }

    return {
        derived, popular, sceneLimit, sceneCollection,
        setDirectorMode, setSceneCollection, selectScene, currentBlueprintData, handleLoadBlueprint,
    };
}

interface PromptLifecycleDeps extends
    Pick<UseDirectorPopularInput, 'generationBusy' | 'pb' | 'drawEngine' | 'sdSize' | 'refreshAnimaBackend' | 'applyRecommendedSize'>,
    Pick<ReturnType<typeof useDirectorPopular>, 'applyPreparedModel' | 'refreshManagedRoute' | 'restorePopularDraft' | 'syncManagedRoute' | 'popularBlueprintPool' | 'blueprintCategories' | 'popularCategory'>,
    Pick<ReturnType<typeof useDirectorEngine>, 'displayResultUrl' | 'engineOnline' | 'updateAnimaPromptState'>,
    Pick<ReturnType<typeof usePromptMaterials>, 'sceneCollection' | 'sceneLimit'>,
    Pick<ReturnType<typeof usePromptDeepLink>, 'applyDeepLink' | 'hasFailedDeepLink' | 'isSceneLink' | 'isAppliedSceneLink' | 'confirmAppliedSceneLink'>,
    Pick<ReturnType<typeof useTempResult>, 'restoreTempResult'>,
    Pick<ReturnType<typeof usePromptVideoBridge>, 'refreshShotsPending'> {
    route: RouteLocationNormalizedLoaded;
    draftRecovery: PromptDraftRecovery;
    router: Router;
    syncAnimaCharacter: ReturnType<typeof useAnimaSession>['syncCharacter'];
    animaSession: Pick<ReturnType<typeof useAnimaSession>, 'hadSavedSettings' | 'modelId' | 'getSettingsRevision' | 'startStatusPolling' | 'stopStatusPolling' | 'pauseStatusPolling' | 'restorePending' | 'recover'>;
    livePrompt: ReturnType<typeof useUnifiedPromptAssembly>['positivePrompt'];
    effectiveNegative: ReturnType<typeof useUnifiedPromptAssembly>['negativePrompt'];
    callGenerate: () => Promise<void>;
    getRestoreOwner: () => ResultRestoreOwner;
}

/** Installed once by the workspace owner, independent of how its view exposes panels. */
export function usePromptLifecycle({ draftRecovery, router, generationBusy, applyPreparedModel, refreshShotsPending, refreshAnimaBackend, drawEngine, pb, sceneCollection, applyDeepLink, hasFailedDeepLink, isSceneLink, isAppliedSceneLink, confirmAppliedSceneLink, route, displayResultUrl, restoreTempResult, sdSize, refreshManagedRoute, restorePopularDraft, engineOnline, livePrompt, callGenerate, effectiveNegative, updateAnimaPromptState, syncManagedRoute, popularBlueprintPool, blueprintCategories, popularCategory, syncAnimaCharacter, sceneLimit, applyRecommendedSize, animaSession, getRestoreOwner }: PromptLifecycleDeps) {
    // A newer visit owns setup; KeepAlive deactivation only retains jobs already started.
    let disposed = false;
    let viewActive = true;
    let consumedPreparedQuery: unknown;
    let initializationRequest = 0;
    let preparedTarget: { entry: string } | null = null;
    // Task-center navigation only reveals UI; consuming it must not restart setup.
    const entryKey = () => promptWorkspaceEntry(route.path, route.query);
    async function applyPreparedLink() {
        const q = route.query, request = initializationRequest;
        if (route.path !== '/prompt-builder' || q.engine === 'moss' || q.engine === 'qwen' || typeof q.preparedModel !== 'string' || q === consumedPreparedQuery) return;
        consumedPreparedQuery = q;
        const modelId = q.preparedModel, entry = entryKey();
        const current = () => !disposed && viewActive && request === initializationRequest && entryKey() === entry;
        if (generationBusy.value || ['remix', 'regen', 'variant'].some(key => typeof q[key] === 'string')) {
            consumedPreparedQuery = undefined;
            return;
        }
        if (!await applyPreparedModel(modelId, current, q.firstDraw === '1') || !current()) {
            if (consumedPreparedQuery === q) consumedPreparedQuery = undefined;
            return;
        }
        const query = { ...route.query }; delete query.preparedModel;
        const target = router.resolve({ path: route.path, query, hash: route.hash });
        const targetEntry = promptWorkspaceEntry(target.path, target.query);
        const prepared = { entry: targetEntry };
        preparedTarget = prepared;
        try { await router.replace(target.fullPath); }
        finally { if (preparedTarget === prepared) preparedTarget = null; }
    }
    watch(entryKey, entry => {
        // Consuming preparedModel is this visit's own navigation, not a replacement entry.
        if (preparedTarget?.entry === entry) return;
        initializationRequest++;
        if (!viewActive || route.path !== '/prompt-builder') return;
        if (draftRecovery.initialized) void applyPreparedLink();
        else void initializeWorkspace();
    }, { flush: 'sync' });
    function saveWorkspaceDraft() {
        // Backend defaults may arrive before the saved inputs have been adopted.
        if (!draftRecovery.initialized) return;
        if (drawEngine.value === 'sd') pb.sdParams.size = sdSize.value;
        pb.saveDraft?.();
    }
    onBeforeUnmount(() => { disposed = true; viewActive = false; initializationRequest++; });
    onDeactivated(() => { viewActive = false; initializationRequest++; consumedPreparedQuery = undefined; animaSession.pauseStatusPolling(); });
    async function loadWorkspaceData() {
        try { await pb.loadData(); return true; }
        catch (error) { console.warn('读取创作资料失败', error); return false; }
    }
    async function loadOptionalBlueprints() {
        if (pb.subject.kind !== 'popular') return true;
        // The scene panel owns the error and retry. Suggestions must not leave
        // an adopted draft permanently outside the autosave lifecycle.
        try { await pb.loadPopularCharacter(pb.subject.characterId); return pb.popularBlueprintReady; }
        catch { return false; }
    }
    async function resumeWorkspace() {
        const request = initializationRequest;
        const current = () => !disposed && viewActive && request === initializationRequest;
        if (!pb.dataReady) {
            if (!await loadWorkspaceData()) return;
            if (!current()) return;
            await loadOptionalBlueprints();
            if (!current()) return;
        }
        if (draftRecovery.initialized) await applyPreparedLink();
        if (!current()) return;
        if (drawEngine.value !== 'sd') {
            animaSession.startStatusPolling();
            await refreshAnimaBackend();
        }
    }
    async function retryInitialization() {
        if (disposed || !viewActive || route.path !== '/prompt-builder') return;
        // A recovered workspace retains its current inputs; a cold failure still
        // needs the ordinary draft/deep-link restoration after data becomes ready.
        if (draftRecovery.initialized) await resumeWorkspace();
        else await initializeWorkspace(false);
    }
    onActivated(async () => {
        if (viewActive || disposed) return;
        viewActive = true;
        await retryInitialization();
    });
    async function runLinkedDrawing(query: Record<string, unknown>, current: () => boolean) {
        const quick = query.quick === '1';
        if (typeof query.companionDraft === 'string' || !quick && query.generate !== '1') return;
        if (drawEngine.value === 'sd') { pb.flash(tComposablesPrompt('plViewingLegacySd')); return; }
        await nextTick();
        if (!current() || generationBusy.value) return;
        if (!engineOnline.value) {
            const model = drawEngine.value === 'anima' ? 'Anima' : 'Krea 2';
            pb.flash(quick ? tComposablesPrompt('plQuickOffline', { model }) : tComposablesPrompt('plModelOfflineReady', { model }));
        } else if (livePrompt.value) {
            pb.flash(quick ? tComposablesPrompt('plQuickStarting') : tComposablesPrompt('plAdjustedStarting'));
            await callGenerate();
        }
    }
    async function completeSceneLink(query: Record<string, unknown>, current: () => boolean, applied: boolean, editedWhileLoading = false) {
        if (!current() || isAppliedSceneLink(query)) return;
        const auto = query.quick === '1' || query.generate === '1';
        const inputs = () => JSON.stringify([livePrompt.value, effectiveNegative.value, drawEngine.value, sdSize.value, animaSession.getSettingsRevision()]);
        const originalInputs = auto ? inputs() : '';
        const confirmed = applied && await confirmAppliedSceneLink(query, current);
        if (!current() || !auto) return;
        if (!confirmed || editedWhileLoading || generationBusy.value || inputs() !== originalInputs) {
            if (!generationBusy.value && (confirmed || !isAppliedSceneLink(query))) pb.flash(applied
                ? tComposablesPrompt('plAutoGenSkippedChanged')
                : tComposablesPrompt('plAutoGenSkippedMissing'));
            return;
        }
        await runLinkedDrawing(query, () => current() && inputs() === originalInputs);
    }
    // ── Lifecycle ─────────────────────────────────────────────────────────────
    async function initializeWorkspace(restoreMode = true) {
        if (disposed || !viewActive || route.path !== '/prompt-builder') return;
        const request = ++initializationRequest;
        const restoreOwner = getRestoreOwner();
        const query = Object.fromEntries(Object.entries(route.query).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]));
        const current = () => !disposed && viewActive && request === initializationRequest && route.path === '/prompt-builder';
        void refreshShotsPending();
        const initialBackend = refreshAnimaBackend();
        // Anima 后端只在引擎激活时轮询：SD 引擎下每 15s 打一次 /api/creative/status
        // 会让网关反复探测 ComfyUI（2.5s 超时 + 磁盘资源检查），纯属浪费。
        if (drawEngine.value !== 'sd')
            animaSession.startStatusPolling();
        const savedMode = directorPreferences.mode();
        if (restoreMode && (savedMode === 'pro' || savedMode === 'basic')) {
            pb.directorMode = savedMode;
            sceneCollection.value = savedMode === 'pro' ? 'all' : 'core';
        }
        if (!await loadWorkspaceData()) return;
        if (!current()) return;
        await initialBackend;
        if (!current()) return;
        // Legacy SD observation uses saved task identities and frozen recipes.
        // Its explicit connection check must not gate Anima/Krea draft recovery.
        pb.applyModelProfile(pb.sdModelName);
        // Recent works are optional display data; draft/deep-link recovery owns
        // no dependency on the library read or its retry.
        void pb.loadHistory();
        const modelBeforeDraft = animaSession.modelId.value;
        const pendingImage = animaSession.restorePending();
        if (pendingImage) {
            await draftRecovery.restoreDraft(() => current() && !generationBusy.value);
            if (!current()) return;
            draftRecovery.initialized = true;
            void animaSession.recover();
            return;
        }
        // 深链参数恢复（?scene / ?char / ?mood / ?scenario / ?regen / ?resume / ?quick / ?variant / ?generate）
        const restoreCurrent = () => current() && !generationBusy.value;
        if (typeof query.remix === 'string' || typeof query.variant === 'string') {
            await draftRecovery.restoreDraft(restoreCurrent);
            if (!current()) return;
            if (generationBusy.value) { draftRecovery.initialized = true; saveWorkspaceDraft(); return; }
        }
        const adoptedScene = isAppliedSceneLink(query);
        const handledDeepLink = !adoptedScene && await applyDeepLink(query, current);
        const failedDeepLink = hasFailedDeepLink(query);
        if (!current()) return;
        if (!handledDeepLink) {
            await draftRecovery.restoreDraft(restoreCurrent);
            if (!current()) return;
            if (generationBusy.value) { draftRecovery.initialized = true; saveWorkspaceDraft(); return; }
        }
        const recoveryRevision = handledDeepLink ? draftRecovery.textRevision : draftRecovery.restoredRevision;
        const popularCatalogReady = await loadOptionalBlueprints();
        if (!current()) return;
        // F2：画布为空时找回上次未入册的临时成片（深链出图优先，不抢新任务）。
        if ((!handledDeepLink || query.resume === '1') && !displayResultUrl.value) {
            await restoreTempResult({ signal: restoreOwner.signal, current: () => current() && restoreOwner.current() });
            if (!current() || restoreOwner.signal.aborted || !restoreOwner.current()) return;
        }
        const restoredRecipe = handledDeepLink && ['remix', 'regen', 'variant'].some(key => typeof query[key] === 'string');
        // Explicit history/scene links own their size; resumed drafts keep a user-picked SD size.
        if (!restoredRecipe && drawEngine.value === 'sd' && (!handledDeepLink || query.resume === '1')
            && pb.sdParamsTouched.has('size') && /^\d+x\d+$/.test(pb.sdParams.size))
            sdSize.value = pb.sdParams.size;
        else if (!restoredRecipe && popularCatalogReady && pb.lastRecommendedSize)
            sdSize.value = pb.lastRecommendedSize;
        await refreshManagedRoute();
        if (!current()) return;
        // 热门角色草稿恢复（底模/蓝图尺寸/导演决策/后端白名单收敛）已下沉 useDirectorPopular
        if (!restoredRecipe && popularCatalogReady && typeof query.companionDraft !== 'string'
            && recoveryRevision !== null && recoveryRevision === draftRecovery.textRevision) {
            const resuming = !handledDeepLink || query.resume === '1';
            restorePopularDraft({ keepDrawingSettings: resuming
                && (animaSession.hadSavedSettings || animaSession.modelId.value !== modelBeforeDraft) });
        }
        if (!failedDeepLink) await applyPreparedLink();
        if (!current()) return;
        const editedWhileLoading = recoveryRevision !== draftRecovery.textRevision;
        draftRecovery.initialized = true;
        saveWorkspaceDraft();
        // Failed navigation must never generate the fallback draft or apply quick settings.
        if (adoptedScene || failedDeepLink || typeof query.popular === 'string' && !handledDeepLink) return;
        if (isSceneLink(query)) await completeSceneLink(query, current, handledDeepLink, editedWhileLoading);
        else await runLinkedDrawing(query, current);
    }
    onMounted(initializeWorkspace);
    // 离开导演台仅解除页面观察，已提交请求保留原键与冻结参数。
    // 由 useAnimaSession 的自动 onUnmounted(dispose) 承担。
    // Autosave draft (shallow watches + flat primitives + draftRevision for in-place mutations)
    watch([
        () => pb.story,
        () => pb.visualDescription,
        () => pb.char,
        () => pb.sceneId,
        () => pb.selections.shot,
        () => pb.selections.lighting,
        () => pb.selections.composition,
        () => pb.selections.emotion.join('\0'),
        () => pb.manualTags,
        () => pb.manualTags.size,
        () => pb.artistStyleIds.join('\0'),
        () => pb.colorMood,
        () => pb.subject,
        () => Object.values(pb.sdParams),
        () => pb.sdParamsTouched,
        () => pb.sdParamsTouched.size,
        () => pb.projectId,
        () => pb.draftRevision,
        sdSize,
    ], saveWorkspaceDraft);
    watch([livePrompt, effectiveNegative], () => updateAnimaPromptState(), { immediate: true });
    watch(() => pb.directorMode, mode => {
        directorPreferences.saveMode(mode);
        if (mode === 'pro' && drawEngine.value !== 'sd') {
            syncAnimaCharacter();
        }
    });
    // 角色和衣装不拥有模型选择；只更新适用的角色 LoRA 与推荐。
    watch(() => pb.subject, (subject, previous) => {
        if (subject.kind === 'popular' && previous?.kind === 'popular'
            && subject.characterId === previous.characterId && subject.blueprintId === previous.blueprintId) return;
        if (drawEngine.value !== 'sd') syncAnimaCharacter();
        syncManagedRoute();
    });
    // 角色变化后，若当前 category 已无合格蓝图（如"成人"），
    // 自动回到"全部"并触发推荐重算，避免空面板。
    watch([popularBlueprintPool, () => pb.isPopular], () => {
        const categories = blueprintCategories.value;
        if (popularCategory.value !== 'all' && !categories.includes(popularCategory.value)) {
            popularCategory.value = 'all';
        }
    });
    watch(() => pb.char, char => {
        if (pb.isPopular)
            return;
        if (pb.directorMode === 'basic') {
            if (drawEngine.value !== 'sd') syncAnimaCharacter(char);
            syncManagedRoute();
        }
        else if (drawEngine.value !== 'sd') {
            void refreshManagedRoute();
            syncAnimaCharacter(char);
            void refreshAnimaBackend();
            if (char === 'triad') {
                pb.flash(tComposablesPrompt('plEngineNoTriad'));
            }
        }
        else
            void refreshManagedRoute();
    });
    watch([() => pb.char, () => pb.sceneSearch, () => pb.sceneTheme, sceneCollection], () => {
        sceneLimit.value = 20;
    });
    // 切换模型时重新套用对应 profile 的推荐参数
    watch(() => pb.sdModelName, (name) => {
        const sceneSize = pb.activeScene ? pb.lastRecommendedSize : '';
        const profile = pb.applyModelProfile(name, { applySize: !sceneSize });
        const targetSize = sceneSize || String(profile?.size || '').replace('×', 'x');
        if (targetSize && !pb.sdParamsTouched.has('size'))
            applyRecommendedSize(targetSize);
    });
    // Anima 状态轮询跟随激活引擎：SD 引擎下停止，切到 Anima/Krea 恢复。
    // 切换动作本身会触发一次 refreshAnimaBackend，这里只管理周期轮询。
    watch(() => drawEngine.value, engine => {
        if (!viewActive)
            return;
        if (engine === 'sd')
            animaSession.pauseStatusPolling();
        else
            animaSession.startStatusPolling();
    });
    return { retryInitialization, completeSceneLink };
}
