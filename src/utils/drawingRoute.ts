import { endfieldAnimaBinding } from '@/utils/loraCatalog'

export type ManagedDrawEngine = 'sd' | 'anima' | 'krea2'
export type ManagedPromptFormat = 'danbooru' | 'anima-tags' | 'natural-language'
export type StudioCharacter = 'nene' | 'natsume' | 'triad' | 'none'

export interface DrawingRouteInput {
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
    label: '宁宁 V21',
  }),
  natsume: Object.freeze({
    loraId: 'L_NAT_V21_ANIMA',
    generationCharacter: 'natsume' as const,
    label: '夏目 V21',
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
        title: '热门角色细节增强路线',
        summary: 'Krea 2 · 社区增强链路 · 细节补丁与锐化',
        reasons: [
          '按角色资料使用推荐底模，系统自动整理为自然语言画面描述',
          '启用社区验证的 Krea2T-Enhancer 细节补丁与 RCAS 锐化',
          'er_sde 配 8 步 Turbo，实测出图速度与原标准链路持平',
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
      title: binding ? '角色 LoRA 高质路线' : '热门角色通用高质路线',
      summary: `MiaoMiao Harem v1.6 · 模型原生标签 · ${binding ? '角色专属 LoRA' : '无角色 LoRA'}`,
      reasons: [
        binding ? '自动采用当前角色绑定的 LoRA' : '热门角色不混入宁宁或夏目的 LoRA',
        '身份、服装和场景蓝图由系统组合',
      ],
      experimental: false,
    }
  }

  if (input.character === 'none') {
    return {
      id: 'unbound-anima', engine: 'anima', modelId: animaModelId, loraId: '',
      generationCharacter: null, promptFormat: 'anima-tags', title: '自由画面',
      summary: '不绑定角色 · 保留参考图内容',
      reasons: ['不加载角色 LoRA，不添加角色与服装设定', '反推词条保留人物、人数、服装和背景'],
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
      title: '旧双人配方',
      summary: 'WAI v17 · Danbooru 标签 · 宁宁/夏目双 LoRA',
      reasons: [
        '双角色身份需要同时加载两套 LoRA',
        '可查看已有双人作品并沿用画风、镜头与提示词',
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
    title: '角色高质量路线',
    summary: `MiaoMiao Harem v1.6 · ${useLora ? studio.label : '无角色 LoRA'} · 模型原生标签`,
    reasons: [
      useLora ? '优先使用当前角色已验证的高质量 LoRA' : '通过角色与作品标签描述人物身份',
      '采用 MiaoMiao v1.6 对应的模型 profile 与角色设定',
      '底模、Prompt 结构和稳定参数自动保持一致',
    ],
    experimental: false,
  }
}

export function promptFormatLabel(format: ManagedPromptFormat): string {
  if (format === 'danbooru') return 'Danbooru 标签'
  if (format === 'natural-language') return '自然语言画面描述'
  return 'Anima 模型原生标签'
}
