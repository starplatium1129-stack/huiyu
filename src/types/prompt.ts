import type { InterrogateAssistLayout, InterrogateSubjectMode, KreaStyleLoraSelection } from './generation.ts'
import type { AnimaPromptRegion, AnimaSketchControl } from './anima'

export type PromptFamily = 'sd' | 'anima' | 'krea2'

export type CastFormation = 'row' | 'close' | 'staggered'
export type CastGender = 'girl' | 'boy' | 'other'

export interface CastMember {
  source: 'studio' | 'popular' | 'custom'
  characterId: string
  outfitId: string
  outfitExplicit?: boolean
  outfitPrompt?: string
  name?: string
  appearance?: string
  gender?: CastGender
  action?: string
}

interface MossPromptSubject {
  name?: string
  caption: string
  side?: MossLayoutSide
  identityCaption?: string
  outfitCaption?: string
  outfitExplicit?: boolean
  action?: string
}

export interface PromptSceneContext {
  compositionIntent?: import('./scene').BlueprintCompositionIntent
  title?: string
  category?: string
  tags?: string[]
  location?: string
  time?: string
  timeOfDay?: string
  weather?: string
  camera?: string
  lighting?: string
  emotion?: string
  rating?: string
  recommendedSize?: string
  usage?: string[]
  /** Authored Anima caption for the visible moment, atmosphere and spatial/prop relationships. */
  animaCaption?: string
  /** Original scene prose retained independently for Krea. */
  promptProse?: string
  /** Explicit appearance variant for this scene; replaces the default identity anchors. */
  identityTokensOverride?: string[]
  identityProseOverride?: string
}

export interface PromptPlan {
  /** Free-subject inputs must not invent a woman, a solo count or an empty scene. */
  freeSubject?: boolean
  mossLayout?: {
    compositionIntent?: PromptSceneContext['compositionIntent']
    subjects?: readonly MossPromptSubject[]
    castLayout?: boolean
    formation?: CastFormation
    interaction?: string
    characterBox?: import('./scene').NormalizedBox
    objects?: readonly import('./scene').BlueprintMossObject[]
    referenceIdentityTerms?: string[]
    referenceLayout?: {
      layout: import('./generation').InterrogateAssistLayout
      boundSubject?: boolean
      explicitOutfit?: boolean
    }
  }
  animaCast?: { tags: string[][]; direction: string }
  quality: string[]; rating: string[]; identity: string[]; exactControls: string[]
  /** Name/alias classification only; appearance and outfit tokens stay in ordinary tags. */
  characterTokens: string[]
  /** Separate work tags, emitted after character names for Anima. */
  copyrightTokens: string[]
  /** 模型原生画师标签：WAI 原始 Danbooru tag / Anima @artist。 */
  artists: string[]
  preserveTokens: string[]
  sceneVisualFragments: string[]; emotion: string[]; camera: string[]; lighting: string[]; palette: string[]
  /** Explicit selection origin; absent only for callers using the legacy value-based fallback. */
  cameraSource?: 'scene' | 'manual'
  lightingSource?: 'scene' | 'manual'
  /** Source lighting metadata distinguishes unchanged defaults from a director override. */
  authoredLighting?: string
  composition: string[]; manual: string[]; negative: string[]; visualDescription: string
  /** Krea 风格配方前置短语（lead），渲染时放最前。 */
  style: string[]
  /** 后置媒介词（medium），渲染时放散文段末尾。 */
  medium: string
  /** 主体散文（自然语言渲染器原样织入，避免逗号切碎）。 */
  subjectProse: string
  /** 已选择服装的自然语言描述；热门角色不得被场景覆盖。 */
  outfitProse: string
  /** 环境散文（自然语言渲染器使用 blueprint.promptProse 原样织入）。 */
  sceneProse: string
  /** 工作室场景的显式正文、外貌变体与导演上下文。 */
  scene: PromptSceneContext | null
  /** Krea 的自然语言画师风格短语。 */
  artistProse: string
}

export type DirectorControlKey = 'shot' | 'lighting' | 'composition' | 'colorMood'
export type DirectorControlSource = 'scene' | 'manual'
export type DirectorControlSources = Partial<Record<DirectorControlKey, DirectorControlSource>>
export type DirectorControlValues = Partial<Record<DirectorControlKey, string | null>>

export type CharKey = 'nene' | 'natsume' | 'triad' | 'none'
export type DrawEngine = 'sd' | 'anima' | 'krea2'

/** 历史字段为可序列化数据；快照不依赖 Vue 的响应式类型。 */
type SnapshotValue<T> = T extends object ? { readonly [K in keyof T]: SnapshotValue<T[K]> } : T
export type HistorySnapshot = SnapshotValue<Partial<HistoryEntry>>

export type HistoryEntry = ArtworkCastSnapshot & {
  referenceInput?: DraftReferenceInput | null
  storyOrigin?: import('./scene').StoryOrigin
  id: string | number; timestamp: number; character: string
  scene: string | null; sceneTitle: string | null
  story: string; visualDescription?: string; prompt: string; negative: string; seed: number
  /** 原始负面输入；与包含模型默认词的 negative 快照分开保存。 */
  negativeCustom?: string
  emotion: string[]; shot: string | null; lighting: string | null
  composition: string | null; colorMood: string | null
  directorSources?: DirectorControlSources
  manual_tags: string[]; lora: string | null
  cfg: number | string; steps: number | string; sampler: string
  scheduler: string; checkpoint: string; size: string
  engine?: DrawEngine; profile?: string; model?: string
  provider?: 'comfy' | 'webui' | 'native'
  loraId?: string | null; loraStrength?: number | null
  loras?: ReadonlyArray<{ id: string; strength: number }>
  preview?: boolean
  /** 成片真实像素；size 只是保存时下拉框的值，作品册排版以这两个为准 */
  width: number | null; height: number | null
  rating: Record<string, number>; favorite: boolean; notes: string
  image_id: string; image_url: string; version: number
  parent_id: string | number | null; project: string
  /** 热门角色无 LoRA 创作模式（旧历史缺省 studio，向后兼容）。 */
  subject?: 'studio' | 'popular'
  characterId?: string
  outfitId?: string
  outfitExplicit?: boolean
  outfitOverride?: DraftOutfitOverride | null
  blueprintId?: string | null
  noLora?: boolean
  /** 生成时实际使用的 Krea Style LoRA id；旧历史缺省无 Style LoRA。 */
  styleLoraId?: string | null
  styleLoraStrength?: number
  styleLoras?: ReadonlyArray<KreaStyleLoraSelection>
  kreaStyleRecipeId?: string
  /** 专家模式选中的模型原生画师风格 id，最多两位。 */
  artistStyleIds?: string[]
  /** 2026-08-29 修复：高清修复（SD hires）与脸部修复等生成参数此前未保存，
   *  作品册无法回显「开了 hires」；旧条目缺省 undefined（展示为「—」）。 */
  hiresFix?: boolean
  hiresScale?: number
  hiresUpscaler?: string
  hiresSteps?: number
  hiresCfg?: number
  hiresDenoise?: number
  faceDetailer?: boolean
  sketchControl?: AnimaSketchControl
  sketchControlModel?: { file: string; sha256: string; source: string }
  regions?: AnimaPromptRegion[]
}

export interface Selections {
  emotion: string[]; shot: string | null
  lighting: string | null; composition: string | null
}

export interface HistoryRecipeParts {
  style: boolean
  camera: boolean
  prompts: boolean
  parameters: boolean
}

export type HistoryReuseSelection = 'full' | HistoryRecipeParts

/** Actual completed request, kept as provenance; reusable scenes still compile anew. */
export interface GeneratedRecipe {
  version: 1
  engine: DrawEngine
  prompt: string
  negative: string
  parameters: HistorySnapshot
}

export interface PromptPart {
  cls?: 'q' | 'c' | 't' | 'l' | 'n' | 'p'
  text: string
  [key: string]: unknown
}

export type PromptEngine = 'sd' | 'anima' | 'krea2'

/**
 * 引擎/底模能力表：把“这个引擎能不能做 X”从散落硬编码收敛成数据驱动。
 * 后端 AnimaOption.capabilities 是运行时模型白名单；这里作为前端统一视图，
 * 由引擎默认值 + data/presets.json 的 profile.capabilities + 后端模型能力合并。
 */
export interface DrawCapabilities {
  /** 是否支持/接受负向 Prompt（Krea2 恒 false） */
  negative: boolean
  /** 是否支持角色/通用 LoRA */
  lora: boolean
  /** 是否支持无 LoRA 直出模式 */
  noLora: boolean
  /** 是否支持角色身份锁定（character 字段 / 角色 LoRA） */
  characterIdentity: boolean
  /** 是否支持双人（triad）身份构图 */
  dualCharacter: boolean
  /** 是否支持 hires 高清放大 */
  hires: boolean
  /** 是否支持 TeaCache 加速（Anima 专有） */
  teaCache: boolean
  /** 是否支持权重语法 (tag:1.2) / BREAK 标签流 */
  weightSyntax: boolean
  /** Prompt 最终下发格式 */
  promptFormat: 'danbooru' | 'anima-tags' | 'natural-language'
  /** 实验性标记（UI 展示 / 默认门控） */
  experimental: boolean
}

export interface ModelProfile {
  id?: string
  name?: string
  engine?: PromptEngine
  model_id?: string
  tag_style?: 'underscore' | 'space'
  lora_in_prompt?: boolean
  lora_id?: string
  lora_name?: string
  lora_strength?: number
  exact_tokens?: string[]
  exact_prefixes?: string[]
  match?: string[]
  quality_prefix?: string
  /** prefix（默认）：质量词前置；suffix：质量与氛围增强词放在标签段末尾（贴合部分 MIAOKA 作者习惯）。 */
  quality_position?: 'prefix' | 'suffix'
  negative_prefix?: string
  negative_mode?: 'merge' | 'replace'
  negative_replace_scope?: 'boilerplate' | 'all'
  /** prompt: use authored rating tokens; do not derive positive or negative tags from scene metadata. */
  rating_mode?: 'scene' | 'prompt'
  rating_all?: string
  rating_r15?: string
  rating_r18?: string
  sampler?: string
  scheduler?: string
  steps?: number
  cfg?: number
  size?: string
  hires_fix?: boolean
  hires_steps?: number
  hires_scale?: number
  hires_upscaler?: string
  hires_denoising_strength?: number
  /** Profile 级能力覆盖（未声明时回退引擎默认能力表） */
  capabilities?: Partial<DrawCapabilities>
  [k: string]: unknown
}

export interface LoraMeta {
  name?: string
  strength?: { default?: number; min?: number; max?: number }
  recommended_weight?: { portrait?: number; fullbody?: number; complex_scene?: number }
  [k: string]: unknown
}

/** Content owned by the active reference picture. User-owned tags are excluded. */
export interface DraftReferenceInput {
  tags: string[]
  /** Original interrogation data. The adopted tags retain their existing edit ownership. */
  rawTags?: string[]
  rawCaption?: string
  sourceIdentityTerms?: string[]
  subjectMode?: InterrogateSubjectMode
  /** A real picture caption. Derived PixAI tag summaries never enter this layer. */
  caption?: string
  /** Earlier engine workflows place the source caption directly in the editable description. */
  captionInEditor?: boolean
  /** Normalized visual layout regions extracted by vision assist for MOSS. */
  layout?: InterrogateAssistLayout
  /** Model categories retained for ordering, including names absent from the local catalogue. */
  characterTokens?: string[]
  copyrightTokens?: string[]
}

export type PromptCastSnapshot = {
  coStars?: CastMember[]
  castFormation?: CastFormation
  castInteraction?: string
  leadCast?: CastMember
  leadPosition?: number
}

export type ArtworkCastSnapshot = PromptCastSnapshot & {
  coStarIds?: string[]
}

export interface DraftOutfitOverride {
  tokens: string[]
  replaced: string | null
  presetId?: string
  label?: string
  prose?: string
  suppressedTags?: string[]
}

export type MossLayoutSide = 'left' | 'right'
