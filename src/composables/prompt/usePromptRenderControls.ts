import { computed, type Ref } from 'vue'
import type { UseDirectorEngineInput, useDirectorEngine } from '@/composables/scene/useDirectorEngine'
import { popularAnimaIssue } from '@/composables/generation/animaRequest'
import { isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import type { DrawEngine } from '@/storage/settingsRepository'
import { BUSY_HINT } from './promptPanelBindings'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

type RenderControlInputs = Pick<UseDirectorEngineInput, 'pb' | 'sdSize' | 'drawEngine' | 'animaState' | 'livePrompt'>;

export function usePromptRenderControls({ pb, sdSize, drawEngine, animaState, livePrompt }: RenderControlInputs,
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
            pb.flash(tComposablesPrompt('prcRecommendedRestored'));
        } else {
            pb.flash(tComposablesPrompt('prcNoRecommendedPreset'));
        }
    }
    function engineTitle(engineName: DrawEngine) {
        if (generationBusy.value) return BUSY_HINT.value;
        if (engineName === 'sd') return tComposablesPrompt('prcLegacySdViewOnly');
        if (!pb.isPopular && pb.char === 'triad' && !supportsDualCharacter(engineName)) {
            return tComposablesPrompt('plEngineNoTriad');
        }
        return undefined;
    }
    const generateBlockReason = computed(() => {
        if (drawEngine.value === 'sd') return tComposablesPrompt('prcLegacySdSwitchEngine');
        if (!livePrompt.value) return tComposablesPrompt('prcPickSceneOrStory');
        if (drawEngine.value === 'anima' && pb.castRequiresNoLora && !currentCapabilities.value.noLora)
            return tComposablesPrompt('prcMultiCastNeedsNoLora');
        if (!engineOnline.value) return engineStatusText.value;
        if (pb.isUnbound && !currentCapabilities.value.noLora) return tComposablesPrompt('prcNoCharNeedsNoLora');
        if (pb.subject.kind === 'popular' && !pb.castRequiresNoLora) {
            const state = animaState.value;
            const model = state.models.find(item => item.id === state.modelId);
            const issue = popularAnimaIssue(pb.subject.characterId, state, currentCapabilities.value.noLora, isNoLoraNativeAnimaModel(model));
            if (issue) return issue;
        }
        if (drawEngine.value === 'anima' && !pb.castRequiresNoLora && !pb.isPopular && !pb.isUnbound) {
            if (pb.char === 'triad' && !currentCapabilities.value.dualCharacter) return tComposablesPrompt('prcModelNoDual');
            if (currentCapabilities.value.lora && currentCapabilities.value.characterIdentity && (animaState.value.characterLoraEnabled === false ? !currentCapabilities.value.noLora : !animaState.value.loraId))
                return animaState.value.characterLoraEnabled === false ? tComposablesPrompt('prcNoLoraUnsupported') : tComposablesPrompt('prcMissingCharLora');
        }
        return '';
    });
    return { genBarSize, animaBarSizes, resetSdParams, engineTitle, generateBlockReason };
}
