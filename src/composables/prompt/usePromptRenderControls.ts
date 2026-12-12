import { computed, type Ref } from 'vue'
import type { UseDirectorEngineInput, useDirectorEngine } from '@/composables/scene/useDirectorEngine'
import { popularAnimaIssue } from '@/composables/generation/animaRequest'
import { isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import type { DrawEngine } from '@/storage/settingsRepository'
import { BUSY_HINT } from './promptPanelBindings'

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
