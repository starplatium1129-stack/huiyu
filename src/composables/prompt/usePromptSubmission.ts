import { computed, ref, watch } from 'vue'
import { settingsRepository, DRAW_ENGINE_SETTING, STARTER_MODEL_SETTING, type DrawEngine } from '@/storage/settingsRepository'
import { readDrawingSettings } from '@/storage/drawingSettings'
import { useAnimaSession } from '@/composables/generation/useAnimaSession'
import { captureResultContext as snapshotResultContext } from '@/utils/resultContext'
import type { AnimaResultContext } from '@/types/anima'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'

type SessionCallbacks = Pick<Parameters<typeof useAnimaSession>[0],
    'getRequest' | 'getRestoreOwner' | 'activateResult' | 'restoreResult' | 'onResult'>

// The session owns submission and receipt recovery. Resolve the current recipe only at submit time.
export function usePromptSubmission(pb: ReturnType<typeof usePromptBuilderStore>, callbacks: SessionCallbacks) {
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
        ...callbacks,
        getSubmitContext: captureResultContext,
        flash: message => pb.flash(message),
        preferredSize: () => pb.lastRecommendedSize,
    });
    const { state: animaState, patchState: patchAnimaState, syncCharacter: syncAnimaCharacter, refreshBackend: refreshAnimaBackend } = animaSession
    const starterModel = settingsRepository.get(STARTER_MODEL_SETTING);
    if (starterModel && drawEngine.value === 'anima' && !readDrawingSettings('anima')) patchAnimaState({ modelId: starterModel });
    watch(animaCastActive, () => {
        syncAnimaCharacter();
        void refreshAnimaBackend();
    });
    return { drawEngine, resultContext, animaCastActive, animaSession }
}
