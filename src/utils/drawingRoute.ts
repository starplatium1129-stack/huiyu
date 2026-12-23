import { endfieldAnimaBinding } from '@/utils/loraCatalog'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

type ManagedDrawEngine = 'sd' | 'anima' | 'krea2'
type ManagedPromptFormat = 'danbooru' | 'anima-tags' | 'natural-language'
type StudioCharacter = 'nene' | 'natsume' | 'triad' | 'none'

interface DrawingRouteInput {
  subjectKind: 'studio' | 'popular'
  character: StudioCharacter
  characterLoraEnabled?: boolean
  popularCharacterId?: string | null
  recommendedModelId?: string | null
  preferSdCpp?: boolean
}

export interface DrawingRouteRecommendation {
  id: 'studio-single' | 'studio-dual' | 'popular-anima' | 'popular-krea-detail' | 'unbound-anima'
  engine: ManagedDrawEngine
  modelId: string
  loraId: string
  generationCharacter: 'nene' | 'natsume' | null
  promptFormat: ManagedPromptFormat
  title: string
  summary: string
  reasons: readonly string[]
  experimental: boolean
}

const STUDIO_LORA = Object.freeze({
  nene: Object.freeze({
    loraId: 'L_NENE_V21_ANIMA',
    generationCharacter: 'nene' as const,
    get label() { return tUtilsDrawing('routeNeneV21') },
  }),
  natsume: Object.freeze({
    loraId: 'L_NAT_V21_ANIMA',
    generationCharacter: 'natsume' as const,
    get label() { return tUtilsDrawing('routeNatsumeV21') },
  }),
})

/**
 * 场景模式只表达创作意图，技术路线由这里统一决定。
 * 新增 ComfyUI 工作流时应注册成新的受控路线，不把节点或 Prompt 语法暴露给用户。
 */
export function recommendDrawingRoute(input: DrawingRouteInput): DrawingRouteRecommendation {
  const animaModelId = input.preferSdCpp ? 'anima-miaomiao-v1.6-sdcpp' : 'anima-miaomiao-v1.6'
  if (input.subjectKind === 'popular') {
    if (input.recommendedModelId === 'krea2-turbo-fp8') {
      // 2026-08-23 链路替换：实测社区增强链路与原标准链路出图时间一致，
      // 原 euler 标准路线退役，Krea 2 推荐固定走增强链路（网关侧已无关闭开关）。
      return {
        id: 'popular-krea-detail',
        engine: 'krea2',
        modelId: 'krea2-turbo-fp8',
        loraId: '',
        generationCharacter: null,
        promptFormat: 'natural-language',
        title: tUtilsDrawing('routePopularKreaTitle'),
        summary: tUtilsDrawing('routePopularKreaSummary'),
        reasons: [
          tUtilsDrawing('routePopularKreaR1'),
          tUtilsDrawing('routePopularKreaR2'),
          tUtilsDrawing('routePopularKreaR3'),
        ],
        experimental: true,
      }
    }
    const binding = endfieldAnimaBinding(input.popularCharacterId, 'anima', animaModelId)
    return {
      id: 'popular-anima',
      engine: 'anima',
      modelId: animaModelId,
      loraId: binding?.loraId ?? '',
      generationCharacter: null,
      promptFormat: 'anima-tags',
      title: binding ? tUtilsDrawing('routePopularAnimaLoraTitle') : tUtilsDrawing('routePopularAnimaGeneralTitle'),
      summary: binding ? tUtilsDrawing('routePopularAnimaLoraSummary') : tUtilsDrawing('routePopularAnimaNoLoraSummary'),
      reasons: [
        binding ? tUtilsDrawing('routePopularAnimaLoraR1') : tUtilsDrawing('routePopularAnimaNoLoraR1'),
        tUtilsDrawing('routePopularAnimaR2'),
      ],
      experimental: false,
    }
  }

  if (input.character === 'none') {
    return {
      id: 'unbound-anima', engine: 'anima', modelId: animaModelId, loraId: '',
      generationCharacter: null, promptFormat: 'anima-tags', title: tUtilsDrawing('routeFreeTitle'),
      summary: tUtilsDrawing('routeFreeSummary'),
      reasons: [tUtilsDrawing('routeFreeR1'), tUtilsDrawing('routeFreeR2')],
      experimental: false,
    }
  }
  if (input.character === 'triad') {
    return {
      id: 'studio-dual',
      engine: 'sd',
      modelId: 'waiIllustriousSDXL_v170',
      loraId: '',
      generationCharacter: null,
      promptFormat: 'danbooru',
      title: tUtilsDrawing('routeDualTitle'),
      summary: tUtilsDrawing('routeDualSummary'),
      reasons: [
        tUtilsDrawing('routeDualR1'),
        tUtilsDrawing('routeDualR2'),
      ],
      experimental: false,
    }
  }

  const studio = STUDIO_LORA[input.character]
  const useLora = input.characterLoraEnabled !== false
  return {
    id: 'studio-single',
    engine: 'anima',
    modelId: animaModelId,
    loraId: useLora ? studio.loraId : '',
    generationCharacter: studio.generationCharacter,
    promptFormat: 'anima-tags',
    title: tUtilsDrawing('routeSingleTitle'),
    summary: tUtilsDrawing('routeSingleSummary', { lora: useLora ? studio.label : tUtilsDrawing('routeNoLora') }),
    reasons: [
      useLora ? tUtilsDrawing('routeSingleLoraR1') : tUtilsDrawing('routeSingleNoLoraR1'),
      tUtilsDrawing('routeSingleR2'),
      tUtilsDrawing('routeSingleR3'),
    ],
    experimental: false,
  }
}

export function promptFormatLabel(format: ManagedPromptFormat): string {
  if (format === 'danbooru') return tUtilsDrawing('promptFormatDanbooru')
  if (format === 'natural-language') return tUtilsDrawing('promptFormatNatural')
  return tUtilsDrawing('promptFormatAnima')
}
