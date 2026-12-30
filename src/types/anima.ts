import type { AnimaPhase, AnimaJobMetadata } from './generation'
import type { HistorySnapshot } from './prompt'

export type { AnimaPhase, AnimaJobMetadata } from './generation'

export interface AnimaPublicJob {
  upstreamSettled?: boolean
  unknown?: boolean
  provider?: 'comfy' | 'native'
  id: string
  status: 'queued' | AnimaPhase
  progress?: number | null
  previewVersion?: string
  previewDataUrl?: string | null
  elapsedSeconds?: number
  progressText?: string
  currentNode?: string | null
  seed: number
  resultAvailable: boolean
  resultUrl: string | null
  metadata?: AnimaJobMetadata
  error: string | null
  code: string | null
}

export interface ComfyNodeReadiness {
  state: 'ready' | 'missing' | 'unknown'
  required: string[]
  missing: string[]
}

export interface AnimaSizeLimits {
  min: number
  max: number
  step: number
  maxPixels: number
}

export interface AnimaOption {
  id: string
  label?: string
  name?: string
  character?: string
  characters?: string[]
  compatibleModels?: string[]
  preview?: boolean
  validation?: string
  available?: boolean
  zeroPython?: boolean
  unavailableReason?: string | null
  nodeReadiness?: ComfyNodeReadiness
  family?: 'anima' | 'krea2'
  profileId?: string
  /** Front-end catalog metadata for locally discovered custom resources. */
  custom?: boolean
  source?: string
  parameterCount?: string
  triggerWords?: string[]
  trigger_words?: string[]
  defaults?: Record<string, unknown>
  teaCacheProfile?: {
    support: 'experimental-candidate' | 'builtin-anima' | 'sd-cpp-easycache'
    readiness: 'profile-files-only' | 'missing' | 'builtin'
    policy?: 'builtin-anima' | 'sd-cpp-easycache'
    validation: 'on-load'
  }
  capabilities?: { negative: boolean; lora: boolean; noLora?: boolean; img2img?: boolean; mask?: boolean; automaticMask?: boolean; teaCache?: boolean; hires?: boolean; hiresOnly?: boolean; hiresUpscalers?: string[]; rcas?: boolean; weightSyntax?: boolean; characterIdentity: boolean; experimental: boolean;
    fixedSampling?: boolean; regionalPrompting?: boolean; sketchControl?: boolean; sketchControlStatus?: { available: boolean; reason?: string | null; file?: string; source?: string }; customSize?: AnimaSizeLimits }
  sizes?: string[]
}

interface KreaStyleLoraOption {
  id: string
  label?: string
  trigger: string
  recommendedStrength: number
  available: boolean
}

export interface AnimaResult {
  url: string
  blob: Blob
  metadata: AnimaJobMetadata
}

/**
 * 出图提交时冻结的创作上下文（2026-09-06 体验报告 F3）。
 *
 * 结果在画布停留期间用户可能继续改表单（换角色/蓝图/故事）；跨页交接
 * （出视频/加入分镜）与历史入册必须跟随「这张图是谁」，而非当前表单。
 */
export interface AnimaResultContext {
  /** Source artwork for inpainting; null explicitly means an external/unarchived image. */
  parentId?: string | number | null
  history?: HistorySnapshot
  /** 热门角色 id；工作室角色为空串。 */
  characterId?: string
  /** 服装形态 id；无/不适用为 null。 */
  outfitId?: string | null
  blueprintId?: string | null
  sceneId?: string | null
  story?: string
  noLora?: boolean
  /** 工作室角色（nene/natsume/triad）；恢复临时成片时据此还原引擎守卫前置。 */
  char?: string
}

export interface AnimaGenerationState {
  phase: AnimaPhase
  provider?: 'comfy' | 'native'
  automaticMaskAvailable?: boolean
  automaticMaskStatus?: ComfyNodeReadiness
  /** Undefined is unconfirmed; null confirms that Auto will use Latent. */
  autoHiresModel?: string | null
  backendStatus?: string
  /** ComfyUI 当前只通过轮询提供阶段；未知采样步数时保持 null，禁止伪造百分比。 */
  progress: number | null
  previewDataUrl?: string | null
  elapsedSeconds: number
  progressText: string
  currentNode: string | null
  online: boolean
  managedStartAvailable?: boolean
  checkMsg: string
  models: AnimaOption[]
  loras: AnimaOption[]
  /** Unfiltered gateway LoRA availability list used by cross-character batch recipes. */
  allLoras?: AnimaOption[]
  styleLoras: KreaStyleLoraOption[]
  styleLoraId: string
  styleLoraStrength: number
  secondaryStyleLoraId: string
  secondaryStyleLoraStrength: number
  kreaStyleRecipeId: string
  prompt: string
  negative: string
  modelId: string
  loraId: string
  /** User preference for studio characters; omitted in older saved settings. */
  characterLoraEnabled?: boolean
  loraStrength: number
  family: 'anima' | 'krea2'
  width: number
  height: number
  steps: number
  cfg: number
  sampler: string
  scheduler: string
  seed: number | null
  hiresFix?: boolean
  hiresScale?: number
  hiresDenoise?: number
  hiresSteps?: number
  hiresCfg?: number
  hiresUpscaler?: 'Auto' | 'Latent' | '2x-AnimeSharpV2_MoSR_Sharp' | '4xNomos2_hq_mosr' | 'kandinsky-imagesr-2b' | 'seedvr2-3b-int8' | 'seedvr2-7b-int8' | 'Remacri' | '4x-UltraSharp'
  /** Native: omitted selects an accepted matching profile automatically; false disables; true requires one. */
  teaCache?: boolean
  teaCacheThresh?: number
  job: AnimaJobMetadata | null
  result: AnimaResult | null
  /** 当前结果对应的提交时冻结上下文（F3）；无结果/旧数据为 null。 */
  resultContext?: AnimaResultContext | null
  statusText: string
  errorMsg: string
  /**
   * 失败时的分类报告（2026-08-30 UX 审计）。Anima / Krea 2 此前直出 ComfyUI
   * 的英文技术串，用户既看不懂也没有重试入口；现在与 SD 路径共用同一套分类
   * 器，标题与建议给中文，原始串折进 details。成功与取消时置空。
   */
  errorReport: SDErrorReport | null
}

export interface AnimaSketchControl {
  image: string
  strength: number
  start: number
  end: number
}
export interface AnimaPromptRegion {
  id: string
  prompt: string
  x: number
  y: number
  width: number
  height: number
}
export interface AnimaCompositionRequest {
  sketchControl?: AnimaSketchControl
  regions?: AnimaPromptRegion[]
}
export interface AnimaCompositionCapabilities {
  regionalPrompting?: boolean
  sketchControl?: boolean
  sketchControlStatus?: { available: boolean; reason?: string; file?: string; source?: string }
}
export type AnimaRegionPreset = 'left' | 'right' | 'top' | 'bottom' | 'center'

export type AnimaAcceleration = 'auto' | 'native' | 'compiled-fused' | 'sage' | 'compiled-sage' | 'compiled-fused-sage'

export interface AccelerationCapabilities {
  recommended: Exclude<AnimaAcceleration, 'auto'>
  available: AnimaAcceleration[]
  compiledFused: boolean
  sage: boolean
  triton: boolean
  computeCapability: [number, number] | null
}

// SD 出图错误分类与恢复建议 — 从重构前 tools/sd-error.js 迁移
// 目的：失败时给出可执行的下一步，而不是丢一句 "生成失败"

export type SDErrorKind =
  | 'cancelled' | 'oom' | 'lora' | 'model' | 'sampler'
  | 'timeout' | 'gateway' | 'offline' | 'parameters' | 'unknown'

export type SDRecoveryId =
  | 'retry_light' | 'retry_without_lora' | 'retry_current_model'
  | 'retry_safe_sampler' | 'recheck_connection' | 'open_settings'

export interface SDRecoveryAction {
  id: SDRecoveryId
  label: string
}

export interface SDErrorReport {
  kind: SDErrorKind
  title: string
  message: string
  action: SDRecoveryAction | null
  details: string
  /** 产生本次错误的后端；UI 据此判断恢复动作是否适用。 */
  backend: SDBackend
}

/**
 * 出图后端（2026-08-30 UX 审计）。
 *
 * 本分类器原先只在 SD/WebUI 路径被调用，文案里写死了「WebUI」。Anima / Krea 2
 * 可使用 ComfyUI 或独立推理。分类使用任务提交时冻结的实际后端，恢复动作
 * 是否适用仍由 UI 判断。
 */
export type SDBackend = 'webui' | 'comfy' | 'native'
