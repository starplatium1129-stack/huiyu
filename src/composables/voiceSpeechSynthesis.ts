export interface AudioWithSource extends HTMLAudioElement {
  __sourceNode?: MediaElementAudioSourceNode | null
}

export type AudioEndReason = 'ended' | 'cancelled' | 'blocked'
  | 'load-error' | 'play-error' | 'load-timeout' | 'play-timeout'

export function removeAudioSource(audio: AudioWithSource) {
  try { audio.__sourceNode?.disconnect() } catch {}
  audio.__sourceNode = null
}

/** Automatic sentences and message replay share the same bounded lifecycle. */
export function playVoiceAudio(audio: AudioWithSource, options: {
  onStarted?: () => void
  onSlow?: (extension: number) => void
  onCleanup?: () => void
  loadTimeoutMs?: number
} = {}) {
  let finished = false, started = false, waitExtensions = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let resolveResult!: (reason: AudioEndReason) => void
  const result = new Promise<AudioEndReason>(resolve => { resolveResult = resolve })
  const finish = (reason: AudioEndReason) => {
    if (finished) return
    finished = true
    if (timer !== null) clearTimeout(timer)
    audio.removeEventListener('playing', onPlaying)
    audio.removeEventListener('ended', onEnded); audio.removeEventListener('error', onError)
    // Removing the source also cancels a still-downloading sentence before a retry.
    audio.pause(); audio.removeAttribute('src'); audio.load(); removeAudioSource(audio)
    options.onCleanup?.()
    resolveResult(reason)
  }
  const loadDeadline = options.loadTimeoutMs === undefined ? undefined : performance.now() + options.loadTimeoutMs
  const scheduleLoadTimeout = () => {
    timer = setTimeout(() => {
      if (finished || started) return
      // Preserve the existing three loading windows unless the selected
      // engine reports a different bounded cold-start budget.
      const canWait = loadDeadline === undefined ? waitExtensions < 2 : performance.now() < loadDeadline
      if (audio.readyState < 2 && audio.networkState === 2 && canWait) {
        waitExtensions++
        options.onSlow?.(waitExtensions)
        scheduleLoadTimeout()
      } else finish('load-timeout')
    }, loadDeadline === undefined ? 90_000 : Math.max(1, Math.min(90_000, loadDeadline - performance.now())))
  }
  function onPlaying() {
    if (finished || started) return
    started = true
    if (timer !== null) clearTimeout(timer)
    // A resumed playing event must not extend the deadline indefinitely.
    timer = setTimeout(() => finish('play-timeout'), 270_000)
    options.onStarted?.()
  }
  function onEnded() { finish('ended') }
  function onError() { finish(started ? 'play-error' : 'load-error') }
  audio.addEventListener('playing', onPlaying)
  audio.addEventListener('ended', onEnded); audio.addEventListener('error', onError)
  scheduleLoadTimeout()
  void audio.play().catch(error => {
    finish(error instanceof DOMException && error.name === 'NotAllowedError'
      ? 'blocked' : started ? 'play-error' : 'load-error')
  })
  return { result, cancel: () => finish('cancelled') }
}

type SystemSpeechRequest = {
  text: string
  language: 'zh' | 'ja'
  volume: number
  onStarted?: () => void
  onMouth?: (value: number) => void
  onAudioLevel?: (level: number, peak: number) => void
} & ({ voice: string } | { rate: number; pitch: number })

export function isSystemSpeechSupported(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function'
      && typeof window.speechSynthesis?.speak === 'function' && typeof window.speechSynthesis.cancel === 'function'
  } catch { return false }
}

type SystemSpeechPlayback = { cancel: () => void; result: Promise<AudioEndReason> }
// Browsers expose a single speech queue, shared by chat, replay and previews.
// Detach callbacks and settle the previous owner even if cancel emits no event.
let activeSpeech: SystemSpeechPlayback | null = null

function pickSystemVoice(language: 'zh' | 'ja'): SpeechSynthesisVoice | null {
  if (!isSystemSpeechSupported()) return null
  const voices = window.speechSynthesis.getVoices()
  if (!voices.length) return null
  const prefix = language === 'ja' ? 'ja' : 'zh'
  const preferred = language === 'ja' ? 'ja-jp' : 'zh-cn'
  return voices.find(v => v.lang.toLowerCase() === preferred)
    ?? voices.find(v => v.lang.toLowerCase().startsWith(prefix))
    ?? null
}

export function playSystemSpeech(request: SystemSpeechRequest): SystemSpeechPlayback {
  let utterance: SpeechSynthesisUtterance
  try {
    if (!isSystemSpeechSupported()) throw new Error('系统朗读不可用')
    utterance = new SpeechSynthesisUtterance(request.text)
    utterance.lang = request.language === 'ja' ? 'ja-JP' : 'zh-CN'
    utterance.volume = Math.max(0, Math.min(1, request.volume))
    if ('voice' in request) {
      utterance.pitch = request.voice === 'nene' ? 1.08 : 0.96
      utterance.rate = request.voice === 'nene' ? 1.02 : 0.97
      const matchedVoice = pickSystemVoice(request.language)
      if (matchedVoice) utterance.voice = matchedVoice
    } else {
      // The studio previews pacing with the system default, not a chat voice.
      utterance.rate = request.rate
      utterance.pitch = request.pitch
    }
  } catch {
    return { cancel: () => {}, result: Promise.resolve('play-error') }
  }
  let settled = false
  let frame = 0
  let speaking = false
  let started = false
  let timer: ReturnType<typeof setTimeout>
  let finish: (reason: AudioEndReason) => void = () => {}
  const result = new Promise<AudioEndReason>((resolve) => {
    finish = resolve
  })

  const stopEnvelope = () => {
    speaking = false
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    request.onMouth?.(0)
    request.onAudioLevel?.(0, 0)
  }

  const startEnvelope = () => {
    if (speaking || document.hidden || (!request.onMouth && !request.onAudioLevel)) return
    speaking = true
    const t0 = performance.now()
    const tick = () => {
      if (!speaking || document.hidden) {
        frame = 0
        request.onMouth?.(0)
        request.onAudioLevel?.(0, 0)
        return
      }
      const elapsed = (performance.now() - t0) / 1000
      const level = Math.min(
        0.85,
        Math.max(0.08, 0.34 + 0.28 * Math.sin(elapsed * 13.5) + 0.16 * Math.cos(elapsed * 21.0)),
      )
      request.onMouth?.(level)
      request.onAudioLevel?.(level, Math.min(1, level * 1.15))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  const settle = (reason: AudioEndReason, stopNative = false) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    utterance.onstart = null
    utterance.onend = null
    utterance.onerror = null
    if (activeSpeech === handle) {
      activeSpeech = null
      if (stopNative) {
        try { window.speechSynthesis.cancel() } catch { /* desktop is closing */ }
      }
    }
    stopEnvelope()
    finish(reason)
  }
  const handle: SystemSpeechPlayback = { result, cancel: () => settle('cancelled', true) }
  utterance.onstart = () => {
    if (settled || started) return
    started = true
    clearTimeout(timer)
    timer = setTimeout(() => settle('play-timeout', true), 270_000)
    request.onStarted?.()
    startEnvelope()
  }
  utterance.onend = () => settle('ended')
  utterance.onerror = () => settle('play-error')

  activeSpeech?.cancel()
  activeSpeech = handle
  timer = setTimeout(() => settle('load-timeout', true), 90_000)
  try { window.speechSynthesis.speak(utterance) }
  catch { settle('play-error') }
  return handle
}
