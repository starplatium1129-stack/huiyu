import { withArtworkStaging } from '@/storage/artworkSession'
import { uploadVideoImage,type VideoBatch,type VideoDefaults,type VideoQuality,type VideoStatusResponse,} from '@/api/videoApi';
import { confirmAction } from '@/composables/useConfirm';
import { artworkRepository } from '@/storage/artworkRepository'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { useSceneStore } from '@/stores/sceneStore';
import { useShotStoryboard } from './useShotStoryboard'
import { computed,onActivated,onBeforeUnmount,onDeactivated,onMounted,reactive,ref,watch,watchEffect } from 'vue';
import { useRoute,useRouter } from 'vue-router';
import type { ShotDraft } from './shotListTypes';
import { useReferenceCards, removeCastSlot } from './useReferenceCards';
import { useShotAiTools } from './useShotAiTools';
import { useShotBatchMachine } from './useShotBatchMachine';
import { useNativeH3Recipe } from '@/composables/video/useVideoRequest'
import { useShotDraft } from './useShotDraft';
import { useShotFirstFrames } from './useShotFirstFrames';
import { inferShotParams, useShotImport } from './useShotImport';
import { useScenarioShotImport } from './useScenarioShotImport';
import { confirmShotDraft } from '@/storage/videoDraftStorage';
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic';
/** Owns workspace state and lifecycle; the view only binds presentation. */
export function useShotWorkspace(props: {
    status: VideoStatusResponse | null;
}) {
    const route = useRoute(), router = useRouter();
    const sceneStore = useSceneStore();
    const popularCharacters = computed(() => sceneStore.directoryCharacters);
    const h3Model = computed(() => props.status?.models.find(model => model.id === 'minimax-h3') ?? null)
    const nativeVideo = computed(() => props.status?.provider === 'native')
    const h3 = useNativeH3Recipe(h3Model)
    const h3Ready = computed(() => h3Model.value?.available === true && (!nativeVideo.value || h3Model.value.h3Dwd !== undefined))
    const cameraOptions = computed<Array<{
        value: VideoDefaults['camera'];
        label: string;
    }>>(() => [
        { value: 'still', label: t('cameraStill') },
        { value: 'push', label: t('cameraPush') },
        { value: 'pull', label: t('cameraPull') },
        { value: 'pan', label: t('cameraPan') },
        { value: 'orbit', label: t('cameraOrbit') },
    ]);
    const motionOptions = computed<Array<{
        value: VideoDefaults['motion'];
        label: string;
    }>>(() => [
        { value: 'subtle', label: t('motionSubtle') },
        { value: 'natural', label: t('motionNatural') },
        { value: 'expressive', label: t('motionExpressive') },
    ]);
    const aspectRatio = ref<VideoBatch['aspectRatio']>('landscape');
    const quality = ref<VideoQuality>('standard');
    const steps = ref<4 | 8>(8);
    const linkLastFrame = ref(true);
    const identityCard = ref('');
    const shots = ref<ShotDraft[]>([]);
    // 原生 H3 只接受描述中的景别。只跟踪本次自动填入的建议，不从已保存草稿反推来源。
    type Size = ShotDraft['shotSize']
    const sizeSuggestions = reactive(new Map<ShotDraft, { prompt: string; suggested: Size; applied: Size }>())
    const supportedSize = (size: Size) => props.status && !nativeVideo.value ? size : ''
    function inferDraft(shot: ShotDraft) {
        const params = inferShotParams(shot.prompt)
        if (shot.shotSize) params.shotSize = shot.shotSize
        else if (params.shotSize) {
            const suggested = params.shotSize
            params.shotSize = supportedSize(suggested)
            sizeSuggestions.set(shot, { prompt: shot.prompt, suggested, applied: params.shotSize })
        }
        return params
    }
    // Vue 的 v-for ref 数组并不保证跟随镜头换序。用镜头对象查找实际的文件选择器。
    const frameInputs = new WeakMap<ShotDraft, HTMLInputElement>();
    type FramePicker = { shot: ShotDraft; visit: number; revision: number; repository: typeof artworkRepository; mediaSession: string;
        previous: Array<string | undefined>; invalid: boolean; release: () => void };
    const framePickers = new Map<HTMLInputElement, FramePicker>();
    function setFrameInput(shot: ShotDraft, element: unknown) {
        if (element instanceof HTMLInputElement) frameInputs.set(shot, element);
        else {
            const input = frameInputs.get(shot);
            if (input) framePickers.get(input)?.release();
            frameInputs.delete(shot);
        }
    }
    function invalidateFramePickers() { for (const selected of framePickers.values()) selected.invalid = true; }
    const frameRequests = new Map<ShotDraft, AbortController>();
    const frameUploads = ref(0);
    function cancelFrameRequests() { for (const request of frameRequests.values()) request.abort(); }
    let framesSession = imageMediaSession();
    const frameRevision = ref(0);
    function refreshFramesSession() {
        const next = imageMediaSession();
        if (framesSession === next) return;
        sizeSuggestions.clear()
        framesSession = next; frameRevision.value++; invalidateFramePickers(); cancelFrameRequests();
        shots.value.forEach(shot => {
            if (shot.imageUrl) URL.revokeObjectURL(shot.imageUrl);
            shot.imageUrl = ''; shot.imageName = '';
        });
    }
    const stopFramesRuntime = onRuntimeChange(refreshFramesSession);
    watch(imageMediaSession, refreshFramesSession, { flush: 'sync' });
    onDeactivated(() => { invalidateFramePickers(); cancelFrameRequests(); });
    /** 本组件共用的用户可见错误通道：批量提交/轮询/重抽、首帧与参考图上传失败都回写这里。 */
    const batchError = ref('');
    const routeActive = ref(true);
    const { stopStoryboard, ...storyboard } = useShotStoryboard(shots, routeActive, () => batchActive.value || submitting.value, batchError, inferDraft);
    const { storyboardBusy } = storyboard;
    // ── 一键首帧（2026-08-23）：逐镜 Krea2 增强链路出图 → 上传受控文件 → 回填 ──
    const { firstFrameBusy, firstFrameProgress, generateFirstFrames } = useShotFirstFrames({
        shots, frameRequests,
        persist: async () => { if (!persistShotsDraft()) throw new Error(t('firstFrameRequestNotSaved')); await confirmShotDraft(); },
        onError: (message) => { batchError.value = message; },
    });
    // ── 角色参考卡（Ref2VA）编排已下沉 useReferenceCards ─────────────────────
    const { adoptOutfitProse, referenceCards, profileFailed, retryCardProfile, loadingRefAssets, loadingRefCardIndex, getCharOutfits, addReferenceCard, removeReferenceCard, switchCardOutfit, selectCardCharacter, onCardCharacterSelected, onReferencePicked, pickReference, setReferenceInput, removeReference, retryReferences, referencesReady, shotReferences } = useReferenceCards({
        mediaRevision: frameRevision,
        identityCard,
        batchError,
        uploadVideoImage,
        confirmReferenceDraft: async () => {
            if (!persistShotsDraft()) throw new Error(t('refNotWrittenToDraft'));
            await confirmShotDraft();
        },
        onCardRemoved: index => { shots.value.forEach(shot => { shot.cast = removeCastSlot(shot.cast, index); }); },
    });
    // ── 批量提交状态机（提交/3s 轮询/取消/重抽/拼接）已下沉 useShotBatchMachine ──
    const recipeIssue = computed(() => {
        if (!nativeVideo.value) return ''
        if (h3.issue.value) return h3.issue.value
        const durations = h3Model.value?.durations
        for (const [index, shot] of shots.value.entries()) {
            if (durations && !durations.includes(shot.duration))
                return t('nativeDurationUnsupported', { index: index + 1, durations: durations.join(' / ') })
            if (shot.dialogue.trim() || shot.shotSize)
                return t('nativeDialogueShotSizeUnsupported', { index: index + 1 })
            if (referencesReady(shot) && shotReferences(shot)?.length)
                return t('nativeReferencesUnsupported', { index: index + 1 })
        }
        return ''
    })
    const { batch, batchReadError, batchReading, batchReadRetryable, batchRecoveryPending, batchSelectionPending, requestPending, submitting, cancelling, concating, retrying, batchActive, canSubmit, canConcat, progressPercent, serverShot, getShotSubmission, restoreShotSubmission, submitBatch, cancelBatch, cancelOriginalRequest, retryShotAt, retryAllFailed, concatBatch, reconnectBatch } = useShotBatchMachine({
        shots,
        identityCard,
        aspectRatio,
        quality,
        recipe: computed(() => nativeVideo.value ? h3.input.value : { steps: steps.value }),
        recipeIssue,
        linkLastFrame,
        shotReferences, referencesReady,
        inputsBusy: computed(() => storyboardBusy.value || loadingRefAssets.value || firstFrameBusy.value || frameUploads.value > 0),
        h3Ready,
        online: computed(() => props.status?.online === true),
        batchError,
        onSubmitting: (targets) => beginShotSubmission(targets),
        onSubmissionRejected: (targets) => finishShotSubmission(targets),
        onSubmitted: (tokens, batchId) => recoverShotSubmission(tokens, batchId),
    });
    // 初次检测和缓存页重新检测都可能晚于导入。描述或手选已改、已提交的镜头不再跟随检测结果。
    watchEffect(() => {
        if (!sizeSuggestions.size) return
        if (submitting.value) { sizeSuggestions.clear(); return }
        const current = new Set(shots.value)
        for (const [shot, entry] of sizeSuggestions) {
            if (!current.has(shot) || shot.prompt !== entry.prompt || shot.shotSize !== entry.applied || getShotSubmission(shot)) {
                sizeSuggestions.delete(shot)
                continue
            }
            if (!props.status) continue
            const size = supportedSize(entry.suggested)
            if (size !== entry.applied) {
                entry.applied = size
                shot.shotSize = size
            }
        }
    })
    // ── AI 整理链路（逐镜整理/整批编排/脚本/台词/质检）已下沉 useShotAiTools ──
    const { aiBusy, aiNote, aiSnapshot, polishSnapshot, aiFlowStep, flowHint, scriptOpen, scriptStory, scriptCount, scriptTotal, scriptBusy, scriptNote, runAiRewrite, restoreAiSnapshot, runAiPolish, restorePolishSnapshot, runAiScript, dialogueIndex, dialogueOptions, dialogueBusy, runAiDialogue, applyDialogueOption, reviewIssues, reviewBusy, runAiReview, applyReviewSuggestion, shotIssueCount } = useShotAiTools({
        shots,
        identityCard,
        batchActive,
        referenceCards,
    });
    // ── 绘图页「加入分镜」导入（逐镜确认 + 失败可重试，已下沉 useShotImport）──
    const { importShotsFromDrawing, retryPendingFrames, mountShotFrame, isStagedFrame } = useShotImport({
        shots, frameRequests, mediaRevision: frameRevision,
        referenceCards, inferDraft,
        selectCardCharacter: (id, index, outfit) => selectCardCharacter(id, index, outfit, workspaceAbort.signal),
        onError: (message) => { batchError.value = message; },
        persistShotsDraft: () => persistShotsDraft(),
        canAttachStoryFrame: shot => !getShotSubmission(shot) && !batchActive.value && !submitting.value, adoptOutfitProse,
    });
    watch(() => [...shots.value], next => {
        // 上一镜入列触发的回调可能晚于下一镜开始读取。仅跳过尚未发布的导入请求。
        for (const [shot, request] of frameRequests) if (!next.includes(shot) && !isStagedFrame(request)) request.abort();
    });
    /** 单镜首帧重试（F4）：导入失败/草稿恢复图失效的镜头可单独补救。 */
    async function retryShotFrame(index: number) {
        const shot = shots.value[index];
        if (!shot?.imageId || shot.imageName)
            return;
        const ok = await mountShotFrame(shot, shot.imageId);
        if (ok !== undefined) batchError.value = ok ? '' : t('shotFrameNotMounted', { index: index + 1 });
    }
    const submitTitle = computed(() => {
        if (batchRecoveryPending.value) return batchReading.value ? t('submitRecoveringBatch') : t('submitBatchUnconfirmed');
        if (batchActive.value)
            return t('submitBatchGenerating');
        if (!props.status?.online)
            return nativeVideo.value ? t('submitNeedNativeEnv') : t('submitNeedComfy');
        if (!h3Ready.value)
            return nativeVideo.value ? t('submitNeedNativeH3Weights') : t('submitNeedH3Weights');
        if (recipeIssue.value) return recipeIssue.value
        if (shots.value.length === 0)
            return t('submitNeedShots');
        if (submitting.value) return t('submitSubmitting');
        if (retrying.value) return t('submitRetrying');
        if (cancelling.value) return t('submitCancelling');
        if (concating.value) return t('submitConcating');
        if (storyboardBusy.value) return t('submitStoryboardBusy');
        if (loadingRefAssets.value || firstFrameBusy.value || frameUploads.value > 0) return t('submitPreparingMedia');
        if (shots.value.some(shot => !referencesReady(shot))) return t('submitPendingRefs');
        if (shots.value.some(shot => shot.imageId && !shot.imageName)) return t('submitPendingFrames');
        if (shots.value.some(shot => shot.seedText.trim() && (!Number.isSafeInteger(Number(shot.seedText)) || Number(shot.seedText) < 0 || Number(shot.seedText) > 0x7fffffff))) return t('submitInvalidSeed');
        if (!canSubmit.value)
            return t('submitInvalidPrompts', { count: shots.value.filter(shot => shot.prompt.trim().length < 8 || shot.prompt.trim().length > 4000).length });
        const aspect = aspectRatio.value === 'landscape' ? t('aspectLandscape') : aspectRatio.value === 'portrait' ? t('aspectPortrait') : t('aspectSquare');
        return t('submitSummary', { count: shots.value.length, aspect, quality: qualityLabel.value });
    });
    const submitDescription = computed(() => {
        if (batchRecoveryPending.value) return t('submitDescVerifying');
        if (batchActive.value)
            return t('submitDescRunning');
        if (props.status?.provider === 'native') return '';
        if (!props.status?.online)
            return t('submitDescStartComfy');
        return '';
    });
    const batchStatusLabel = computed(() => batch.value?.needsReview ? t('batchStatusReview') : batch.value?.resultDiscarded ? t('batchStatusDiscarded') : ({
        running: t('batchStatusRunning'),
        paused: t('batchStatusPaused'),
        done: concating.value ? t('batchStatusConcating')
            : !batch.value?.concatAvailable && (batch.value?.concatStage === 'processing' || batch.value?.concatStage === 'available') ? t('batchStatusConcatReview')
            : batchReadError.value && !batchReadRetryable.value ? t('batchStatusConcatIncomplete') : t('batchStatusDone'),
        cancelled: t('batchStatusCancelled'),
    })[batch.value?.status ?? 'running']);
    const qualityLabel = computed(() => props.status?.qualities.find((item) => item.id === quality.value)?.label ?? quality.value);
    function shotStatusLabel(status: string | undefined) {
        return ({
            pending: t('shotStatusPending'),
            queued: t('shotStatusQueued'),
            running: t('shotStatusRunning'),
            succeeded: t('shotStatusSucceeded'),
            failed: t('shotStatusFailed'),
            cancelled: t('shotStatusCancelled'),
        })[status ?? 'pending'] ?? t('shotStatusPending');
    }
    function addShot() {
        shots.value.push({
            prompt: '',
            dialogue: '',
            shotSize: '',
            camera: 'still',
            motion: 'subtle',
            duration: 5,
            seedText: '',
            imageName: '',
            imageUrl: '',
            cast: '',
        });
    }
    // 参数自动推断与导入链共用同一实现（useShotImport）。
    /**
     * 删除 / 清空的破坏性确认（2026-08-30 UX 审计 P1）。
     *
     * 每镜描述上限 4000 字、首帧是现算的图，误点一次整段消失；分镜只做
     * sessionStorage 覆盖写，没有任何回退路径。
     *
     * 单镜删除**只在镜头有内容时**拦一次——空白镜头没什么可失去的，快速增删
     * 是正常排版动作，每删一个都弹窗反而逼用户养成无脑确认的习惯（那才是
     * 确认框真正失效的方式）。清空则无条件拦。
     */
    async function removeShot(index: number, hasFragment: boolean) {
        const shot = shots.value[index];
        if (!shot || batchActive.value || submitting.value) return false;
        const hasContent = hasFragment || Boolean(shot.prompt?.trim() || shot.dialogue?.trim() || shot.imageUrl
            || shot.imageId || shot.firstFramePrompt?.trim() || shot.firstFrameRequest);
        if (hasContent) {
            const ok = await confirmAction({
                title: t('confirmDeleteShotTitle', { index: index + 1 }),
                message: t('confirmDeleteShotMessage'),
                confirmLabel: t('confirmDeleteLabel'),
                danger: true,
                signal: workspaceAbort.signal,
            });
            if (!ok || shots.value[index] !== shot || batchActive.value || submitting.value) return false;
        }
        if (shot.imageUrl)
            URL.revokeObjectURL(shot.imageUrl);
        shots.value.splice(index, 1);
        return true;
    }
    async function clearShots() {
        if (!shots.value.length)
            return;
        const ok = await confirmAction({
            title: t('confirmClearShotsTitle', { count: shots.value.length }),
            message: t('confirmClearShotsMessage'),
            confirmLabel: t('confirmClearLabel'),
            danger: true,
        });
        if (!ok)
            return;
        shots.value.forEach((shot) => {
            if (shot.imageUrl)
                URL.revokeObjectURL(shot.imageUrl);
        });
        shots.value = [];
    }
    function moveShot(index: number, delta: number) {
        const target = index + delta;
        if (target < 0 || target >= shots.value.length)
            return;
        const [item] = shots.value.splice(index, 1);
        shots.value.splice(target, 0, item);
    }
    // Explicit character links win over restored drafts, but ordinary activation never resets edits.
    const routeReady = ref(false);
    let routeLoad: AbortController | null = null, consumedIntent = '';
    let workspaceVisit = 0, restoreReady = false, workspaceDisposed = false;
    let workspaceAbort = new AbortController();
    let workspaceRead: Promise<void> | null = null;
    const workspaceCurrent = (visit: number) => !workspaceDisposed && routeActive.value
        && route.path === '/video-studio' && workspaceVisit === visit;
    const routeCharacter = () => typeof route.query.character === 'string' ? route.query.character.trim() : '';
    const routeOutfit = () => typeof route.query.outfit === 'string' ? route.query.outfit.trim() : '';
    watch([routeReady, routeActive, () => route.path, routeCharacter, routeOutfit], async () => {
        if (!routeReady.value) return;
        if (!routeActive.value || route.path !== '/video-studio') { if (routeLoad) consumedIntent = ''; routeLoad?.abort(); return; }
        const id = routeCharacter(), outfit = routeOutfit(), intent = JSON.stringify([id, outfit]);
        if (!id) { consumedIntent = ''; routeLoad?.abort(); return; }
        if (intent === consumedIntent) return;
        routeLoad?.abort();
        const controller = new AbortController(); routeLoad = controller; consumedIntent = intent;
        try {
            await selectCardCharacter(id, 0, outfit || undefined, controller.signal);
            if (controller.signal.aborted || !routeActive.value || route.path !== '/video-studio' || routeCharacter() !== id || routeOutfit() !== outfit) return;
            const card = referenceCards.value[0];
            if (card?.characterId === id && (!outfit || card.outfitId === outfit)) {
                shots.value.forEach(shot => { if (!shot.cast) shot.cast = '1'; });
            }
            await router.replace({ query: { ...route.query, character: undefined, outfit: undefined }, hash: route.hash });
        } catch (error) {
            if (!controller.signal.aborted && routeCharacter() === id && routeOutfit() === outfit) batchError.value = error instanceof Error ? error.message : t('characterProfileLoadFailed');
        } finally { if (routeLoad === controller) routeLoad = null; }
    });
    onActivated(() => {
        routeActive.value = true;
        if (workspaceAbort.signal.aborted) workspaceAbort = new AbortController();
        if (workspaceVisit) resumeWorkspace();
    });
    onDeactivated(() => { workspaceVisit++; workspaceAbort.abort(); routeActive.value = false; if (routeLoad) consumedIntent = ''; routeLoad?.abort(); stopStoryboard(); });
    function pickFrame(index: number) {
        const shot = shots.value[index], input = shot && frameInputs.get(shot);
        if (!shot || !input || !workspaceCurrent(workspaceVisit) || batchActive.value || submitting.value) return;
        // A native change has no request ID: do not reuse its input before change/cancel settles.
        if (framePickers.has(input)) { batchError.value = t('framePickerPending'); return; }
        invalidateFramePickers();
        let stopWatch = () => {};
        const selected: FramePicker = { shot, visit: workspaceVisit, revision: frameRevision.value, repository: artworkRepository, mediaSession: imageMediaSession(),
            previous: [shot.imageId, shot.imageName, shot.imageUrl], invalid: false,
            release() { stopWatch(); input.removeEventListener('cancel', selected.release); if (framePickers.get(input) === selected) framePickers.delete(input); } };
        stopWatch = watch(() => [shots.value.includes(shot), shot.imageId, shot.imageName, shot.imageUrl, batchActive.value, submitting.value],
            () => { selected.invalid = true; }, { flush: 'sync' });
        framePickers.set(input, selected);
        input.value = ''; input.addEventListener('cancel', selected.release, { once: true });
        try { input.click(); } catch { selected.release(); batchError.value = t('framePickerOpenFailed'); }
    }
    async function onFramePicked(index: number, event: Event) {
        const input = event.target as HTMLInputElement, selected = framePickers.get(input);
        const file = input.files?.[0]; input.value = ''; selected?.release();
        if (!file || !selected || !workspaceCurrent(selected.visit)) return;
        const { shot, repository, mediaSession, revision, visit, previous } = selected;
        const sameSource = () => revision === frameRevision.value && repository === artworkRepository && mediaSession === imageMediaSession();
        if (selected.invalid || shots.value[index] !== shot || batchActive.value || submitting.value || !sameSource()
            || ![shot.imageId, shot.imageName, shot.imageUrl].every((value, i) => value === previous[i])) { batchError.value = t('frameSourceChanged'); return; }
        if (file.size > 20 * 1024 * 1024) { batchError.value = t('firstFrameMaxSize'); return; }
        frameRequests.get(shot)?.abort();
        const controller = new AbortController();
        frameRequests.set(shot, controller);
        const current = () => workspaceCurrent(visit) && !batchActive.value && !submitting.value && !controller.signal.aborted && sameSource() && frameRequests.get(shot) === controller
            && shots.value.includes(shot) && [shot.imageId, shot.imageName, shot.imageUrl].every((value, i) => value === previous[i]);
        frameUploads.value++;
        try {
            await withArtworkStaging(async () => {
                if (!current()) return;
                const upload = await uploadVideoImage(file, undefined, controller.signal);
                if (!current()) return;
                const imageId = await repository.putImage(file);
                let attached = false;
                try {
                    if (!current()) return;
                    const imageUrl = URL.createObjectURL(file);
                    if (shot.imageUrl) URL.revokeObjectURL(shot.imageUrl);
                    shot.imageName = upload.name;
                    shot.imageUrl = imageUrl;
                    shot.imageId = imageId;
                    if (shot.firstFrameRequest?.state !== 'pending') shot.firstFrameRequest = undefined;
                    attached = true;
                    if (!persistShotsDraft()) throw new Error(t('firstFrameMountedDraftUnsaved'));
                    await confirmShotDraft();
                    if (sameSource() && workspaceCurrent(visit) && frameRequests.get(shot) === controller) batchError.value = '';
                } finally {
                    // Page changes may release our unpublished image; a changed media session may not.
                    if (!attached && sameSource()) await repository.deleteImage(imageId).catch(error => console.warn('[shots] unattached frame cleanup failed', imageId, error));
                }
            });
        } catch (error) {
            if (sameSource() && workspaceCurrent(visit) && frameRequests.get(shot) === controller && !controller.signal.aborted)
                batchError.value = error instanceof Error ? error.message : t('firstFrameUploadOrSaveFailed');
        } finally {
            if (frameRequests.get(shot) === controller) frameRequests.delete(shot);
            frameUploads.value--;
        }
    }
    function clearFrame(index: number) {
        const shot = shots.value[index];
        if (shot) frameRequests.get(shot)?.abort();
        if (shot?.imageUrl)
            URL.revokeObjectURL(shot.imageUrl);
        if (shot) {
            shot.imageUrl = '';
            shot.imageName = '';
            shot.imageId = '';
            if (shot.firstFrameRequest?.state !== 'pending') shot.firstFrameRequest = undefined;
        }
    }
    // ── 绘图页「加入分镜」批量带入（F4：逐镜确认 + 如实汇报；实现已下沉 useShotImport）──
    async function runImportFromDrawing(visit: number) {
        // 整批带入期间，不能将已经显示的前几镜当作全部镜头提交。
        frameUploads.value++;
        const outcome = await importShotsFromDrawing().finally(() => { frameUploads.value--; });
        if (!outcome || !workspaceCurrent(visit))
            return;
        const parts = [t('importOutcomeShots', { count: outcome.imported }), t('importOutcomeFramesReady', { count: outcome.framesReady })];
        if (outcome.framesPending)
            parts.push(t('importOutcomeFramesPending', { count: outcome.framesPending }));
        if (outcome.charactersFailed)
            parts.push(t('importOutcomeCharactersFailed', { count: outcome.charactersFailed }));
        batchError.value = parts.join(t('listSeparator')) + t('sentenceEnd');
        aiFlowStep.value = 0;
    }
    // ── 分镜草稿持久化（2026-09-06 体验报告 F1）────────────────────────────────
    // 切模式保留缓存实例；真正卸载后恢复镜头文本、身份锚点和参考卡元信息。
    // 首帧图只存耐久图片 ID，恢复时从原图重挂载，不以受控上传名作为恢复凭据。
    const { restoreShotsDraft, persistShotsDraft, beginShotSubmission, finishShotSubmission, recoverShotSubmission } = useShotDraft({
        aspectRatio, quality, steps, nativeH3Steps: h3.choice, h3LightVae: h3.lightVae, linkLastFrame, identityCard, referenceCards, shots,
        batchError, selectCardCharacter, retryPendingFrames, retryReferences, getShotSubmission, restoreShotSubmission,
    });
    const { importScenarioActs, pendingScenarioCount, scenarioImportBlocked } = useScenarioShotImport({ shots, active: routeActive, batchError, persistShotsDraft, referenceCards, adoptOutfitProse,
        selectCharacter: (id, index, outfit) => selectCardCharacter(id, index, outfit, workspaceAbort.signal) });
    function retryScenarioImport() {
        if (!restoreReady || workspaceRead || !workspaceCurrent(workspaceVisit) || batchActive.value || submitting.value || scenarioImportBlocked.value) return;
        importScenarioActs();
    }
    /** 整批任务重连（F1）：离页不中断服务端批次，回来按 batchId 接回真实进度。 */
    async function reconnectShotsBatch() {
        const visit = workspaceVisit;
        const requestedBatch = typeof route.query.batch === 'string' ? route.query.batch : '';
        await reconnectBatch(requestedBatch);
        if (!workspaceCurrent(visit)) return;
    }

    async function retryBatchRead() {
        if (!batchReadRetryable.value || batchReading.value || submitting.value || cancelling.value || retrying.value || concating.value) return;
        await reconnectShotsBatch();
    }
    watch(() => route.query.batch, () => {
        if (route.path === '/video-studio') void reconnectShotsBatch();
    });
    function resumeWorkspace() {
        if (!restoreReady || !workspaceCurrent(workspaceVisit) || workspaceRead) return;
        const visit = workspaceVisit;
        workspaceRead = (async () => {
            await runImportFromDrawing(visit);
            if (!workspaceCurrent(visit)) return;
            await importScenarioActs();
            routeReady.value = true;
            await reconnectShotsBatch();
        })().catch(error => { if (workspaceCurrent(visit)) batchError.value = error instanceof Error ? error.message : t('workspaceRestoreFailed'); }).finally(() => {
            workspaceRead = null;
            // Keep one import owner until it settles; a quick return then resumes the new visit.
            if (workspaceVisit !== visit) resumeWorkspace();
        });
    }
    onMounted(() => {
        void restoreShotsDraft().then(() => { if (!workspaceDisposed) { restoreReady = true; resumeWorkspace(); } });
    });
    const directoryFailed = computed(() => sceneStore.metaFailedFiles.has('popular-directory.json'));
    const readCharacters = () => sceneStore.loadCharacterDirectory().catch(() => {});
    watch([routeActive, () => sceneStore.version], () => { if (routeActive.value) void readCharacters(); }, { immediate: true });
    onBeforeUnmount(() => {
        workspaceDisposed = true; workspaceVisit++; workspaceAbort.abort(); stopFramesRuntime();
        for (const selected of framePickers.values()) selected.release();
        cancelFrameRequests(); stopStoryboard();
        routeLoad?.abort(); routeActive.value = false;
        // 批量轮询与 disposed 标记归 useShotBatchMachine；这里只释镜头首帧 blob URL。
        shots.value.forEach((shot) => {
            if (shot.imageUrl)
                URL.revokeObjectURL(shot.imageUrl);
        });
    });
    async function openProjectImport() {
        try {
            if (!persistShotsDraft()) throw new Error(t('saveCurrentDraftFirst'));
            await confirmShotDraft();
            await router.push({ path: '/studio-projects', query: { import: 'storyboard' } });
        } catch (error) { batchError.value = error instanceof Error ? error.message : t('draftHandoffFailed'); }
    }
    return {
setFrameInput, openProjectImport,
        h3Ready, h3Model, nativeVideo, nativeH3Steps: h3.choice, h3LightVae: h3.lightVae, h3DefaultSteps: h3.defaultSteps, h3Issue: h3.issue,
        aspectRatio, quality, linkLastFrame, steps,
        identityCard, loadingRefAssets, loadingRefCardIndex, referenceCards, profileFailed, retryCardProfile, pendingScenarioCount, scenarioImportBlocked, retryScenarioImport, batchActive, addReferenceCard, onCardCharacterSelected,
        popularCharacters, directoryFailed, readCharacters, removeReferenceCard, getCharOutfits, switchCardOutfit, removeReference, pickReference,
        setReferenceInput, onReferencePicked, retryReferences, shots, addShot,
        ...storyboard, firstFrameBusy, generateFirstFrames,
        firstFrameProgress, aiBusy, runAiRewrite, runAiPolish, scriptBusy, scriptNote, scriptOpen,
        reviewBusy, runAiReview, aiSnapshot, restoreAiSnapshot, polishSnapshot, restorePolishSnapshot,
        clearShots, aiNote, flowHint, reviewIssues, applyReviewSuggestion, shotIssueCount,
        serverShot, shotStatusLabel, moveShot, removeShot, dialogueBusy, runAiDialogue,
        dialogueIndex, dialogueOptions, applyDialogueOption, cameraOptions, motionOptions, pickFrame,
        retryShotFrame, clearFrame, onFramePicked, retryShotAt, scriptStory, scriptCount,
        scriptTotal, runAiScript, canSubmit, submitTitle, submitDescription, cancelling,
        cancelBatch, cancelOriginalRequest, batch, retryAllFailed, canConcat, concating, concatBatch,
        submitBatch, submitting, retrying, batchError, batchReadError, batchReading, batchReadRetryable, batchRecoveryPending, batchSelectionPending, requestPending, retryBatchRead, batchStatusLabel, progressPercent,
    };
}
