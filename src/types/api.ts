/**
 * 网关 API 的响应契约。
 *
 * 修的是审计 C-7：`ControlView.vue` 把 `/api/status` 整体当 `any`，
 * `SceneManagerView.vue` 把整个领域模型声明为 `any[]` —— 于是字段拼错、
 * 后端改名、可选字段忘判空，全都要等运行时才炸，而它们恰好都在破坏性
 * 操作路径上（改 host、启停服务、写回 data/scenes）。
 *
 * 共享请求 wire DTO 位于仓库根 types/，前端展示契约留在此文件。
 */

import type { ControlOperationView } from '../../types/runtime-http.generated'
export type { ControlOperationView, ControlPreferenceResult, ControlShareLinkResult } from '../../types/runtime-http.generated'

// ── 统一错误信封（server/http-envelope.js）────────────────────────────────
interface ApiFailure {
  ok: false
  error: string
  /** 技术细节，可直接展示给本机用户 */
  detail?: string
  /** 机器可判别，如 QUEUE_FULL / RATE_LIMITED */
  code?: string
  retryAfterSeconds?: number
}

export interface ChatStatus { online: boolean; model: string; models: Array<{ name: string; parameters?: string }> }
export type HostConfig =
  | { ok?: true; configured: false; model?: string; baseUrl?: string }
  | { ok?: true; configured: true; model: string; baseUrl: string }
export type ConfiguredHostConfig = Extract<HostConfig, { configured: true }>
export interface ProviderTestResult { ok: true; models: string[] }
export type TtsEngine = 'off' | 'system' | 'openai-tts' | 'gpt-sovits' | 'gpt-sovits-native' | 'voxcpm2' | 'irodori-tts'

export interface IrodoriRuntimeStatus {
  device?: string
  phase: 'missing-runtime' | 'missing-model' | 'cold' | 'starting' | 'ready' | 'failed'
  runnerPresent: boolean
  modelPresent: boolean
  protocol: 4
  version: '0.19.0'
  errorCode?: string
}

export interface IrodoriProfileCandidate {
  eligible: boolean
  enabled: boolean
  revision: string
  reason?: string
}

export interface IrodoriVoiceSetupStatus extends IrodoriRuntimeStatus {
  profileCandidates: Record<string, IrodoriProfileCandidate>
  profileCandidatesError?: string
}

export interface TtsApiPublicConfig {
  baseUrl: string
  model: string
  voiceNene: string
  voiceNatsume: string
  defaultVoice: string
  responseFormat: 'mp3' | 'wav' | 'opus' | 'aac'
  hasApiKey: boolean
}

export interface TtsApiPatch {
  baseUrl: string
  apiKey?: string
  clearApiKey?: boolean
  model: string
  voiceNene: string
  voiceNatsume: string
  defaultVoice: string
  responseFormat: 'mp3' | 'wav' | 'opus' | 'aac'
}

export interface TtsStatus {
  voiceRevision?: string
  online: boolean
  available?: boolean
  voices: Record<string, boolean>
  voiceLabels?: Record<string, string>
  voiceCatalogMap?: Record<string, string>
  engine?: string
  engineId?: TtsEngine
  needsTranslation?: boolean
  clientSide?: boolean
  streamingPcm?: boolean
  translation?: { ready: boolean }
  activeVoice?: string
  irodori?: IrodoriRuntimeStatus
  error?: string
}

interface VoicePackItem {
  id?: string
  name?: string
  description?: string
  [key: string]: unknown
}

interface VoiceProfileFileCheck {
  path: string
  present: boolean
}

interface VoiceProfileCheck {
  configured: boolean
  displayName?: string
  catalogId?: string
  source?: string
  emotions?: string[]
  gptWeights: VoiceProfileFileCheck
  sovitsWeights: VoiceProfileFileCheck
  gsvOnnxPresent?: boolean
  loraWeights: VoiceProfileFileCheck
  loraConfigPresent?: boolean
  refAudio: VoiceProfileFileCheck
  promptText: string
  promptLang: string
}

export interface VoiceSetupStatus {
  ok: true
  engineId: TtsEngine
  workspacePath: string
  ttsApi: TtsApiPublicConfig
  profiles: Record<string, VoiceProfileCheck>
  irodori?: IrodoriVoiceSetupStatus
  checks: {
    gptSovitsDir: boolean
    gptSovitsEnv: boolean
    ttsInferConfig: boolean
    profilesJson: boolean
    nativeScript?: boolean
    gsvNativeBin?: boolean
    gsvOrtRuntime?: boolean
    gsvBaseModels?: boolean
    gsvNativeReady?: boolean
    voxcpmBaseModel?: boolean
    voxcpmAudioVaeSafetensors?: boolean
    voxcpmNativeQuantModel?: boolean
    voxcpmNativeBin?: boolean
    voxcpmNativeDisabled?: boolean
    voxcpmNativeOverride?: boolean
    voxcpmMissingModelFiles?: string[]
    sharedCudaRuntime?: boolean
    voiceScript?: boolean
    translationScript?: boolean
  }
  packs: VoicePackItem[]
}

export interface VoicePackImportResult {
  ok: true
  previewId?: string
  voices: ControlStatus['voices']
  detectedFiles: string[]
  warnings: string[]
  applied: boolean
}

export interface VoiceApiTestResult {
  ok: true
  contentType: string
  bytes: number
  audioBase64: string
}
export interface VoicePrepareResult { ok: true; voice: string; translation: boolean; prepared?: boolean; prepareMs?: number; engineId?: TtsEngine }
export interface TranslateResult { sourceLanguage?: string; targetLanguage?: string; translation: string; segments?: unknown[] }
export interface Live2DExtensionStatus {
  state: 'ready' | 'missing' | 'invalid' | 'restart-required'
  directory: string
  version: string
  downloadUrl: string
}
export interface Live2DStatusResponse {
  models: Record<string, unknown>
  live2dExtension?: Live2DExtensionStatus
}
export interface SDStatusResponse { online: boolean; checkpoint: string; models: string[]; samplers: string[]; schedulers: string[]; upscalers: string[] }

// ── 控制面板 ───────────────────────────────────────────────────────────────
type TunnelStatus = 'active' | 'connecting' | 'waiting' | 'disabled'

export interface VoiceProfileView {
  displayName?: string
  catalogId?: string
  source?: string
  refAudioPath?: string
  promptText?: string
  promptLang?: string
  textLang?: string
  gptWeightsPath?: string
  sovitsWeightsPath?: string
  loraWeightsPath?: string
  [key: string]: unknown
}

export type DownloadSourceMode = 'auto' | 'china' | 'direct'

/** GET /api/status —— 探测失败时是 200 + ok:false + degraded:true，不是 500 */
export interface ControlStatus {
  ok: boolean
  running: boolean
  /** 探测失败时为 true，字段仍然齐全但全是保守值 */
  degraded?: boolean
  error?: string
  sdOnline: boolean
  comfyOnline: boolean
  imageProvider?: 'comfy' | 'native' | 'remote' | null
  /** 仅核对独立 Python/worker 文件，不代表依赖、模型或 CUDA 已验证。 */
  nativeRuntimeFilesReady?: boolean
  ttsOnline: boolean
  ollamaOnline: boolean
  llama?: { online:boolean; managed:boolean; host:string; model?:string|null; label?:string }
  ollamaModels: string[]
  ollamaVram: number
  webuiManaged: boolean
  comfyManaged: boolean
  modeBusy: boolean
  operation: ControlOperationView | null
  sdHost: string
  comfyHost: string
  ttsHost: string
  ttsEngine?: TtsEngine
  ttsApi?: TtsApiPublicConfig
  ollamaHost: string
  localLink: string
  shareLinkAvailable: boolean
  tunnelStatus: TunnelStatus
  tunnelManaged?: boolean
  tunnelAvailable: boolean
  uptime: number
  autoStartVoice?: boolean
  downloadSourceMode?: DownloadSourceMode
  restartRequired?: boolean
  savedConfig?: ControlConfigPayload & { ollamaHost?: string }
  voices: Record<string, VoiceProfileView | undefined>
  scripts: { voiceStart: boolean; voiceStop: boolean; webui: boolean; comfy: boolean }
  /** 前端构建状态：公网分享伺服 dist/，源码过期时 stale=true */
  webBuild?: ControlWebBuildStatus
  /** 服务自愈看门狗状态：restarting/attempt 表示正在自动拉起 */
  selfHealing?: {
    running: boolean
    services: Record<string, {
      healthy: boolean
      managed: boolean
      restarting: boolean
      attempt: number
      lastError: string
      lastRestartAt: number
    }>
  }
}

interface ControlWebBuildStatus {
  distReady: boolean
  builtAt: string | null
  stale: boolean
}

/** GET /api/logs */
export interface ControlLogs {
  logs: string[]
  total: number
  operation: ControlOperationView | null
}

/** POST /api/service/* 与 /api/mode 的成功响应 */
export interface ControlActionResult {
  ok: true
  pending?: boolean
  operation?: ControlOperationView | null
  message?: string
}

export interface ControlConfigPayload {
  sdHost?: string
  comfyHost?: string
  ttsHost?: string
  ttsEngine?: TtsEngine
  ttsApi?: TtsApiPatch
  voices?: Record<string, VoiceProfileView | undefined>
  downloadSourceMode?: DownloadSourceMode
}

export interface ControlConfigResult {
  ok: true
  ttsEngine?: TtsEngine
  sdHost: string
  comfyHost: string
  ttsHost: string
  ollamaHost: string
  downloadSourceMode?: DownloadSourceMode
  restartRequired?: boolean
  message?: string
}

export interface ControlDiagnostics {
  timestamp: string
  uptime: number
  port: number
  sdHost: string
  comfyHost: string
  ttsHost: string
  ollamaHost: string
  sceneShowcaseDir: string
  disableTunnel: boolean
  runtimeConfig: Record<string, unknown>
  token: { present: boolean; length: number; suffix: string }
  scripts: {
    voiceStart: string
    voiceStop: string
    webui: string
    voiceStartExists: boolean
    voiceStopExists: boolean
    webuiExists: boolean
  }
  nodeVersion: string
  platform: string
  operation: ControlOperationView | null
}

// ── 场景管理领域模型 ────────────────────────────────────────────────────────
export type SceneRating = 'All' | 'R15' | 'R18'
type SceneCharacter = 'nene' | 'natsume' | 'triad' | 'both' | string

/**
 * 场景编辑器的字段集。
 *
 * 索引签名保留：`data/scenes/*.json` 里还有一批只被维护脚本读的字段
 * （sourceAudit、attempt 之类），编辑器要能原样读写回去而不丢字段 ——
 * 变更集中的 upsert 仍保存完整记录，丢字段等于静默删数据。
 */
export interface SceneDraft {
  id: string
  title: string
  category: string
  char: SceneCharacter
  lora: string
  emotion: string
  season: string
  time: string
  timeOfDay: string
  rating: SceneRating
  character?: string[]
  mature?: boolean
  location: string
  weather: string
  camera: string
  lighting: string
  tags: string[]
  usage: string[]
  story: string
  storyJa: string
  prompt: string
  negative: string
  [key: string]: unknown
}

export interface MaintenanceFailure extends ApiFailure {
  rolledBack?: boolean
  dataIntegrity?: 'restored' | 'INCONSISTENT'
  recovery?: string
}

export type HomeHeroCharacter = 'nene' | 'natsume'

export interface HomeHeroManifestEntry {
  image: string
  updatedAt: string | null
  source?: 'upload'
}

export interface HomeHeroManifestResult {
  ok: true
  version: number
  entries: Partial<Record<HomeHeroCharacter, HomeHeroManifestEntry>>
}

export interface ShowcaseSaveResult {
  ok: true
  file: string
  thumb: string
  backup: string
  message?: string
}

export interface HomeHeroSaveResult {
  ok: true
  character: HomeHeroCharacter
  action: 'replace' | 'reset'
  backup: string
  message?: string
}

export interface MaintenanceBuildWebResult {
  ok: true
  durationMs: number
  error: string | null
  tail: string
  webBuild: ControlWebBuildStatus
}

export type ApiClientErrorKind = 'http' | 'timeout' | 'aborted' | 'network' | 'invalid-response'

export type ApiResponseObject = Record<string, unknown>

export interface ApiClientErrorOptions {
  kind: ApiClientErrorKind
  status?: number
  code?: string
  detail?: string
  retryAfterSeconds?: number
  responseBody?: ApiResponseObject | null
}
