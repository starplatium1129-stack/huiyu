import { computed, onDeactivated, onScopeDispose, ref, watch, type Ref } from 'vue'
import { requestScreenWatchComment, type ScreenWatchConnection } from '@/api/chatApi'
import {
  captureNativeScreenFrame,
  listNativeScreenSources,
  NativeScreenError,
  type NativeScreenSource,
} from '@/api/desktopScreenApi'
import { acquireCompanionCaptureExclusion } from '@/platform/desktop/capabilities'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { maintenanceFrozen, registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { abortableTask } from '@/utils/abortableTask'
import type { ChatEmotion } from '@/utils/emotionRuntime'
import { tComposablesCompanion } from '@/i18n/composablesCompanion'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

const GRID_WIDTH = 48
const GRID_HEIGHT = 27
const TILE_WIDTH = 8
const TILE_HEIGHT = 9

interface ScreenWatchFrame {
  width: number
  height: number
  luma: Uint8Array
}

/** Compare small regions as well as the whole frame, so captions can count. */
function screenWatchChanged(before: ScreenWatchFrame, after: ScreenWatchFrame): boolean {
  if (before.width !== after.width || before.height !== after.height) return true
  let total = 0
  let strongest = 0
  for (let y = 0; y < GRID_HEIGHT; y += TILE_HEIGHT) {
    for (let x = 0; x < GRID_WIDTH; x += TILE_WIDTH) {
      let changed = 0
      for (let row = y; row < y + TILE_HEIGHT; row++) {
        for (let col = x; col < x + TILE_WIDTH; col++) {
          const pixel = row * GRID_WIDTH + col
          if (Math.abs(before.luma[pixel]! - after.luma[pixel]!) >= 20) changed++
        }
      }
      total += changed
      strongest = Math.max(strongest, changed)
    }
  }
  return total >= 72 || strongest >= 16
}

function createBrowserScreenCapture(stream: MediaStream, audioContext: AudioContext | null) {
  const video = document.createElement('video')
  const thumbnail = document.createElement('canvas')
  thumbnail.width = GRID_WIDTH
  thumbnail.height = GRID_HEIGHT
  const smallContext = thumbnail.getContext('2d', { willReadFrequently: true })
  if (!smallContext) throw new Error(tComposablesCompanionLazy('windowCannotReadSharedScreen'))
  const image = document.createElement('canvas')
  const track = stream.getVideoTracks()[0]
  if (!track || track.readyState !== 'live') throw new Error(tComposablesCompanionLazy('noUsableSharedScreen'))
  let audioSource: MediaStreamAudioSourceNode | undefined
  let analyser: AnalyserNode | undefined
  let samples: Float32Array<ArrayBuffer> | undefined
  const audioTrack = stream.getAudioTracks()[0]
  if (audioContext && audioTrack) {
    try {
      audioSource = audioContext.createMediaStreamSource(new MediaStream([audioTrack]))
      analyser = audioContext.createAnalyser()
      analyser.fftSize = 2048
      samples = new Float32Array(analyser.fftSize)
      audioSource.connect(analyser)
    } catch { analyser = undefined }
  }
  video.muted = true
  video.playsInline = true
  video.srcObject = stream

  function sample(): ScreenWatchFrame | null {
    if (track!.muted || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return null
    smallContext!.drawImage(video, 0, 0, GRID_WIDTH, GRID_HEIGHT)
    const rgba = smallContext!.getImageData(0, 0, GRID_WIDTH, GRID_HEIGHT).data
    const luma = new Uint8Array(GRID_WIDTH * GRID_HEIGHT)
    let hasPicture = false
    for (let i = 0; i < luma.length; i++) {
      const offset = i * 4
      const brightness = (rgba[offset]! * 54 + rgba[offset + 1]! * 183 + rgba[offset + 2]! * 19) >> 8
      luma[i] = brightness
      if (brightness > 8) hasPicture = true
    }
    return hasPicture ? { width: video.videoWidth, height: video.videoHeight, luma } : null
  }

  function jpeg() {
    const scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight))
    image.width = Math.max(1, Math.round(video.videoWidth * scale))
    image.height = Math.max(1, Math.round(video.videoHeight * scale))
    const context = image.getContext('2d')
    if (!context) throw new Error(tComposablesCompanionLazy('sharedScreenConvertFailed'))
    context.drawImage(video, 0, 0, image.width, image.height)
    try { return image.toDataURL('image/jpeg', 0.78) }
    finally { image.width = 0 }
  }

  function hasAudio() {
    return Boolean(analyser && audioContext?.state === 'running' && audioTrack?.readyState === 'live' && !audioTrack.muted)
  }
  function audioActive() {
    if (!hasAudio() || !analyser || !samples) return false
    analyser.getFloatTimeDomainData(samples)
    let energy = 0
    for (const value of samples) energy += value * value
    return energy / samples.length > 0.00009
  }
  function pause(paused: boolean) {
    for (const mediaTrack of stream.getTracks()) mediaTrack.enabled = !paused
    if (paused) {
      video.pause()
      image.width = 0
    } else {
      return video.play()
    }
  }
  function close() {
    for (const mediaTrack of stream.getTracks()) mediaTrack.stop()
    video.pause()
    video.srcObject = null
    audioSource?.disconnect()
    analyser?.disconnect()
    thumbnail.width = 0
    image.width = 0
  }
  return { track, sample, jpeg, hasAudio, audioActive, pause, close, play: () => video.play() }
}

const BROWSER_SAMPLE_MS = 750
const NATIVE_SAMPLE_MS = 1500
const QUIET_MS = 1500
const PACE_MS = { live: 12_000, balanced: 24_000, quiet: 45_000 } as const

export type ScreenWatchPace = keyof typeof PACE_MS

export interface ScreenWatchOptions {
  connection: () => ScreenWatchConnection | null
  character: () => string
  visible: () => boolean
  chatting: () => boolean
  drafting: () => boolean
  quiet: () => boolean
  japaneseVoice?: () => boolean
  onGesture: () => void
  onComment: (line: string, aloud: boolean, speech: string, emotion?: ChatEmotion | null) => void
  onInterrupt: () => void
}

export interface ScreenWatchSharedRefs {
  pace: Ref<ScreenWatchPace>
  listenForGaps: Ref<boolean>
  selectedSourceId: Ref<string>
  notice: Ref<string>
}

function connectionKey(connection: ScreenWatchConnection | null): string {
  if (!connection) return ''
  if (connection.provider === 'chatgpt') return `chatgpt:${connection.chatgptClientId}:${connection.model}`
  if (connection.provider === 'strata') return `strata:${connection.origin}:${connection.strataProfile}`
  if (connection.hostConfig) return `api-host:${connection.origin}`
  return `api:${connection.origin}:${connection.baseUrl}:${connection.model}`
}

export function createCompanionScreenWatchEngine(options: ScreenWatchOptions, shared?: ScreenWatchSharedRefs) {
  const state = ref<'idle' | 'choosing' | 'watching' | 'paused'>('idle')
  const pace = shared?.pace ?? ref<ScreenWatchPace>('live')
  const listenForGaps = shared?.listenForGaps ?? ref(false)
  const audioAvailable = ref(false)
  const audioBusy = ref(false)
  const frameAvailable = ref(false)
  const comment = ref('')
  const notice = shared?.notice ?? ref('')
  const inspecting = ref(false)
  const nativeMode = computed(() => isLocalStudioHost())
  const sources = ref<NativeScreenSource[]>([])
  const loadingSources = ref(false)
  const selectedSourceId = shared?.selectedSourceId ?? ref('monitor:0')
  const activeSourceTitle = ref('')
  const browserSupported = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const supported = computed(() => nativeMode.value || browserSupported)
  const origin = computed(() => options.connection()?.origin || '')
  const canInspect = computed(() => state.value === 'watching' && !inspecting.value && !options.chatting())
  const status = computed(() => {
    if (state.value === 'paused') return tComposablesCompanionLazy('screenStatusPaused')
    if (inspecting.value) return tComposablesCompanionLazy('screenStatusInspecting')
    if (options.chatting()) return tComposablesCompanionLazy('screenStatusWaitingChat')
    if (options.drafting()) return tComposablesCompanionLazy('screenStatusDrafting')
    if (options.quiet()) return tComposablesCompanionLazy('screenStatusDnd')
    if (!frameAvailable.value) return nativeMode.value ? tComposablesCompanion('screenStatusWaitingTarget') : tComposablesCompanion('screenStatusWaitingShare')
    if (audioBusy.value) return tComposablesCompanionLazy('screenStatusWaitingAudio')
    return tComposablesCompanionLazy('screenStatusWatching')
  })

  let owner: AbortController | undefined
  let request: AbortController | undefined
  let sourceListController: AbortController | undefined
  let manualRequest = false
  let browserCapture: ReturnType<typeof createBrowserScreenCapture> | undefined
  let audio: AudioContext | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let audioTimer: ReturnType<typeof setInterval> | undefined
  let browserBaseline: ScreenWatchFrame | null = null
  let nativeBaselineLuma: string | undefined
  let lastActiveWindowTitle = ''
  let releaseCaptureExclusion: (() => void) | undefined
  let changedSamples = 0
  let lastAudio = -Infinity
  let lastRequest = -Infinity
  let unanswered = 0
  const recent: string[] = []
  const recentLines: string[] = []

  function clearCaptureExclusion() {
    const fn = releaseCaptureExclusion
    releaseCaptureExclusion = undefined
    fn?.()
  }

  async function ensureCaptureExclusion(current: AbortController) {
    if (releaseCaptureExclusion) return
    const releaseFn = await acquireCompanionCaptureExclusion()
    if (owner !== current || state.value !== 'watching' || current.signal.aborted) {
      releaseFn()
      return
    }
    releaseCaptureExclusion = releaseFn
  }

  function release(message = '') {
    clearTimeout(timer)
    clearInterval(audioTimer)
    clearCaptureExclusion()
    owner?.abort()
    request?.abort()
    owner = undefined
    request = undefined
    browserCapture?.close()
    browserCapture = undefined
    if (audio) void audio.close().catch(() => {})
    audio = undefined
    browserBaseline = null
    nativeBaselineLuma = undefined
    lastActiveWindowTitle = ''
    activeSourceTitle.value = ''
    recent.length = 0
    recentLines.length = 0
    changedSamples = 0
    audioAvailable.value = false
    audioBusy.value = false
    frameAvailable.value = false
    inspecting.value = false
    comment.value = ''
    state.value = 'idle'
    notice.value = message
    options.onInterrupt()
  }

  function schedule() {
    clearTimeout(timer)
    if (state.value === 'watching') {
      timer = setTimeout(() => { void sample(false) }, nativeMode.value ? NATIVE_SAMPLE_MS : BROWSER_SAMPLE_MS)
    }
  }

  function trackAudio() {
    const source = browserCapture
    if (!source) return
    const now = performance.now()
    audioAvailable.value = source.hasAudio()
    if (source.audioActive()) lastAudio = now
    audioBusy.value = audioAvailable.value && now - lastAudio < QUIET_MS
  }

  function startAudioMeter() {
    if (!audio) return
    clearInterval(audioTimer)
    trackAudio()
    audioTimer = setInterval(trackAudio, 150)
  }

  async function refreshSources() {
    if (!nativeMode.value || maintenanceFrozen()) return
    sourceListController?.abort()
    const controller = new AbortController()
    sourceListController = controller
    loadingSources.value = true
    try {
      const list = await listNativeScreenSources(controller.signal)
      if (sourceListController !== controller || controller.signal.aborted) return
      sources.value = list
      if (list.length && !list.some(item => item.id === selectedSourceId.value)) {
        selectedSourceId.value = list.find(item => item.primary)?.id || list[0]!.id
      }
    } catch (error) {
      if (sourceListController === controller && !controller.signal.aborted && !sources.value.length) {
        notice.value = error instanceof Error ? error.message : tComposablesCompanionLazy('screenListFailedFallbackPrimary')
      }
    } finally {
      if (sourceListController === controller) {
        sourceListController = undefined
        loadingSources.value = false
      }
    }
  }

  function selectSource(id: string) {
    if (!id || selectedSourceId.value === id) return
    selectedSourceId.value = id
    const matched = sources.value.find(item => item.id === id)
    if (matched) activeSourceTitle.value = matched.title
    if (nativeMode.value && state.value === 'watching') {
      nativeBaselineLuma = undefined
      changedSamples = 0
      notice.value = ''
      clearTimeout(timer)
      void sample(true)
    }
  }

  async function start(sourceId?: string) {
    if (state.value !== 'idle' || !supported.value || !options.connection() || !options.visible() || maintenanceFrozen()) return
    options.onGesture()
    if (nativeMode.value) {
      if (sourceId) selectedSourceId.value = sourceId
      const current = owner = new AbortController()
      const matched = sources.value.find(item => item.id === selectedSourceId.value)
      activeSourceTitle.value = matched?.title || tComposablesCompanionLazy('primaryDisplay')
      notice.value = ''
      comment.value = ''
      nativeBaselineLuma = undefined
      lastActiveWindowTitle = ''
      changedSamples = 0
      lastRequest = -Infinity
      unanswered = 0
      frameAvailable.value = true
      state.value = 'watching'
      await ensureCaptureExclusion(current)
      if (owner === current && state.value === 'watching') void sample(true)
      return
    }
    const current = owner = new AbortController()
    const picking = AbortSignal.any([current.signal, AbortSignal.timeout(60_000)])
    state.value = 'choosing'
    notice.value = ''
    const withAudio = listenForGaps.value && typeof AudioContext === 'function'
    let pendingStream: MediaStream | undefined
    try {
      // Pure web browser fallback (never used on desktop Tauri WebView2).
      const selection = navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: 1280 }, height: { max: 960 }, frameRate: { ideal: 3, max: 5 } },
        audio: withAudio,
      })
      if (withAudio) {
        try {
          audio = new AudioContext()
          void audio.resume().catch(() => {})
        } catch { audio = undefined }
      }
      void selection.then(stream => {
        if (!picking.aborted) pendingStream = stream
        else for (const track of stream.getTracks()) track.stop()
      }, () => {})
      const stream = await abortableTask(() => selection, picking)
      picking.throwIfAborted()
      browserCapture = createBrowserScreenCapture(stream, audio ?? null)
      pendingStream = undefined
      browserCapture.track.addEventListener('ended', () => {
        if (owner === current) release(tComposablesCompanionLazy('screenShareEnded'))
      }, { once: true, signal: current.signal })
      if (browserCapture.track.readyState === 'ended') throw new Error(tComposablesCompanionLazy('screenShareEnded'))
      await abortableTask(browserCapture.play, picking)
      picking.throwIfAborted()
      lastRequest = -Infinity
      lastAudio = performance.now()
      unanswered = 0
      state.value = 'watching'
      startAudioMeter()
      void sample(true)
    } catch (error) {
      for (const track of pendingStream?.getTracks() ?? []) track.stop()
      if (owner !== current) return
      const message = error instanceof DOMException && error.name === 'NotAllowedError' ? tComposablesCompanionLazy('screenShareDenied')
        : picking.reason instanceof DOMException && picking.reason.name === 'TimeoutError' ? tComposablesCompanionLazy('screenPickTimedOut')
          : tComposablesCompanionLazy('windowCannotStartScreenShare')
      release(message)
    }
  }

  function pause(message = '') {
    if (state.value !== 'watching') return
    clearTimeout(timer)
    clearInterval(audioTimer)
    clearCaptureExclusion()
    request?.abort()
    request = undefined
    inspecting.value = false
    state.value = 'paused'
    browserCapture?.pause(true)
    void audio?.suspend().catch(() => {})
    browserBaseline = null
    nativeBaselineLuma = undefined
    lastActiveWindowTitle = ''
    changedSamples = 0
    notice.value = message
    options.onInterrupt()
  }

  function resume() {
    const current = owner
    if (!current || state.value !== 'paused') return
    if (!nativeMode.value && !browserCapture) return
    notice.value = ''
    state.value = 'watching'
    lastAudio = performance.now()
    void audio?.resume().catch(() => {})
    void browserCapture?.pause(false)?.catch(() => {
      if (owner === current && state.value === 'watching') pause(tComposablesCompanionLazy('sharedScreenNotResumed'))
    })
    startAudioMeter()
    if (nativeMode.value) {
      void ensureCaptureExclusion(current).then(() => {
        if (owner === current && state.value === 'watching') schedule()
      })
      return
    }
    schedule()
  }

  async function requestComment(
    connection: ScreenWatchConnection,
    frameDataUrl: string,
    manual: boolean,
    current: AbortController,
    active: AbortController,
    activeWindowTitle = '',
  ) {
    const character = options.character()
    const signal = AbortSignal.any([active.signal, current.signal, AbortSignal.timeout(25_000)])
    const result = await requestScreenWatchComment({
      connection,
      character,
      frame: frameDataUrl,
      previous: comment.value,
      recentComments: recentLines,
      activeWindowTitle,
      manual,
      japaneseVoice: Boolean(options.japaneseVoice?.()),
      signal,
    })
    if (signal.aborted || owner !== current || state.value !== 'watching' || options.chatting() || (!manual && (options.quiet() || options.drafting()))) return
    const line = result.text
    if (!line) {
      if (manual) notice.value = tComposablesCompanionLazy('noScreenCommentReceived')
      return
    }
    const normalized = line.toLowerCase().replace(/[\s\p{P}]/gu, '')
    if (!normalized || !manual && recent.includes(normalized)) return
    recent.push(normalized)
    if (recent.length > 4) recent.shift()
    recentLines.push(line)
    if (recentLines.length > 3) recentLines.shift()
    if (!manual) unanswered++
    comment.value = line
    trackAudio()
    options.onComment(line, !options.quiet() && !audioBusy.value, result.speech, result.emotion)
  }

  async function sampleNative(manual: boolean, current: AbortController) {
    let active: AbortController | undefined
    try {
      if (options.chatting() || !manual && (options.drafting() || options.quiet())) return
      const now = performance.now()
      const baseCooldown = PACE_MS[pace.value] * (1 + Math.min(2, unanswered) * 0.25)
      const fastWindowCooldown = Math.max(5_000, PACE_MS[pace.value] * 0.5)
      if (!manual && now - lastRequest < fastWindowCooldown) return
      const probeSignal = AbortSignal.any([current.signal, AbortSignal.timeout(8_000)])
      const frame = await captureNativeScreenFrame({
        sourceId: selectedSourceId.value,
        baselineLuma: nativeBaselineLuma,
        forceImage: manual,
        maxDim: 1024,
        quality: 78,
      }, probeSignal)
      if (owner !== current || state.value !== 'watching' || current.signal.aborted) return
      frameAvailable.value = true
      activeSourceTitle.value = frame.sourceTitle
      const activeWindowTitle = frame.activeWindowTitle || ''
      const windowSwitched = Boolean(activeWindowTitle && lastActiveWindowTitle && activeWindowTitle !== lastActiveWindowTitle)
      if (activeWindowTitle) lastActiveWindowTitle = activeWindowTitle
      if (!nativeBaselineLuma) nativeBaselineLuma = frame.luma
      if (frame.changed) changedSamples++
      else changedSamples = 0
      const requiredCooldown = windowSwitched ? fastWindowCooldown : baseCooldown
      if (!manual && (now - lastRequest < requiredCooldown || (!frame.changed && !windowSwitched) || (!windowSwitched && changedSamples < 1))) return
      let imageDataUrl = frame.imageDataUrl
      let nextLuma = frame.luma
      if (!imageDataUrl && windowSwitched) {
        const forced = await captureNativeScreenFrame({
          sourceId: selectedSourceId.value,
          baselineLuma: nativeBaselineLuma,
          forceImage: true,
          maxDim: 1024,
          quality: 78,
        }, probeSignal)
        if (owner !== current || state.value !== 'watching' || current.signal.aborted) return
        imageDataUrl = forced.imageDataUrl
        nextLuma = forced.luma
      }
      if (!imageDataUrl) return
      const connection = options.connection()
      if (!connection) { release(tComposablesCompanionLazy('visionConnChangedRestartWatch')); return }
      nativeBaselineLuma = nextLuma
      changedSamples = 0
      lastRequest = now
      if (manual) unanswered = 0
      manualRequest = manual
      active = request = new AbortController()
      inspecting.value = true
      notice.value = ''
      await requestComment(connection, imageDataUrl, manual, current, active, activeWindowTitle)
    } catch (error) {
      if (owner !== current || current.signal.aborted || active?.signal.aborted) return
      if (error instanceof NativeScreenError) {
        if (error.code === 'SCREEN_SOURCE_GONE') {
          pause(tComposablesCompanionLazy('targetWindowClosed'))
          void refreshSources()
          return
        }
        if (error.code === 'SCREEN_SOURCE_MINIMIZED' || error.code === 'SCREEN_BLANK') {
          frameAvailable.value = false
          if (manual) notice.value = error.message
          return
        }
      }
      if (active) {
        pause(tComposablesCompanionLazy('visionServiceIncomplete'))
      } else if (manual) {
        notice.value = error instanceof Error ? error.message : tComposablesCompanionLazy('screenFrameReadFailed')
      }
    } finally {
      if (owner === current && (!active || request === active)) {
        request = undefined
        inspecting.value = false
        schedule()
      }
    }
  }

  async function sampleBrowser(manual: boolean, current: AbortController) {
    const source = browserCapture
    if (!source) return
    let active: AbortController | undefined
    try {
      if (source.track.readyState !== 'live') { release(tComposablesCompanionLazy('screenShareEnded')); return }
      if (options.chatting() || !manual && options.drafting()) return
      const now = performance.now()
      trackAudio()
      const frame = source.sample()
      frameAvailable.value = frame !== null
      if (!frame) {
        if (manual) notice.value = tComposablesCompanionLazy('screenUnavailableRestoreWindow')
        return
      }
      if (!browserBaseline) browserBaseline = frame
      const changed = screenWatchChanged(browserBaseline, frame)
      changedSamples = changed ? changedSamples + 1 : 0
      const cooldown = PACE_MS[pace.value] * (1 + Math.min(2, unanswered) * 0.25)
      if (!manual && (options.quiet() || changedSamples < 2 || now - lastRequest < cooldown || audioBusy.value)) return
      const connection = options.connection()
      if (!connection) { release(tComposablesCompanionLazy('visionConnChangedReselectShare')); return }
      const jpeg = source.jpeg()
      browserBaseline = frame
      changedSamples = 0
      lastRequest = now
      if (manual) unanswered = 0
      manualRequest = manual
      active = request = new AbortController()
      inspecting.value = true
      notice.value = ''
      await requestComment(connection, jpeg, manual, current, active)
    } catch {
      if (owner === current && !active?.signal.aborted && !current.signal.aborted) {
        pause(tComposablesCompanionLazy('visionServiceIncomplete'))
      }
    } finally {
      if (owner === current && (!active || request === active)) {
        request = undefined
        inspecting.value = false
        schedule()
      }
    }
  }

  async function sample(manual: boolean) {
    const current = owner
    if (!current || state.value !== 'watching' || request) return
    if (nativeMode.value) await sampleNative(manual, current)
    else await sampleBrowser(manual, current)
  }

  function inspectNow() {
    if (!canInspect.value) return
    options.onGesture()
    clearTimeout(timer)
    void sample(true)
  }

  function stopForChange() {
    if (owner) release(tComposablesCompanionLazy('charOrVisionChangedRestartWatch'))
  }
  watch([() => connectionKey(options.connection()), options.character, runtimeResourceIdentity], stopForChange, { flush: 'sync' })
  watch(options.visible, visible => {
    if (!visible && owner) release(tComposablesCompanionLazy('companionHiddenWatchEnded'))
  }, { flush: 'sync' })
  watch([options.chatting, options.drafting], ([busy, drafting]) => {
    if (!owner || !busy && (!drafting || manualRequest)) return
    unanswered = 0
    request?.abort()
    if (state.value === 'watching') options.onInterrupt()
  }, { flush: 'sync' })
  watch(options.quiet, quiet => {
    if (!quiet || !owner) return
    if (!manualRequest) request?.abort()
    options.onInterrupt()
  }, { flush: 'sync' })
  const unregister = registerMaintenanceParticipant(() => release())
  onDeactivated(() => { sourceListController?.abort(); release() })
  onScopeDispose(() => { sourceListController?.abort(); unregister(); release() })

  return {
    state,
    pace,
    listenForGaps,
    audioAvailable,
    comment,
    notice,
    supported,
    nativeMode,
    sources,
    loadingSources,
    selectedSourceId,
    activeSourceTitle,
    origin,
    canInspect,
    status,
    inspecting,
    refreshSources,
    selectSource,
    start,
    pause,
    resume,
    inspectNow,
    stopForChange,
    stop: () => release(),
  }
}
