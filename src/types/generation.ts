import type { AnimaSketchControl, AnimaPromptRegion, AnimaAcceleration, AccelerationCapabilities } from './anima'

export interface KreaStyleLoraSelection { id: string; strength: number }

export type AnimaPhase = 'idle' | 'submitting' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled'

export interface AnimaJobMetadata {
  engine: 'anima' | 'krea2'
  provider?: 'comfy' | 'native'
  id: string
  prompt: string
  negative: string
  profileId: string
  modelId: string
  loraId: string | null
  loraStrength: number | null
  loras?: Array<{ id: string; strength: number }>
  styleLoraId?: string | null
  styleLoraStrength?: number
  styleLoras?: KreaStyleLoraSelection[]
  width: number
  height: number
  steps: number
  cfg: number
  sampler: string
  scheduler: string
  seed: number
  character: string | null
  preview?: boolean
  hiresFix?: boolean
  hiresOnly?: boolean
  hiresScale?: number
  hiresDenoise?: number
  hiresUpscaler?: string | null
  hiresSteps?: number
  hiresCfg?: number
  faceDetailer?: boolean
  teaCache?: boolean
  teaCacheThresh?: number
  initImage?: string | null
  maskImage?: string | null
  maskPrompt?: string | null
  denoisingStrength?: number
  growMaskBy?: number
  sketchControl?: AnimaSketchControl
  regions?: AnimaPromptRegion[]
  sketchControlModel?: { file: string; sha256: string; source: string }
  createdAt: number
  resultUrl: string | null
}

export interface GenerationJob {
  id: string
  /** Raw nonempty wire status. Use generationTask for UI stages, including unknown. */
  status: string
  provider: 'comfy' | 'webui'
  /**
   * Comfy 路径的真实执行进度（0–1，来自 ComfyUI ws 步骤事件；generation.js
   * 的 Comfy 分支复用 anima 服务，进度桥已在后端就位）。WebUI 路径与未知
   * 进度为 null——此时 UI 应走 indeterminate 兜底，而非假装 0%。
   */
  progress?: number | null
  /** 后端组装的进度文案（如「采样 12 / 30 · 节点 10」），Comfy 路径才有。 */
  progressText?: string | null
  /** 当前执行中的 ComfyUI 节点号。 */
  currentNode?: string | null
  /** 任务已运行秒数（服务端时钟）。 */
  elapsedSeconds?: number
  seed?: number | null
  resultAvailable?: boolean
  resultUrl?: string | null
  metadata?: Record<string, unknown> & { seed?: number; provider?: string }
  error?: string | null
  code?: string | null
}

export interface GenerationStatus {
  ok: boolean
  online: boolean
  provider: string | null
  webuiOnline: boolean
  comfyFallbackOnline: boolean
  checkpoint: string
  samplers: string[]
  schedulers: string[]
  models: string[]
  loras: Array<{ id: string; character: string; available: boolean }>
  capabilities: {
    basic: boolean
    hires: boolean
    hiresUpscalers: string[]
    faceDetailer: boolean
  }
  pending: number
  maxPending: number
  webuiPending?: number
  comfyPending?: number
}

export interface GenerationJobEnvelope {
  ok: boolean
  job: GenerationJob
}

export type DrivingInput = 'video' | 'audio'

export interface VideoDriver {
  kind: DrivingInput
  name: string
  label: string
}

/** Saved before submission; edits and failed result mounting never replace this key. */
export interface FirstFrameRequest {
  key: string
  transport: 'direct' | 'runtime'
  authority: string
  state: 'pending' | 'succeeded' | 'failed' | 'cancelled'
  input: { prompt: string; modelId: 'krea2-turbo' | 'krea2-turbo-fp8'; width: number; height: number }
}

export type InterrogateAssistLayoutCanvas = 'single' | 'multi_panel' | 'collage'

export interface InterrogateAssistLayoutItem {
  label: 'character' | 'object' | 'text'
  caption: string
  bbox: [number, number, number, number]
  clothing?: string
  pose?: string
  text?: string
}

export interface InterrogateAssistLayout {
  canvas: InterrogateAssistLayoutCanvas
  scene?: string
  items: InterrogateAssistLayoutItem[]
}

export type InterrogateMode = 'tag' | 'caption'

export type InterrogateAssistProvider = 'chatgpt' | 'api'

export type InterrogateSubjectMode = 'free' | 'bound'

export interface InterrogateResult {
  engine: 'pixai'
  model: 'pixai-tagger-v1.0'
  mode: InterrogateMode
  threshold: number
  tags: string[]
  scores: Record<string, number>
  caption: string
  captionDerived?: 'pixai-tags'
  characterTags: string[]
  copyrightTags: string[]
  /** PixAI artist-style predictions, kept separate from general visual tags. */
  styleTags: string[]
  rating: Record<'general' | 'sensitive' | 'questionable' | 'explicit', number>
  warning?: string
  assistUsed?: boolean
  assistProvider?: InterrogateAssistProvider
  assistModel?: string
  assistFallbackReason?: string
  assistSubjectMode?: InterrogateSubjectMode
  assistLayout?: InterrogateAssistLayout
  cacheHit?: boolean
  cachedAt?: number
}

export interface InferenceSettings {
  engine: 'comfy' | 'native' | 'remote'
  videoEngine: 'comfy' | 'native'
  acceleration: AnimaAcceleration
  memoryPolicy: 'auto' | 'resident' | 'offload'
  adapterMemoryPolicy: 'resident' | 'offload'
  modelsRoot: string
  lorasRoot: string
  python: string
  adapterPython?: string | null
  worker: string
  remoteUrl: string
  remoteKey: string
  remoteServe: boolean
  remotePort: number
}

export interface InferenceSettingsResponse {
  ok: true
  active: InferenceSettings
  configured: InferenceSettings
  restartRequired: boolean
  environmentOverrides: string[]
  remoteListening: boolean
  remoteAddress?: string | null
  museRelayUrl?: string | null
}

export interface InferenceDiagnostics {
  basis: 'configured'
  configuration: 'valid' | 'invalid'
  files: Record<'modelsRoot' | 'lorasRoot' | 'python' | 'worker', boolean>
  dependencies: 'unchecked'
  runtime: 'unverified'
  message: string
}

export interface InferenceStatusResponse extends InferenceSettingsResponse {
  diagnostics: InferenceDiagnostics
  discovery: InferenceDiscovery
}

export interface InferenceDiscovery {
  suggested: InferenceSettings
  canAdopt: boolean
  modelCount: number
  loraCount: number
  missing: string[]
  runtimeReceipt: string | null
  preservesSavedSettings: boolean
  pythonCandidates?: LocalPythonCandidate[]
  scope: 'local-files-only'
}

export interface LocalPythonCandidate {
  python: string
  anima: boolean
  adapters: boolean
}

export interface InferenceProbeResponse {
  ok: true
  basis: 'active'
  probe: {
    id: null
    event: 'diagnostic'
    valid: true
    dependencies: Record<string, string>
    cudaAvailable: boolean
    deviceName: string | null
    backend?: 'cuda' | 'rocm' | 'xpu'
    acceleration?: AnimaAcceleration
    accelerationCapabilities?: AccelerationCapabilities
    scope: string
  }
}
