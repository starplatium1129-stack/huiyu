import { ref, type Ref } from 'vue'
import type { NativeAnimationDirective, NativeMotionPriority } from '@soullink-emotion/engine'
import type { EmotionRuntime } from '@/utils/emotionRuntime'
import { tComposablesLive2d } from '@/i18n/composablesLive2d'

interface BlinkScheduler { update(deltaSeconds: number): number; reset(): void }
type BlinkPhase = 'open' | 'closing' | 'closed' | 'opening'
function createBlinkScheduler(): BlinkScheduler {
  const minIntervalMs = 2500, maxIntervalMs = 5000
  const closingSeconds = 0.09, closedSeconds = 0.06, openingSeconds = 0.16
  let phase: BlinkPhase = 'open', phaseElapsed = 0
  const nextDelay = () => minIntervalMs + Math.random() * (maxIntervalMs - minIntervalMs)
  let timerMs = nextDelay()
  const valueFor = () => phase === 'open' ? 1 : phase === 'closing' ? 1 - Math.min(1, phaseElapsed / closingSeconds) : phase === 'closed' ? 0 : Math.min(1, phaseElapsed / openingSeconds)
  function update(deltaSeconds: number): number {
    const dt = Math.min(0.25, Math.max(0, deltaSeconds))
    phaseElapsed += dt
    if (phase === 'open') { timerMs -= dt * 1000; if (timerMs <= 0) { phase = 'closing'; phaseElapsed = 0 } }
    else if (phase === 'closing' && phaseElapsed >= closingSeconds) { phase = 'closed'; phaseElapsed = 0 }
    else if (phase === 'closed' && phaseElapsed >= closedSeconds) { phase = 'opening'; phaseElapsed = 0 }
    else if (phase === 'opening' && phaseElapsed >= openingSeconds) { phase = 'open'; phaseElapsed = 0; timerMs = nextDelay() }
    return valueFor()
  }
  function reset() { phase = 'open'; phaseElapsed = 0; timerMs = nextDelay() }
  return { update, reset }
}

interface NativeAnimationModel {
  motion?(group: string, index: number, priority?: number): Promise<boolean> | boolean
  expression?(name: string): Promise<boolean> | boolean
}
interface VerifiedNativeMotion { group: string; index: number; priority: NativeMotionPriority; maxDurationMs: number; suppressParamIds: readonly string[] }
type NativeAnimationPolicies = Readonly<Record<string, { expressions: readonly string[]; motions: readonly VerifiedNativeMotion[] }>>
const LIVE2D_NATIVE_POLICIES: NativeAnimationPolicies = { nene: { expressions: [], motions: [] }, natsume: { expressions: [], motions: [] } }
const NATIVE_PRIORITIES: Record<NativeMotionPriority, number> = { idle: 1, normal: 2, force: 3 }
function createLive2dNativeAdapter(policies: NativeAnimationPolicies = LIVE2D_NATIVE_POLICIES) {
  let lastToken = -1, generation = 0
  let releaseTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  let suppressed = new Set<string>()
  function clearActive() { if (releaseTimer !== null) clearTimeout(releaseTimer); releaseTimer = null; suppressed = new Set() }
  function reset() { generation += 1; lastToken = -1; clearActive() }
  async function apply(directive: NativeAnimationDirective | null, model: NativeAnimationModel, character: string): Promise<boolean> {
    if (!directive) { clearActive(); return false }
    if (directive.token === lastToken) return false
    lastToken = directive.token; clearActive()
    const policy = policies[character]
    if (!policy) return false
    if (directive.expression && !policy.expressions.includes(directive.expression)) return false
    const motion = directive.motion
    if (motion && typeof motion.index !== 'number') return false
    const verifiedMotion = motion ? policy.motions.find(item => item.group === motion.group && item.index === motion.index) : null
    if (motion && !verifiedMotion) return false
    if (!directive.expression && !verifiedMotion) return false
    const requestGeneration = generation
    try {
      if (directive.expression) {
        if (typeof model.expression !== 'function') return false
        if (await Promise.resolve(model.expression(directive.expression)) !== true) return false
      }
      if (verifiedMotion) {
        if (typeof model.motion !== 'function') return false
        const started = await Promise.resolve(model.motion(verifiedMotion.group, verifiedMotion.index, NATIVE_PRIORITIES[verifiedMotion.priority]))
        if (started !== true || requestGeneration !== generation) return false
        suppressed = new Set(verifiedMotion.suppressParamIds)
        releaseTimer = globalThis.setTimeout(clearActive, verifiedMotion.maxDurationMs)
      }
      return requestGeneration === generation
    } catch { clearActive(); return false }
  }
  return { apply, activeSuppressedParamIds: (): ReadonlySet<string> => suppressed, reset }
}
import type {
  Live2DBackendKind,
  Live2DModelHandle,
  Live2DQuality,
  Live2DStageBackend,
  Live2DStageSession,
} from '@/live2d/types'
import { DEFAULT_LIVE2D_OUTFIT } from '@/config/characters'
import type {
  CompiledLive2DAdapter,
  Live2DAdapterCapabilityReport,
} from '@/live2d/adapterProfile'
import type { Live2DExtensionStatus } from '@/types/api'

/**
 * Live2D 目录（/api/live2d-status）宽松解析：
 * 纯函数，未知字段给安全默认值，顶层格式错误立即抛错。
 */
export interface Live2DModelInfo {
  available: boolean
  modelUrl: string
  source: string
  missing: string[]
  canvas?: { width: number; height: number }
}

interface Live2DCatalog {
  models: Record<string, Live2DModelInfo>
  live2dExtension?: Live2DExtensionStatus
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readLive2DExtension(value: unknown): Live2DExtensionStatus | undefined {
  if (!isRecord(value)) return undefined
  const state = value.state
  if (state !== 'ready' && state !== 'missing' && state !== 'invalid' && state !== 'restart-required') return undefined
  if (typeof value.directory !== 'string' || typeof value.version !== 'string' || typeof value.downloadUrl !== 'string') {
    return undefined
  }
  return { state, directory: value.directory, version: value.version, downloadUrl: value.downloadUrl }
}

export function readLive2DCatalog(value: unknown): Live2DCatalog {
  if (!isRecord(value) || !isRecord(value.models)) throw new Error(tComposablesLive2d('catalogFormatInvalid'))
  const models: Record<string, Live2DModelInfo> = {}
  for (const [character, raw] of Object.entries(value.models)) {
    if (!isRecord(raw)) continue
    models[character] = {
      available: Boolean(raw.available),
      modelUrl: typeof raw.modelUrl === 'string' ? raw.modelUrl : '',
      source: typeof raw.source === 'string' ? raw.source : '',
      missing: Array.isArray(raw.missing) ? raw.missing.filter((item): item is string => typeof item === 'string') : [],
      canvas: isRecord(raw.canvas)
        ? { width: Number(raw.canvas.width) || 420, height: Number(raw.canvas.height) || 610 }
        : undefined,
    }
  }
  const live2dExtension = readLive2DExtension(value.live2dExtension)
  return live2dExtension ? { models, live2dExtension } : { models }
}

export interface Live2DStatus {
  state: 'checking' | 'idle' | 'static' | 'loading' | 'ready' | 'degraded' | 'fallback'
  text: string
  detail: string
  retryable: boolean
  ready: boolean
}

/**
 * 用户要求减少动态效果时不跑待机动作。
 * CSS 的 prefers-reduced-motion 关不掉 WebGL ticker，只能在这里判。
 * （拆分 Step 4 自 useLive2D.ts 移入：interactions / parameterFrame / lifecycle 共用）
 */
export { prefersReducedMotion } from '@/utils/motionPreference'

/** Native transparent windows may be visible without an active WebView. */
export function isStageHidden(ctx: Live2DCtx): boolean {
  if (ctx.desktopVisible === false) return true
  if ((ctx.session?.kind ?? ctx.backendKind.value) === 'native' && ctx.desktopVisible === true) return false
  return document.hidden
}

interface Live2DOverlaySettle {
  start: number
  entries: Array<{ id: string; from: number; to: number }>
}

/**
 * Live2DCtx：useLive2D 全部共享可变状态的显式类型化容器（拆分 Step 2）。
 * 由原 ~35 个工厂闭包 let 机械收敛而来——模块边界即数据边界，各子模块只经
 * ctx 通信。禁止解构可变字段（plain 字段是值拷贝，读写会断裂），统一
 * `ctx.x` 访问；Ref 字段解构虽安全但为一致性同样走 `ctx.x`。
 */
export interface Live2DCtx {
  // 响应式面
  ready: Ref<boolean>
  enabled: Ref<boolean>
  destroyed: Ref<boolean>
  character: Ref<string>
  loadedCharacter: Ref<string>
  mouthValue: Ref<number>
  interactionHint: Ref<string>
  outfit: Ref<string>
  quality: Ref<Live2DQuality>
  backendKind: Ref<Live2DBackendKind>
  backendFallback: Ref<string | null>
  adapterReport: Ref<Live2DAdapterCapabilityReport | null>
  extension: Ref<Live2DExtensionStatus | null>

  // 元素与选择器（wl-live2d 只接受 CSS selector）
  hostEl: HTMLElement | null
  stageEl: HTMLElement | null
  hostSelector: string

  // 目录 / 后端 / 会话
  catalog: Live2DCatalog | null
  backend: Live2DStageBackend | null
  session: Live2DStageSession | null
  model: Live2DModelHandle | null
  adapter: CompiledLive2DAdapter | null
  loading: Promise<boolean> | null

  // 定时器句柄（各子模块自持语义，ctx 存统一取消入口）
  timers: { load: number; interaction: number; leave: number }

  // rAF 句柄（凝视 / 原生情绪 / native layout 重试三个独立时钟）
  frames: { gaze: number; nativeEmotion: number; nativeLayout: number }

  // 凝视共享值（applyParameters 回退路径读取 currentX/Y）
  gaze: {
    x: number
    y: number
    currentX: number
    currentY: number
    active: boolean
    kind: string
    lastFrame: number
  }

  // 互动域
  activeInteraction: string
  interactionAudio: HTMLAudioElement | null
  interactionVolume: number

  // 生命周期卫兵与帧率窗口
  lifecycleToken: number
  entranceUntil: number
  maxFps: number
  desktopVisible: boolean | null

  // 口型 / 情绪
  mouthHooked: boolean
  speaking: boolean
  emotionRuntime: EmotionRuntime | null
  emotionCurrent: Record<string, number>
  expressionParamIds: Set<string>
  lastParamFrame: number
  nativeAnimationAdapter: ReturnType<typeof createLive2dNativeAdapter>
  blinkScheduler: ReturnType<typeof createBlinkScheduler>

  // 夏目叠层/换装回落（2026-08-23 换装闪回修复）：动作曲线驱动的换装显隐态
  // 在动作结束后向隐藏态 smoothstep 缓动。settle 为 null 表示未在回落；
  // wasByMotion 记录上一帧叠层参数是否由动作曲线持有，用于所有权交接检测。
  overlaySettle: Live2DOverlaySettle | null
  overlayWasByMotion: boolean

  // 原生 overlay
  nativeOverlayReady: boolean
  nativeLayoutAttempts: number
  nativeEmotionLastFrame: number
  nativeHitTestUnsubscribe: (() => void) | null
  nativeMotionFailedUnsubscribe: (() => void) | null

  // DOM 监听
  resizeObserver: ResizeObserver | null
  onResize: (() => void) | null
  visibilityHandler: (() => void) | null
  motionQuery: MediaQueryList | null
  motionPreferenceHandler: (() => void) | null
  pointerClickHandler: ((event: MouseEvent) => void) | null
  pointerGazeHandler: ((event: MouseEvent) => void) | null
  pointerGazeLeaveHandler: (() => void) | null
}

export function createLive2DCtx(): Live2DCtx {
  return {
    ready: ref(false),
    enabled: ref(false),
    destroyed: ref(false),
    character: ref('nene'),
    loadedCharacter: ref(''),
    mouthValue: ref(0),
    interactionHint: ref(''),
    outfit: ref<string>(DEFAULT_LIVE2D_OUTFIT),
    quality: ref<Live2DQuality>('original'),
    backendKind: ref<Live2DBackendKind>('browser'),
    backendFallback: ref<string | null>(null),
    adapterReport: ref<Live2DAdapterCapabilityReport | null>(null),
    extension: ref<Live2DExtensionStatus | null>(null),

    hostEl: null,
    stageEl: null,
    hostSelector: '#live2dHost',

    catalog: null,
    backend: null,
    session: null,
    model: null,
    adapter: null,
    loading: null,

    timers: { load: 0, interaction: 0, leave: 0 },
    frames: { gaze: 0, nativeEmotion: 0, nativeLayout: 0 },

    gaze: { x: 0, y: 0, currentX: 0, currentY: 0, active: false, kind: 'idle', lastFrame: 0 },

    activeInteraction: '',
    interactionAudio: null,
    interactionVolume: 0.8,

    lifecycleToken: 0,
    entranceUntil: 0,
    maxFps: 60,
    desktopVisible: null,

    mouthHooked: false,
    speaking: false,
    emotionRuntime: null,
    emotionCurrent: {},
    expressionParamIds: new Set(),
    lastParamFrame: 0,
    nativeAnimationAdapter: createLive2dNativeAdapter(),
    blinkScheduler: createBlinkScheduler(),

    overlaySettle: null,
    overlayWasByMotion: false,

    nativeOverlayReady: false,
    nativeLayoutAttempts: 0,
    nativeEmotionLastFrame: 0,
    nativeHitTestUnsubscribe: null,
    nativeMotionFailedUnsubscribe: null,

    resizeObserver: null,
    onResize: null,
    visibilityHandler: null,
    motionQuery: null,
    motionPreferenceHandler: null,
    pointerClickHandler: null,
    pointerGazeHandler: null,
    pointerGazeLeaveHandler: null,
  }
}
