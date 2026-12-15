import { computed, onDeactivated, onScopeDispose, ref, watch } from 'vue'
import { requestScreenWatchComment, type ScreenWatchConnection } from '@/api/chatApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { maintenanceFrozen, registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { abortableTask } from '@/utils/abortableTask'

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
          if (Math.abs(before.luma[pixel]! - after.luma[pixel]!) >= 22) changed++
        }
      }
      total += changed
      strongest = Math.max(strongest, changed)
    }
  }
  return total >= 110 || strongest >= 24
}

function createScreenWatchCapture(stream: MediaStream, audioContext: AudioContext | null) {
  const video = document.createElement('video')
  const thumbnail = document.createElement('canvas')
  thumbnail.width = GRID_WIDTH
  thumbnail.height = GRID_HEIGHT
  const smallContext = thumbnail.getContext('2d', { willReadFrequently: true })
  if (!smallContext) throw new Error('当前窗口无法读取共享画面。')
  const image = document.createElement('canvas')
  const track = stream.getVideoTracks()[0]
  if (!track || track.readyState !== 'live') throw new Error('没有取得可用的共享画面。')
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
    const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight))
    image.width = Math.max(1, Math.round(video.videoWidth * scale))
    image.height = Math.max(1, Math.round(video.videoHeight * scale))
    const context = image.getContext('2d')
    if (!context) throw new Error('共享画面暂时无法转换。')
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

const SAMPLE_MS = 750
const QUIET_MS = 1500
const PACE_MS = { quiet: 55_000, balanced: 28_000 }

interface ScreenWatchOptions {
  connection: () => ScreenWatchConnection | null
  character: () => string
  visible: () => boolean
  chatting: () => boolean
  drafting: () => boolean
  quiet: () => boolean
  onGesture: () => void
  onComment: (line: string, aloud: boolean) => void
  onInterrupt: () => void
}

export function useCompanionScreenWatch(options: ScreenWatchOptions) {
  const state = ref<'idle' | 'choosing' | 'watching' | 'paused'>('idle')
  const pace = ref<keyof typeof PACE_MS>('quiet')
  const listenForGaps = ref(false)
  const audioAvailable = ref(false)
  const audioBusy = ref(false)
  const frameAvailable = ref(false)
  const comment = ref('')
  const notice = ref('')
  const inspecting = ref(false)
  const supported = typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const origin = computed(() => options.connection()?.origin || '')
  const canInspect = computed(() => state.value === 'watching' && !inspecting.value && !options.chatting())
  const status = computed(() => {
    if (state.value === 'paused') return '已暂停'
    if (inspecting.value) return '正在看画面'
    if (options.chatting()) return '等待对话空闲'
    if (options.drafting()) return '编辑草稿中'
    if (options.quiet()) return '勿扰中'
    if (!frameAvailable.value) return '等待共享画面'
    if (audioBusy.value) return '等待声音空档'
    return '陪看中'
  })
  let owner: AbortController | undefined
  let request: AbortController | undefined
  let manualRequest = false
  let capture: ReturnType<typeof createScreenWatchCapture> | undefined
  let audio: AudioContext | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let audioTimer: ReturnType<typeof setInterval> | undefined
  let baseline: ScreenWatchFrame | null = null
  let changedSamples = 0
  let lastAudio = -Infinity
  let lastRequest = -Infinity
  let unanswered = 0
  const recent: string[] = []

  function release(message = '') {
    clearTimeout(timer)
    clearInterval(audioTimer)
    owner?.abort()
    request?.abort()
    owner = undefined
    request = undefined
    capture?.close()
    capture = undefined
    if (audio) void audio.close().catch(() => {})
    audio = undefined
    baseline = null
    recent.length = 0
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
    if (state.value === 'watching') timer = setTimeout(() => { void sample(false) }, SAMPLE_MS)
  }

  function trackAudio() {
    const source = capture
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

  async function start() {
    if (state.value !== 'idle' || !supported || !options.connection() || !options.visible() || maintenanceFrozen()) return
    options.onGesture()
    const current = owner = new AbortController()
    const picking = AbortSignal.any([current.signal, AbortSignal.timeout(60_000)])
    state.value = 'choosing'
    notice.value = ''
    const withAudio = listenForGaps.value && typeof AudioContext === 'function'
    let pendingStream: MediaStream | undefined
    try {
      // Start the browser picker in the original click. A late grant after
      // cancellation owns no session and its tracks must be stopped immediately.
      const selection = navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'window', width: { max: 1280 }, height: { max: 960 }, frameRate: { ideal: 3, max: 5 } },
        audio: withAudio,
      })
      if (withAudio) {
        try {
          audio = new AudioContext()
          void audio.resume().catch(() => {})
        } catch { audio = undefined }
      }
      // A stop can win after the picker resolves but before the await
      // resumes. Keep ownership local until capture can release the tracks.
      void selection.then(stream => {
        if (!picking.aborted) pendingStream = stream
        else for (const track of stream.getTracks()) track.stop()
      }, () => {})
      const stream = await abortableTask(() => selection, picking)
      picking.throwIfAborted()
      capture = createScreenWatchCapture(stream, audio ?? null)
      pendingStream = undefined
      capture.track.addEventListener('ended', () => {
        if (owner === current) release('屏幕共享已结束。')
      }, { once: true, signal: current.signal })
      if (capture.track.readyState === 'ended') throw new Error('屏幕共享已结束。')
      await abortableTask(capture.play, picking)
      picking.throwIfAborted()
      lastRequest = -Infinity
      lastAudio = performance.now()
      unanswered = 0
      state.value = 'watching'
      startAudioMeter()
      schedule()
    } catch (error) {
      for (const track of pendingStream?.getTracks() ?? []) track.stop()
      if (owner !== current) return
      const message = error instanceof DOMException && error.name === 'NotAllowedError' ? '屏幕共享已取消或未获允许。'
        : picking.reason instanceof DOMException && picking.reason.name === 'TimeoutError' ? '等待选择画面超时。'
          : '当前窗口无法开始屏幕共享。'
      release(message)
    }
  }

  function pause(message = '') {
    if (!capture || state.value !== 'watching') return
    clearTimeout(timer)
    clearInterval(audioTimer)
    request?.abort()
    request = undefined
    inspecting.value = false
    state.value = 'paused'
    capture.pause(true)
    void audio?.suspend().catch(() => {})
    baseline = null
    changedSamples = 0
    notice.value = message
    options.onInterrupt()
  }

  function resume() {
    const current = owner
    if (!current || !capture || state.value !== 'paused') return
    notice.value = ''
    state.value = 'watching'
    lastAudio = performance.now()
    void audio?.resume().catch(() => {})
    void capture.pause(false)?.catch(() => {
      if (owner === current && state.value === 'watching') pause('共享画面还未恢复，请检查共享窗口。')
    })
    startAudioMeter()
    schedule()
  }

  async function sample(manual: boolean) {
    const current = owner
    const source = capture
    if (!current || !source || state.value !== 'watching' || request) return
    let active: AbortController | undefined
    try {
      if (source.track.readyState !== 'live') { release('屏幕共享已结束。'); return }
      if (options.chatting() || !manual && options.drafting()) return
      const now = performance.now()
      trackAudio()
      const frame = source.sample()
      frameAvailable.value = frame !== null
      if (!frame) {
        if (manual) notice.value = '画面暂不可用，请恢复共享窗口后重试。'
        return
      }
      if (!baseline) baseline = frame
      const changed = screenWatchChanged(baseline, frame)
      changedSamples = changed ? changedSamples + 1 : 0
      const cooldown = PACE_MS[pace.value] * (1 + Math.min(4, unanswered) * 0.45)
      if (!manual && (options.quiet() || changedSamples < 2 || now - lastRequest < cooldown
        || audioBusy.value)) return
      const connection = options.connection()
      if (!connection) { release('视觉聊天连接已改变，请重新选择共享画面。'); return }
      const character = options.character()
      const jpeg = source.jpeg()
      baseline = frame
      changedSamples = 0
      lastRequest = now
      if (manual) unanswered = 0
      manualRequest = manual
      active = request = new AbortController()
      inspecting.value = true
      notice.value = ''
      const signal = AbortSignal.any([active.signal, current.signal, AbortSignal.timeout(25_000)])
      const line = await requestScreenWatchComment({ connection, character, frame: jpeg, manual, previous: comment.value, signal })
      if (signal.aborted || owner !== current || state.value !== 'watching' || options.chatting() || (!manual && (options.quiet() || options.drafting()))) return
      if (!line) {
        if (manual) notice.value = '这次没有收到可展示的短评。'
        return
      }
      const normalized = line.toLowerCase().replace(/[\s\p{P}]/gu, '')
      if (!normalized || !manual && recent.includes(normalized)) return
      recent.push(normalized)
      if (recent.length > 4) recent.shift()
      if (!manual) unanswered++
      comment.value = line
      trackAudio()
      options.onComment(line, !options.quiet() && !audioBusy.value)
    } catch {
      if (owner === current && !active?.signal.aborted && !current.signal.aborted) {
        pause('视觉服务没有完成这次看屏。请确认聊天模型支持图片，或稍后继续。')
      }
    } finally {
      if (owner === current && (!active || request === active)) {
        request = undefined
        inspecting.value = false
        schedule()
      }
    }
  }

  function inspectNow() {
    if (!canInspect.value) return
    options.onGesture()
    clearTimeout(timer)
    void sample(true)
  }

  function stopForChange() {
    if (owner) release('角色或视觉连接已变化，请重新选择共享画面。')
  }
  watch([options.connection, options.character, runtimeResourceIdentity], stopForChange, { flush: 'sync' })
  watch(options.visible, visible => {
    if (!visible && owner) release('桌宠已隐藏，屏幕共享已结束。')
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
  onDeactivated(() => release())
  onScopeDispose(() => { unregister(); release() })

  return { state, pace, listenForGaps, audioAvailable, comment, notice, supported, origin, canInspect, status, inspecting,
    start, pause, resume, inspectNow, stopForChange, stop: () => release() }
}
