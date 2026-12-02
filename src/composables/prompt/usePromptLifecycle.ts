import { profileLocalStorage as localStorage } from '../../platform/web/profileStorage.ts'
import { computed, getCurrentInstance, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, onScopeDispose, ref, watch, type Ref } from 'vue';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';
import { applyGeneratedSceneSettings } from '@/composables/scene/applyGeneratedSceneSettings';
import { useDirectorDerived } from '@/composables/scene/useDirectorDerived';
import { useDirectorPopular, type UseDirectorPopularInput } from '@/composables/scene/useDirectorPopular';
import type { useDirectorEngine } from '@/composables/scene/useDirectorEngine';
import type { useAnimaSession } from '@/composables/generation/useAnimaSession';
import type { ResultRestoreOwner } from '@/composables/generation/animaSessionContract';
import type { useUnifiedPromptAssembly } from '@/composables/useUnifiedPromptAssembly';
import type { Scene } from '@/stores/promptBuilderStore';
import { kreaStyleFields, kreaStylesFromState } from '@/utils/kreaStyleSelection';
import type { QuickCreateSettings } from '@/utils/quickCreate';
import { readHiddenScenes, recordSceneUsage, rememberRecent } from '@/utils/sceneUX';
import type { usePromptDeepLink } from './usePromptDeepLink';
import type { PromptDraftRecovery } from './usePromptWorkspace';
import type { useTempResult } from './useTempResult';
import type { usePromptVideoBridge } from './usePromptVideoBridge';

export type SceneCollection = 'core' | 'curated' | 'all';
export type VoiceStudioHandle = { setSuggestedCaption?: (caption: string) => void };

interface PromptMaterialsInput extends UseDirectorPopularInput {
    voiceStudioRef: Ref<VoiceStudioHandle | null>;
    getAnimaSettingsRevision?: () => number;
}

/** Owns material browsing and selection; scene/character business state stays in the store. */
export function usePromptMaterials(input: PromptMaterialsInput) {
    const { pb, sd, sdSize, drawEngine, setDrawEngine, applyRecommendedSize, patchAnimaState, refreshAnimaBackend, voiceStudioRef, animaState, generationBusy } = input;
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
        if (generationBusy.value) { pb.flash('生成进行中，完成或停止后再载入场景'); return; }
        // Refresh the studio model whitelist immediately when leaving a popular character.
        if (pb.isPopular) void refreshAnimaBackend();
        pb.loadScene(scene);
        pb.applyModelProfile(pb.sdModelName || sd.checkpoint.value, { applySize: false });
        applyRecommendedSize(pb.lastRecommendedSize);
        patchAnimaState({ styleLoraId: '' });
        voiceStudioRef.value?.setSuggestedCaption?.(scene.story ?? '');
        rememberRecent(scene);
        recordSceneUsage(scene);
        sceneLimit.value = 20;
        popular.syncManagedRoute();
        if (scene.generatedRecipe) {
            try { pb.flash(`已载入生成场景；${applyGeneratedSceneSettings(scene.generatedRecipe, input).join('；')}`, 9000); }
            catch (error) { pb.flash(error instanceof Error ? error.message : '生成配方无法载入', 9000, 'warning'); }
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
        if (generationBusy.value) { pb.flash('生成进行中，完成或停止后再载入蓝图'); return; }
        const fingerprint = () => { const { updatedAt: _updatedAt, ...draft } = currentBlueprintData.value; return JSON.stringify(draft); };
        const before = fingerprint();
        try {
            const { loadBlueprint, parsePromptBuilderDraft } = await import('./promptBlueprintActions');
            const draft = parsePromptBuilderDraft({ ...data, updatedAt: data.updatedAt ?? data.exportedAt ?? Date.now() });
            if (draft?.subject === 'popular' && draft.characterId) {
                if (draft.blueprintId) await pb.loadPopularCharacter(draft.characterId);
                else await pb.loadPopularCatalog();
            }
            if (!current() || before !== fingerprint()) return;
            const result = await loadBlueprint(data, {
                pb, selectScene, setDrawEngine, sdSize, setDirectorMode, isCurrent: current, getDrawEngine: () => drawEngine.value, getAnimaSettingsRevision: input.getAnimaSettingsRevision,
                selectPopularSource: popular.selectPopularSource, selectBlueprint: popular.selectBlueprint,
                applyRecommendedSize, refreshAnimaBackend, animaState, patchAnimaState,
            });
            if (!current()) return;
            pb.flash(result.applied
                ? `${result.message}${result.warnings.length ? `（${result.warnings.join('；')}）` : ''}`
                : `蓝图未载入：${result.message}`);
        } catch { if (current()) pb.flash('蓝图载入中断，请核对当前草稿后重试'); }
    }

    return {
        derived, popular, sceneLimit, sceneCollection,
        setDirectorMode, setSceneCollection, selectScene, currentBlueprintData, handleLoadBlueprint,
    };
}

function applyQuickCreateSettings(
    pb: UseDirectorPopularInput['pb'],
    sd: UseDirectorPopularInput['sd'],
    sdSize: Ref<string>,
    settings: QuickCreateSettings | null,
) {
    if (!settings) return;
    // 快速出图参数等同于用户已经确认过的参数。先标记 touched，避免 checkpoint
    // 变更触发的异步 watcher 再用 model profile 覆盖刚恢复的值。
    ['sampler', 'scheduler', 'cfg', 'steps', 'size', 'hiresFix', 'hiresUpscaler', 'hiresScale']
        .forEach(key => pb.markParamTouched(key));
    if (settings.checkpoint && sd.models.value.includes(settings.checkpoint)) {
        pb.sdModelName = settings.checkpoint;
        pb.applyModelProfile(settings.checkpoint);
    }
    if (settings.sampler && sd.samplers.value.includes(settings.sampler)) pb.sdParams.sampler = settings.sampler;
    if (!settings.scheduler || sd.schedulers.value.includes(settings.scheduler)) pb.sdParams.scheduler = settings.scheduler;
    if (settings.cfg > 0) pb.sdParams.cfg = settings.cfg;
    if (settings.steps > 0) pb.sdParams.steps = settings.steps;
    if (settings.size) sdSize.value = settings.size.replace('×', 'x');
    pb.sdParams.hiresFix = settings.hiresFix;
    if (settings.hiresUpscaler && sd.upscalers.value.includes(settings.hiresUpscaler)) {
        pb.sdParams.hiresUpscaler = settings.hiresUpscaler;
    }
    if (settings.hiresScale > 0) pb.sdParams.hiresScale = settings.hiresScale;
}

export interface PromptLifecycleDeps extends
    Pick<UseDirectorPopularInput, 'generationBusy' | 'pb' | 'sd' | 'drawEngine' | 'sdSize' | 'animaState' | 'patchAnimaState' | 'refreshAnimaBackend' | 'setDrawEngine' | 'applyRecommendedSize'>,
    Pick<ReturnType<typeof useDirectorPopular>, 'applyPreparedModel' | 'applyManagedRoute' | 'refreshManagedRoute' | 'restorePopularDraft' | 'syncManagedRoute' | 'popularBlueprintPool' | 'blueprintCategories' | 'popularCategory'>,
    Pick<ReturnType<typeof useDirectorEngine>, 'displayResultUrl' | 'engineOnline' | 'updateAnimaPromptState'>,
    Pick<ReturnType<typeof usePromptMaterials>, 'sceneCollection' | 'sceneLimit'>,
    Pick<ReturnType<typeof usePromptDeepLink>, 'applyDeepLink' | 'hasFailedDeepLink'>,
    Pick<ReturnType<typeof useTempResult>, 'restoreTempResult'>,
    Pick<ReturnType<typeof usePromptVideoBridge>, 'refreshShotsPending'> {
    route: RouteLocationNormalizedLoaded;
    draftRecovery: PromptDraftRecovery;
    router: Router;
    DIRECTOR_MODE_KEY: string;
    syncAnimaCharacter: ReturnType<typeof useAnimaSession>['syncCharacter'];
    animaSession: Pick<ReturnType<typeof useAnimaSession>, 'startStatusPolling' | 'stopStatusPolling' | 'pauseStatusPolling' | 'restorePending' | 'recover'>;
    livePrompt: ReturnType<typeof useUnifiedPromptAssembly>['positivePrompt'];
    effectiveNegative: ReturnType<typeof useUnifiedPromptAssembly>['negativePrompt'];
    callGenerate: () => Promise<void>;
    getRestoreOwner: () => ResultRestoreOwner;
}

/** Installed once by the workspace owner, independent of how its view exposes panels. */
export function usePromptLifecycle({ draftRecovery, router, generationBusy, applyPreparedModel, refreshShotsPending, refreshAnimaBackend, drawEngine, sd, DIRECTOR_MODE_KEY, pb, sceneCollection, applyDeepLink, hasFailedDeepLink, route, displayResultUrl, restoreTempResult, sdSize, applyManagedRoute, refreshManagedRoute, restorePopularDraft, animaState, patchAnimaState, engineOnline, livePrompt, callGenerate, effectiveNegative, updateAnimaPromptState, setDrawEngine, syncManagedRoute, popularBlueprintPool, blueprintCategories, popularCategory, syncAnimaCharacter, sceneLimit, applyRecommendedSize, animaSession, getRestoreOwner }: PromptLifecycleDeps): () => Promise<void> {
    // A newer visit owns setup; KeepAlive deactivation only retains jobs already started.
    let disposed = false;
    let viewActive = true;
    let consumedPreparedQuery: unknown;
    let initializationRequest = 0;
    let preparedTarget: { entry: string } | null = null;
    // Task-center navigation only reveals UI; consuming it must not restart setup.
    const entryKey = () => JSON.stringify([route.path, { ...route.query, taskCenter: undefined }]);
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
        const targetEntry = JSON.stringify([target.path, { ...target.query, taskCenter: undefined }]);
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
        const savedMode = localStorage.getItem(DIRECTOR_MODE_KEY);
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
        const handledDeepLink = await applyDeepLink(query, current);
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
        if (!restoredRecipe && popularCatalogReady && pb.directorMode === 'basic')
            await applyManagedRoute({ silent: true });
        else
            await refreshManagedRoute();
        if (!current()) return;
        // 热门角色草稿恢复（底模/蓝图尺寸/导演决策/后端白名单收敛）已下沉 useDirectorPopular
        if (!restoredRecipe && popularCatalogReady && typeof query.companionDraft !== 'string'
            && recoveryRevision !== null && recoveryRevision === draftRecovery.textRevision) restorePopularDraft();
        if (!failedDeepLink) await applyPreparedLink();
        if (!current()) return;
        draftRecovery.initialized = true;
        saveWorkspaceDraft();
        // Failed navigation must never generate the fallback draft or apply quick settings.
        if (failedDeepLink || typeof query.popular === 'string' && !handledDeepLink) return;
        if (query.quick === '1' && typeof query.companionDraft !== 'string') {
            const { quickCreateSummary, readQuickCreate } = await import('@/utils/quickCreate');
            if (!current()) return;
            const savedQuick = readQuickCreate();
            applyQuickCreateSettings(pb, sd, sdSize, savedQuick);
            // 快速出图深链：Anima 引擎必须收敛到受控路线推荐的底模（工作室角色 → MiaoMiao v1.6），
            // pro 模式不会走 applyManagedRoute，这里显式对齐到当前推荐底模。
            if (drawEngine.value !== 'sd' && !pb.isPopular) {
                const route = await refreshManagedRoute();
                if (!current()) return;
                if ((route.engine === 'anima' || route.engine === 'krea2')
                    && animaState.value.modelId !== route.modelId
                    && animaState.value.models.some(model => model.id === route.modelId)) {
                    patchAnimaState({ modelId: route.modelId });
                }
            }
            await nextTick();
            if (!current()) return;
            if (!engineOnline.value) {
                pb.flash('快速出图未启动：SD WebUI 当前未连接，Prompt 已保留');
            }
            else if (livePrompt.value) {
                const reused = quickCreateSummary(savedQuick);
                pb.flash(reused ? `正在快速出图 · ${reused}` : '正在使用当前推荐参数快速出图');
                await callGenerate();
            }
        }
        else if (query.generate === '1' && typeof query.companionDraft !== 'string') {
            // 样张/场景抽屉的「调整后生成」：场景与词条已在上面载入，这里直接出图
            await nextTick();
            if (!current()) return;
            if (!engineOnline.value) {
                pb.flash(`${drawEngine.value === 'anima' ? 'Anima' : drawEngine.value === 'krea2' ? 'Krea 2' : 'SD WebUI'} 未连接，场景与词条已就位，可稍后生成`);
            }
            else if (livePrompt.value) {
                pb.flash('正在按调整后的场景生成');
                await callGenerate();
            }
        }
    }
    onMounted(initializeWorkspace);
    // 离开导演台仅解除页面观察，已提交请求保留原键与冻结参数。
    // 由 useAnimaSession 的自动 onUnmounted(dispose) 承担。
    // Autosave draft
    watch(() => [pb.story, pb.visualDescription, pb.char, pb.sceneId, pb.selections, pb.manualTags,
        pb.artistStyleIds, pb.colorMood, pb.subject, pb.sdParams, pb.sdParamsTouched, pb.projectId, sdSize.value], saveWorkspaceDraft, { deep: true });
    watch([livePrompt, effectiveNegative], () => updateAnimaPromptState(), { immediate: true });
    watch(() => pb.directorMode, mode => {
        localStorage.setItem(DIRECTOR_MODE_KEY, mode);
        if (mode === 'pro' && drawEngine.value !== 'sd') {
            syncAnimaCharacter();
        }
    });
    // 热门角色不能使用 SD；同角色同蓝图的换装保留用户手选的引擎。
    watch(() => pb.subject, (subject, previous) => {
        if (subject.kind === 'popular' && drawEngine.value === 'sd') {
            setDrawEngine('anima');
        } else if (subject.kind === 'popular' && previous?.kind === 'popular'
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
                setDrawEngine('sd');
                pb.flash('Anima 与 Krea 2 首版暂不支持双角色身份构图，已切回 SD');
            }
        }
        else
            void refreshManagedRoute();
    });
    watch([() => pb.char, () => pb.sceneSearch, () => pb.sceneTheme, sceneCollection], () => {
        sceneLimit.value = 20;
    });
    // 切换 SD 模型时重新套用对应 profile 的推荐参数
    watch(() => pb.sdModelName, (name) => {
        const sceneSize = pb.activeScene ? pb.lastRecommendedSize : '';
        const profile = pb.applyModelProfile(name || sd.checkpoint.value, { applySize: !sceneSize });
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
    return retryInitialization;
}
