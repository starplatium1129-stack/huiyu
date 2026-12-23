import { IRODORI_ENGINE, IRODORI_REQUEST_TIMEOUT_MS } from '../../application/voice/enginePolicy.ts'
import { reactive, shallowReactive } from 'vue'
import { resolveRuntimeUrl, runtimeResourceCors } from '../../platform/runtimeUrl.ts'
import { isAbortError } from '../../utils/stream.ts'
import type { VoicePcmStream } from '../voicePcmStream.ts'
import type { IrodoriTiming } from './irodoriPauses.ts'
import { playSystemSpeech, playVoiceAudio, removeAudioSource, type AudioWithSource, type AudioEndReason } from '../voiceSpeechSynthesis.ts'
import { voiceErrorMessage, type VoiceDelivery } from '../useVoicePreparation.ts'
import { tComposablesMedia } from '../../i18n/composablesMedia.ts'

// Only WAV blobs are bounded; lightweight /api/tts URLs remain replayable.
// The backend may synthesize again once its own bounded cache evicts a clip.
const MAX_REPLAY_MESSAGES = 8
const MAX_REPLAY_BYTES = 16 * 1024 * 1024
interface ReplayCacheClip { url: string }
interface ReplayCacheEntry { mid: string; url: string; fallback: string; blob: Blob; bytes: number; pinned: boolean; removed: boolean }

class VoiceReplayCache {
  private entries = new Map<ReplayCacheClip, ReplayCacheEntry>()
  private bytes = 0

  remember(mid: string, clip: ReplayCacheClip, blob: Blob, fallback: string) {
    clip.url = fallback
    if (blob.size > MAX_REPLAY_BYTES) return
    const entry = { mid, url: URL.createObjectURL(blob), fallback, blob, bytes: blob.size, pinned: false, removed: false }
    clip.url = entry.url
    this.entries.set(clip, entry); this.bytes += entry.bytes
    while (this.bytes > MAX_REPLAY_BYTES || new Set([...this.entries.values()].map(value => value.mid)).size > MAX_REPLAY_MESSAGES) {
      const oldest = [...this.entries].find(([, value]) => !value.pinned)
      if (!oldest) break
      this.remove(oldest[0])
    }
  }

  /** Detached references to already collected WAVs; never fetch a TTS fallback URL. */
  blobs(clips: readonly ReplayCacheClip[]): Blob[] {
    // A prefetched sentence can finish before the one currently streaming.
    const result: Blob[] = []
    for (const clip of clips) {
      const entry = this.entries.get(clip)
      if (entry && !entry.removed) result.push(entry.blob)
    }
    return result
  }

  // Removing a message during replay must not revoke its currently playing URL.
  pin(clip: ReplayCacheClip): () => void {
    const entry = this.entries.get(clip)
    if (!entry) return () => {}
    entry.pinned = true
    return () => {
      entry.pinned = false
      if (entry.removed) this.remove(clip)
    }
  }

  remove(clip: ReplayCacheClip) {
    const entry = this.entries.get(clip)
    if (!entry) return
    clip.url = entry.fallback
    if (entry.pinned) { entry.removed = true; return }
    this.entries.delete(clip); this.bytes -= entry.bytes
    URL.revokeObjectURL(entry.url)
  }
}

export interface VoiceMessageSource {
  matches: (prefix?: string) => boolean
  previous?: { mid: string; content: string }
}

interface ReplayClip {
  url: string
  emotion: string
  timing?: IrodoriTiming
  source?: { voice: string; delivery: VoiceDelivery; message?: VoiceMessageSource }
  speechText?: string
  speechVoice?: string
  speechLanguage?: 'zh' | 'ja'
}

export interface SynthesizedClip extends ReplayClip {
  stream?: VoicePcmStream
}

interface QueuedClip extends SynthesizedClip {
  mid: string
  session: number
  audio?: AudioWithSource
  /** 整句播放失败时的剩余重试次数；已经开播的句子不重复生成。 */
  retryLeft?: number
  recorded?: ReplayClip
  observed?: boolean
}

type AudioContextConstructor = new (options?: AudioContextOptions) => AudioContext

function playbackError(reason: AudioEndReason): string {
  if (reason === 'load-timeout') return tComposablesMedia('voiceLoadTimeout')
  if (reason === 'play-timeout') return tComposablesMedia('voicePlayTimeout')
  if (reason === 'blocked') return tComposablesMedia('voiceBlocked')
  if (reason === 'load-error') return tComposablesMedia('voiceLoadError')
  if (reason === 'play-error') return tComposablesMedia('voicePlayError')
  return ''
}

export function createVoicePlaybackEngine(options: {
  getSession: () => number
  refreshAvailability: () => Promise<unknown>
  canRequest: (voice: string, delivery: VoiceDelivery, retain?: boolean) => boolean
  hasPending: () => boolean
  onNeedIrodoriClip: () => void
  isDestroyed: () => boolean
  stopForReplay: () => void
  notifyActivity: () => void
  onStatus: (text: string) => void
  onError: (msg: string) => void
  onSpeaking: (v: boolean, mid?: string, speculativeHit?: 'hit' | 'inflight-hit' | 'miss' | null) => void
  onExpression: (emotion: string) => void
  onMouth: (v: number) => void
  onAudioLevel: (level: number, peak: number) => void
}) {
  const {
    getSession, hasPending, isDestroyed, stopForReplay, notifyActivity,
    onStatus, onError, onSpeaking, onExpression, onMouth, onAudioLevel,
  } = options

  let queue: QueuedClip[] = []
  let current: QueuedClip | null = null
  let replayClips: ReplayClip[] | null = null
  let replayTail: { last: ReplayClip; resolve: (ok: boolean) => void } | null = null
  let currentAudio: AudioWithSource | null = null
  let replayAudio: AudioWithSource | null = null
  let currentPcm: VoicePcmStream | null = null
  // Track replay records per message without proxying audio or stream resources.
  const messageAudio = shallowReactive(new Map<string, ReplayClip[]>())
  const replayCache = new VoiceReplayCache()
  let audioContext: AudioContext | null = null
  let analyser: AnalyserNode | null = null
  let gainNode: GainNode | null = null
  let lipFrame = 0
  let lipSmooth = 0
  let _warnedAnalyser = false
  let cancelPlayback: (() => void) | null = null
  let cancelReplay: (() => void) | null = null
  let volume = 1

  function ensureAudioContext() {
    if (isDestroyed()) return
    if (!audioContext) {
      try {
        const audioWindow = window as Window & typeof globalThis & {
          webkitAudioContext?: AudioContextConstructor
        }
        const AC: AudioContextConstructor | undefined = audioWindow.AudioContext || audioWindow.webkitAudioContext
        if (!AC) return
        // VoxCPM2 sends 48 kHz PCM. Match it in the playback graph so the
        // browser can resample its mixed output rather than each short buffer.
        try { audioContext = new AC({ sampleRate: 48_000 }) }
        catch { audioContext = new AC() } // Older engines may reject a requested rate.
        const ac = audioContext!
        analyser = ac.createAnalyser(); analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.5
        gainNode = ac.createGain(); gainNode.gain.value = volume
        analyser.connect(gainNode); gainNode.connect(ac.destination)
      } catch { releaseAudioContext() }
    }
    if (audioContext?.state === 'suspended') audioContext.resume().catch(() => {})
  }

  function releaseAudioContext() {
    try { analyser?.disconnect() } catch {}
    try { gainNode?.disconnect() } catch {}
    if (audioContext) void audioContext.close().catch(() => {})
    audioContext = null; analyser = null; gainNode = null
  }

  function isPlaying() { return Boolean(current || replayClips) }
  function isPlayingOrQueued() { return Boolean(isPlaying() || queue.length) }

  function observeStream(item: QueuedClip) {
    if (!item.stream || item.observed) return
    item.observed = true
    void item.stream.start().then(blob => {
      if (item.session !== getSession() || !item.recorded || !messageAudio.get(item.mid)?.includes(item.recorded)) return
      replayCache.remember(item.mid, item.recorded, blob, item.url)
    }).catch(() => {}) // Playback reports a prefetched failure once it owns this clip.
  }

  let lastSpokenMid = ''
  let previous: { mid: string; ended: number; timing: IrodoriTiming } | undefined

  function rememberEnd(mid: string, timing?: IrodoriTiming) {
    previous = timing ? { mid, ended: performance.now(), timing } : undefined
  }

  function speechDeadline(mid: string, timing?: IrodoriTiming) {
    if (!timing || !previous || previous.mid !== mid) return 0
    const target = timing.paragraph ? 820 : previous.timing.afterMs
    return previous.ended + target - previous.timing.trailingMs
  }

  function prefetch() {
    if (!current || !queue.length) return
    const lookahead = current.source?.delivery.engineId === 'openai-tts' ? 2 : 1
    for (const next of queue.slice(0, lookahead)) {
      if (!next || next.speechText) continue
      if (next.stream && (!next.timing || (audioContext && analyser))) { observeStream(next); continue }
      if (!next.audio) { next.audio = createAudio(next.url); next.audio.load() }
    }
  }

  function createAudio(url: string): AudioWithSource {
    const audio = new Audio() as AudioWithSource
    audio.preload = 'auto'
    audio.crossOrigin = runtimeResourceCors() ?? null
    audio.src = resolveRuntimeUrl(url)
    return audio
  }

  function attachAnalyser(audio: AudioWithSource) {
    audio.volume = volume
    if (!audioContext || !analyser) return
    try {
      if (!audio.__sourceNode) { audio.__sourceNode = audioContext.createMediaElementSource(audio); audio.__sourceNode.connect(analyser) }
      audio.volume = 1 // The connected GainNode owns volume; avoid applying it twice.
    } catch {
      removeAudioSource(audio)
      if (!_warnedAnalyser) { _warnedAnalyser = true; onError(tComposablesMedia('voiceAnalyserBlocked')) }
    }
  }

  function startLipSync() {
    if (lipFrame || !analyser || document.hidden || isDestroyed()) return
    const samples = new Uint8Array(analyser.fftSize)
    const tick = () => {
      const audio = currentAudio || replayAudio; let target = 0
      let peak = 0
      if ((audio && !audio.paused && !audio.ended) || currentPcm?.playing) {
        analyser!.getByteTimeDomainData(samples); let sum = 0
        for (const s of samples) {
          const n = (s - 128) / 128
          sum += n * n
          peak = Math.max(peak, Math.abs(n))
        }
        // GPT-SoVITS WAV peaks are comparatively quiet after browser mixing.
        // Keep real RMS data, but calibrate it into Cubism's 0..1 mouth range.
        target = Math.min(1, Math.sqrt(sum / samples.length) * 6.5)
      }
      lipSmooth += (target - lipSmooth) * 0.35
      if (lipSmooth < 0.015) lipSmooth = 0
      onMouth(lipSmooth)
      onAudioLevel(lipSmooth, Math.min(1, peak * 2.2))
      if ((audio && !audio.ended) || currentPcm || lipSmooth > 0.01) lipFrame = requestAnimationFrame(tick)
      else stopLipSync()
    }
    lipFrame = requestAnimationFrame(tick)
  }

  function stopLipSync() {
    if (lipFrame) cancelAnimationFrame(lipFrame)
    lipFrame = 0; lipSmooth = 0; onMouth(0); onAudioLevel(0, 0)
  }

  function setVolume(value: number) {
    volume = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1
    if (audioContext && gainNode) gainNode.gain.linearRampToValueAtTime(volume, audioContext.currentTime + 0.05)
    for (const audio of [currentAudio, replayAudio]) if (audio) audio.volume = audio.__sourceNode ? 1 : volume
  }

  function onVisibilityChange() { if (document.hidden) stopLipSync(); else if (currentAudio || currentPcm || replayAudio) startLipSync() }
  document.addEventListener('visibilitychange', onVisibilityChange)

  function enqueueSynthesized(item: SynthesizedClip, mid: string, sess: number) {
    const clips = messageAudio.get(mid) || reactive<ReplayClip[]>([])
    const stored = reactive<ReplayClip>({
      // Keep a manual route even if stop cancels this stream before EOF.
      // Only a complete WAV may replace it, and storing a URL starts no request.
      url: item.url,
      source: item.source,
      timing: item.timing,
      emotion: item.emotion || 'neutral',
      ...(item.speechText ? { speechText: item.speechText, speechVoice: item.speechVoice, speechLanguage: item.speechLanguage } : {}),
    })
    clips.push(stored); messageAudio.set(mid, clips)
    queue.push({ ...item, mid, session: sess, recorded: stored })
    pump(sess); prefetch()
  }

  // A successful restart includes the queued suffix, not just the replayed prefix.
  function settleReplayTail(ok: boolean, item?: QueuedClip) {
    if (!replayTail || (ok && replayTail.last !== item?.recorded)) return
    replayTail.resolve(ok); replayTail = null
  }

  function systemSpeechInterrupted(reason: AudioEndReason) {
    if (reason !== 'cancelled' && reason !== 'load-timeout' && reason !== 'play-timeout') return false
    // Another owner (e.g. a voice preview) took over, or the speech driver
    // never signalled completion. Don't dispatch the queued tail over it.
    stopForReplay()
    onStatus('')
    if (reason !== 'cancelled') onError(tComposablesMedia('voiceSystemTimeout'))
    return true
  }

  function pump(sess: number) {
    if (isPlaying() || !queue.length || sess !== getSession()) return
    const item = queue.shift()
    if (!item) return
    const seamlessSameMessage = lastSpokenMid === item.mid
    current = item
    lastSpokenMid = item.mid
    if (!seamlessSameMessage) {
      onSpeaking(false); onExpression('neutral'); stopLipSync()
    }
    if (item.speechText) {
      const speech = playSystemSpeech({
        text: item.speechText,
        voice: item.speechVoice || 'nene',
        language: item.speechLanguage || 'zh',
        volume,
        onStarted: () => {
          if (sess === getSession() && current === item) {
            onExpression(item.emotion); onSpeaking(true, item.mid); onStatus(tComposablesMedia('voiceSystemSpeaking'))
          }
        },
        onMouth,
        onAudioLevel,
      })
      cancelPlayback = speech.cancel
      onStatus(tComposablesMedia('voiceSystemSpeaking')); notifyActivity()
      void speech.result.then(reason => {
        if (sess !== getSession() || current !== item) return
        cancelPlayback = null; current = null
        if (systemSpeechInterrupted(reason)) return
        settleReplayTail(reason === 'ended', item)
        if (reason === 'play-error') onError(tComposablesMedia('voiceSystemFailedGuide'))
        if (!queue.length || reason !== 'ended') {
          lastSpokenMid = ''
          stopLipSync()
          onSpeaking(false, item.mid); onExpression('neutral'); onStatus(hasPending() ? tComposablesMedia('voiceSynthesizing') : '')
        }
        pump(sess); prefetch(); notifyActivity()
      })
      return
    }
    if (item.stream && audioContext && analyser) {
      const stream = item.stream
      let streamStarted = false
      let degradedToFull = false, streamFailed = false
      let prepareNext: ReturnType<typeof setTimeout> | undefined
      currentPcm = stream; observeStream(item)
      cancelPlayback = () => stream.cancel()
      onStatus(tComposablesMedia('voiceSynthesizing')); notifyActivity()
      void stream.play(audioContext, analyser, () => {
        if (sess !== getSession() || currentPcm !== stream) return
        streamStarted = true
        onExpression(item.emotion); onSpeaking(true, item.mid, stream.speculativeHit); onStatus(tComposablesMedia('voicePlaying')); startLipSync()
        // Collect as much context as possible while this clip is playing.
        // Only request the next complete sentences if the queue would run dry.
        if (item.timing) void stream.start().then(() => {
          if (currentPcm !== stream || sess !== getSession() || queue.length) return
          prepareNext = setTimeout(() => {
            if (currentPcm === stream && sess === getSession() && !queue.length) options.onNeedIrodoriClip()
          }, Math.max(0, stream.remainingMs - 500))
        }, () => { /* stream.play reports failures */ })
      }, speechDeadline(item.mid, item.timing)).catch(async e => {
        if (sess !== getSession() || currentPcm !== stream || isAbortError(e)) return
        // Graceful degradation: if PCM streaming fails before any audio has played,
        // fall back transparently to whole-clip WAV playback once.
        if (!streamStarted && item.url && item.retryLeft !== 0) {
          await options.refreshAvailability()
          if (sess !== getSession() || currentPcm !== stream) return
          degradedToFull = true
          queue.unshift({ ...item, stream: undefined, audio: undefined, retryLeft: 0 })
          return
        }
        streamFailed = true
        onError(tComposablesMedia('voiceOneLineFailed', { error: voiceErrorMessage(e) }))
      })
        .finally(() => {
          clearTimeout(prepareNext)
          if (sess !== getSession() || currentPcm !== stream) return
          currentPcm = null; current = null; cancelPlayback = null
          if (streamStarted && !streamFailed) rememberEnd(item.mid, item.timing)
          if (!degradedToFull) settleReplayTail(!streamFailed, item)
          if (!queue.length && !degradedToFull) {
            lastSpokenMid = ''
            onSpeaking(false, item.mid); onExpression('neutral'); onStatus(hasPending() ? tComposablesMedia('voiceSynthesizing') : '')
          }
          pump(sess); prefetch(); notifyActivity()
        })
      prefetch(); return
    }
    item.stream?.cancel()
    const wait = speechDeadline(item.mid, item.timing) - performance.now() - (item.timing?.leadingMs ?? 0)
    if (wait > 0) {
      const timer = setTimeout(() => {
        if (sess === getSession() && current === item) playWhole(item, sess)
      }, wait)
      cancelPlayback = () => {
        clearTimeout(timer)
        item.audio?.removeAttribute('src')
        item.audio?.load()
      }
      return
    }
    playWhole(item, sess)
  }

  function playWhole(item: QueuedClip, sess: number) {
    const audio = item.audio || createAudio(item.url)
    currentAudio = audio; attachAnalyser(audio)
    onStatus(tComposablesMedia('voiceSynthesizing')); notifyActivity()
    const playback = playVoiceAudio(audio, {
      loadTimeoutMs: item.source?.delivery.engineId === IRODORI_ENGINE ? IRODORI_REQUEST_TIMEOUT_MS : undefined,
      onStarted: () => { if (sess === getSession() && currentAudio === audio) { onExpression(item.emotion); onSpeaking(true, item.mid); onStatus(tComposablesMedia('voicePlaying')); startLipSync() } },
      onSlow: extension => { if (sess === getSession() && currentAudio === audio) onStatus(extension === 1 ? tComposablesMedia('voiceSlowWait') : tComposablesMedia('voiceVerySlowWait')) },
    })
    cancelPlayback = playback.cancel
    void playback.result.then(async reason => {
      if (sess !== getSession() || currentAudio !== audio) return
      // Media elements do not expose an HTTP 409. Verify that this turn
      // still owns the selected engine before requesting a second copy.
      if (reason === 'load-error' && item.retryLeft !== 0) {
        onStatus(tComposablesMedia('voiceCheckingMode'))
        await options.refreshAvailability()
        if (sess !== getSession() || currentAudio !== audio) return
      }
      cancelPlayback = null
      currentAudio = null; current = null
      // Only a loading/network failure gets one retry. An interrupted sentence
      // that already started must never be synthesized and spoken from the top.
      if (reason === 'load-error' && item.retryLeft !== 0) {
        stopLipSync()
        onStatus(tComposablesMedia('voiceLoadRetry'))
        queue.unshift({ ...item, audio: undefined, retryLeft: (item.retryLeft ?? 1) - 1 })
      } else {
        if (reason === 'ended') rememberEnd(item.mid, item.timing)
        settleReplayTail(reason === 'ended', item)
        const message = playbackError(reason)
        if (message) onError(message)
        if (!queue.length || reason !== 'ended') {
          lastSpokenMid = ''
          stopLipSync()
          onSpeaking(false, item.mid); onExpression('neutral'); onStatus(hasPending() ? tComposablesMedia('voiceSynthesizing') : '')
        }
      }
      pump(sess); prefetch(); notifyActivity()
    })
  }

  // Continue speaks only the new suffix. A manual replay or an album needs
  // the complete line, not the suffix alone. Reuse the original clip objects
  // so eviction, pinning and voice changes keep working across variants.
  function recordingFor(mid: string): ReplayClip[] | undefined {
    const current = messageAudio.get(mid)
    const message = current?.[0]?.source?.message
    if (!current?.length || (message && !message.matches())) return
    let previous = message?.previous
    if (!previous) return current
    const parts = [current], seen = new Set([mid])
    while (previous) {
      if (seen.has(previous.mid)) return
      seen.add(previous.mid)
      const clips = messageAudio.get(previous.mid)
      const source = clips?.[0]?.source?.message
      if (!clips?.length || !source?.matches(previous.content)) return
      parts.push(clips)
      previous = source.previous
    }
    return parts.reverse().flat()
  }

  async function playMessage(mid: string, resumeTurn = false): Promise<boolean> {
    const recorded = recordingFor(mid)
    if (!recorded) return false
    // Replay only the admitted prefix. A prefetched sentence may already have
    // a blob, but it still belongs to the live queue, as do later translations.
    const waiting = resumeTurn && queue[0]?.recorded
    const end = waiting ? recorded.indexOf(waiting) : recorded.length
    if (end <= 0) return false
    const clips = recorded.slice(0, end)
    if (!clips.every(canReplay)) return false
    if (resumeTurn) interruptPlayback()
    else stopForReplay()
    ensureAudioContext()
    const rs = getSession()
    replayClips = clips
    const ownsReplay = () => replayClips === clips && rs === getSession()
    let succeeded = true
    for (const clip of clips) {
      if (!ownsReplay()) return false
      if (clip.speechText) {
        onSpeaking(false); onExpression('neutral'); stopLipSync(); onStatus(tComposablesMedia('voiceReplayingSystem')); notifyActivity()
        const speech = playSystemSpeech({
          text: clip.speechText,
          voice: clip.speechVoice || 'nene',
          language: clip.speechLanguage || 'zh',
          volume,
          onStarted: () => {
            if (ownsReplay()) {
              onExpression(clip.emotion || 'neutral'); onSpeaking(true, mid); onStatus(tComposablesMedia('voiceReplaying'))
            }
          },
          onMouth,
          onAudioLevel,
        })
        cancelReplay = speech.cancel
        const reason = await speech.result
        if (!ownsReplay()) return false
        cancelReplay = null
        if (systemSpeechInterrupted(reason)) return false
        if (reason !== 'ended') { succeeded = false; if (reason === 'play-error') onError(tComposablesMedia('voiceSystemFailed')); break }
        continue
      }
      const wait = speechDeadline(mid, clip.timing) - performance.now() - (clip.timing?.leadingMs ?? 0)
      if (wait > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, wait)
          cancelReplay = () => { clearTimeout(timer); resolve() }
        })
        if (!ownsReplay()) return false
        cancelReplay = null
      }
      const audio = new Audio() as AudioWithSource
      audio.crossOrigin = runtimeResourceCors() ?? null
      audio.src = resolveRuntimeUrl(clip.url)
      const release = replayCache.pin(clip)
      replayAudio = audio; attachAnalyser(audio)
      onSpeaking(false); onExpression('neutral'); stopLipSync(); onStatus(tComposablesMedia('voiceReplayLoading')); notifyActivity()
      const playback = playVoiceAudio(audio, {
        loadTimeoutMs: clip.source?.delivery.engineId === IRODORI_ENGINE ? IRODORI_REQUEST_TIMEOUT_MS : undefined,
        onStarted: () => { if (ownsReplay() && replayAudio === audio) { onExpression(clip.emotion || 'neutral'); onSpeaking(true, mid); onStatus(tComposablesMedia('voiceReplaying')); startLipSync() } },
        onSlow: () => { if (ownsReplay() && replayAudio === audio) onStatus(tComposablesMedia('voiceReplaySlowWait')) },
        onCleanup: release,
      })
      cancelReplay = playback.cancel
      const reason = await playback.result
      if (!ownsReplay()) return false
      // A replay URL may now refer to an obsolete voice configuration.
      // Recheck it without resending the old text or retrying recorded blobs.
      if (reason === 'load-error' && !clip.url.startsWith('blob:')) {
        onStatus(tComposablesMedia('voiceReplayChecking'))
        await options.refreshAvailability()
        if (!ownsReplay()) return false
      }
      if (replayAudio === audio) { replayAudio = null; cancelReplay = null }
      if (reason !== 'ended') { succeeded = false; const message = playbackError(reason); if (message) onError(message); break }
      rememberEnd(mid, clip.timing)
    }
    if (!ownsReplay()) return false
    replayClips = null; replayAudio = null; onSpeaking(false, mid); onExpression('neutral')
    onStatus(hasPending() ? tComposablesMedia('voiceSynthesizing') : ''); stopLipSync()
    const last = queue.at(-1)?.recorded
    const result = succeeded && last ? new Promise<boolean>(resolve => { replayTail = { last, resolve } }) : succeeded
    pump(rs); prefetch(); notifyActivity()
    return result
  }

  function canReplay(clip: ReplayClip) {
    if (clip.url.startsWith('blob:')) return true
    // System replay synthesizes text again; it is not an existing recording.
    // Keep it through a brief status outage, but not after switching engines.
    if (clip.speechText) return !!clip.source && options.canRequest(clip.source.voice, clip.source.delivery, true)
    return Boolean(clip.url && clip.source && options.canRequest(clip.source.voice, clip.source.delivery))
  }

  function hasAudio(mid: string) {
    const clips = recordingFor(mid)
    return Boolean(clips?.length && clips.every(canReplay))
  }

  function clearMessages(mids: string[]) {
    mids.forEach(mid => { const c = messageAudio.get(mid) || []; c.forEach(cl => replayCache.remove(cl)); messageAudio.delete(mid) })
  }

  function interruptPlayback() {
    lastSpokenMid = ''
    previous = undefined
    replayClips = null; settleReplayTail(false)
    cancelPlayback?.(); cancelPlayback = null
    cancelReplay?.(); cancelReplay = null
    if (currentAudio) { currentAudio.pause(); removeAudioSource(currentAudio); currentAudio.removeAttribute('src') }
    if (replayAudio) { replayAudio.pause(); removeAudioSource(replayAudio); replayAudio.removeAttribute('src') }
    currentPcm = null; currentAudio = null; replayAudio = null; current = null; stopLipSync()
    onSpeaking(false); onExpression('neutral')
  }

  function stopPlayback(opts: { preserveMessageAudio?: boolean; silent?: boolean } = {}) {
    interruptPlayback()
    queue.forEach(it => {
      it.stream?.cancel()
      if (it.audio) { it.audio.pause(); it.audio.removeAttribute('src'); it.audio.load() }
    }); queue = []
    if (!opts.silent) onStatus('')
    if (!opts.preserveMessageAudio) clearMessages([...messageAudio.keys()])
  }

  function destroy() {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    releaseAudioContext()
  }

  return {
    ensureAudioContext,
    isPlaying,
    isPlayingOrQueued,
    isBusy: isPlayingOrQueued,
    enqueueSynthesized,
    playMessage,
    hasAudio,
    replayAvailable: () => !replayClips || replayClips.every(canReplay),
    cachedAudio: (mid: string) => {
      const clips = recordingFor(mid)
      if (!clips) return []
      const blobs = replayCache.blobs(clips)
      return clips.at(-1)?.source?.message?.previous && blobs.length !== clips.length ? [] : blobs
    },
    clearMessages,
    setVolume,
    stopPlayback,
    destroy,
  }
}
