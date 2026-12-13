import { watch } from 'vue'
import {
  SentenceBuffer, extractSpokenDialogue, inferEmotion, isAbortError,
} from '../utils/stream.ts'
import { voiceApi } from '../api/voiceApi.ts'
import { ApiClientError } from '../api/client.ts'
import { runtimeResourceIdentity } from '../platform/runtimeUrl.ts'
import { desktopRuntimeIdentity, onDesktopRuntime } from '../platform/desktop/connection.ts'
import { VoicePcmStream } from './voicePcmStream.ts'
import { createVoicePlaybackEngine, type SynthesizedClip } from './voice/voicePlaybackEngine.ts'

export type { VoiceAvailability } from './useVoicePreparation.ts'
import { useVoicePreparation, voiceErrorMessage, type VoiceDelivery } from './useVoicePreparation.ts'

interface VoiceTurn {
  mid: string
  voice: string
  character: string
  session: number
  referenceEmotion: string
  delivery: VoiceDelivery | null
  /** Explicit mood from [mood=...] protocol tag or companion performance cue. */
  explicitEmotion: string
}

interface PreparedSentence {
  text: string
  language: 'ja' | 'zh'
  emotion: string
  referenceEmotion: string
  consistency: 'locked' | 'adaptive'
}

export function useVoice(options: {
  enabled: () => boolean
  onStatus?: (text: string) => void
  onError?: (msg: string) => void
  onSpeaking?: (v: boolean, mid?: string) => void
  onExpression?: (emotion: string) => void
  onMouth?: (v: number) => void
  onAudioLevel?: (level: number, peak: number) => void
  onActivity?: (active: boolean) => void
}) {
  const { enabled, onStatus = () => {}, onError = () => {}, onSpeaking = () => {},
    onExpression = () => {}, onMouth = () => {}, onAudioLevel = () => {}, onActivity = () => {} } = options

  const preparation = useVoicePreparation(enabled, onStatus, onError, checkActiveDelivery)
  const { availability, refreshAvailability, readyFor, prepare } = preparation

  // 内部不需要响应式的可变状态
  // GPT-SoVITS is much more stable with a little sentence context. Holding a
  // short interjection for the following sentence avoids clipped, repeated
  // "诶…那个…" style fragments.
  // 单次合成最多 56 个 UTF-16 单元；接近上限时优先在逗号或空格处分段，
  // 使整段到达和逐字流入时的台词边界一致。
  // 首句在句末累计 8 字即可放行，减少开场白首句等待延迟。
  const sentenceBuffer = new SentenceBuffer({ minimumLength: 12, maximumLength: 56, firstThreshold: 8 })
  let session = 0, controller: AbortController | null = null
  let synthChain: Promise<void> = Promise.resolve()
  let pending = 0
  let turn: VoiceTurn | null = null, _lastEmotion = 'neutral', _neutralStreak = 0
  let _warnedTranslation = false
  let destroyed = false

  const engine = createVoicePlaybackEngine({
    getSession: () => session,
    canRequest: (voice, delivery) => matchesDelivery(voice, delivery, false),
    hasPending: () => pending > 0,
    isDestroyed: () => destroyed,
    stopForReplay: () => stop({ preserveMessageAudio: true, silent: true }),
    notifyActivity,
    onStatus,
    onError,
    onSpeaking,
    onExpression,
    onMouth,
    onAudioLevel,
  })
  const unwatchDelivery = watch([runtimeResourceIdentity, enabled], checkActiveDelivery, { flush: 'sync' })
  // A workspace switch can keep the same gateway URL. Neither the replay text
  // nor its local recordings belong to the next workspace or principal.
  let owner = desktopRuntimeIdentity()
  const unwatchOwner = onDesktopRuntime(() => {
    const next = desktopRuntimeIdentity()
    if (owner === next) return
    owner = next
    stop()
  })

  function isActive() { return Boolean(pending > 0 || engine.isBusy()) }
  function ownsTurn(mid: string) { return turn?.mid === mid }
  function notifyActivity() { onActivity(isActive()) }

  function wantsJapanese(voice: string) {
    return enabled() && preparation.confirmedDelivery(voice)?.needsTranslation === true
  }

  function deliveryFor(meta: VoiceTurn): VoiceDelivery | null {
    if (!enabled() || meta.session !== session) return null
    if (!meta.delivery) return meta.delivery = preparation.confirmedDelivery(meta.voice)
    return matchesDelivery(meta.voice, meta.delivery, true) ? meta.delivery : null
  }

  function matchesDelivery(voice: string, delivery: VoiceDelivery, retain: boolean) {
    const next = preparation.confirmedDelivery(voice)
    if (!next) return retain && preparation.mayRetainDelivery(delivery)
    return delivery.runtime === next.runtime && delivery.engineId === next.engineId && delivery.needsTranslation === next.needsTranslation
      && delivery.streamingPcm === next.streamingPcm
  }

  function checkActiveDelivery() {
    // A known capability or runtime change must also cancel already queued
    // sentences, rather than letting the queue pick up the replacement backend.
    if ((turn?.delivery && !deliveryFor(turn)) || !engine.replayAvailable()) stop({ preserveMessageAudio: true })
  }

  function startTurn(meta: { mid: string; voice: string; character: string; emotion?: string; directJapanese?: boolean; deferPreparation?: boolean }) {
    if (destroyed) return
    const translate = !meta.directJapanese && availability.value.needsTranslation !== false
    stop({ preserveMessageAudio: true, silent: true, preservePreparation: !meta.deferPreparation && enabled() && preparation.matches(meta.voice, translate) })
    if (!meta.voice) return
    if (enabled()) engine.ensureAudioContext(); session++
    controller = new AbortController()
    sentenceBuffer.reset(); synthChain = Promise.resolve()
    const initialEmotion = meta.emotion?.trim().toLowerCase() || ''
    pending = 0
    turn = {
      mid: meta.mid,
      voice: meta.voice,
      character: meta.character,
      session,
      delivery: enabled() ? preparation.confirmedDelivery(meta.voice) : null,
      referenceEmotion: initialEmotion,
      explicitEmotion: initialEmotion,
    }
    _lastEmotion = initialEmotion || 'neutral'; _neutralStreak = 0
    // Overlap voice loading with the chat request. Only unmatched Chinese text needs the translator.
    if (!meta.deferPreparation) void prepare(meta.voice, translate, Boolean(meta.directJapanese))
    if (enabled() && !readyFor(meta.voice)) {
      if (availability.value.engineId === 'off') onStatus('语音朗读已关闭')
      else onStatus(availability.value.online || availability.value.available ? '当前角色声线未配置' : '语音服务未启动')
    }
  }

  function setTurnEmotion(emotion: string, explicit = false) {
    if (!turn || !explicit) return
    const next = emotion.trim().toLowerCase()
    if (!next) return
    turn.explicitEmotion = next
    turn.referenceEmotion = next
    _lastEmotion = next
    _neutralStreak = 0
  }

  function append(text: string) {
    const activeTurn = turn
    const delivery = activeTurn && deliveryFor(activeTurn)
    if (!activeTurn || !delivery) return
    sentenceBuffer.push(text, false).forEach(s => enqueue(s, activeTurn, delivery))
  }

  function appendJapanese(text: string) {
    const activeTurn = turn
    const delivery = activeTurn && deliveryFor(activeTurn)
    if (!activeTurn || !delivery?.needsTranslation) return
    sentenceBuffer.push(text, true).forEach(sentence => enqueue(sentence, activeTurn, delivery, true))
  }

  function finishTurn() {
    const activeTurn = turn
    const delivery = activeTurn && deliveryFor(activeTurn)
    if (!activeTurn || !delivery) return
    sentenceBuffer.push('', true).forEach(s => enqueue(s, activeTurn, delivery))
  }

  function enqueue(sentence: string, meta: VoiceTurn, delivery: VoiceDelivery, directJapanese = false) {
    const sess = meta.session
    if (sess !== session || !controller) return
    const signal = controller.signal
    // Resolve dialogue text and emotion synchronously in arrival order so turn
    // emotion locking stays strictly deterministic while translations run concurrently.
    const resolved = resolveSentenceEmotion(sentence, meta)
    if (!resolved) return
    pending++; if (!engine.isPlaying()) onStatus('语音合成中…'); notifyActivity()
    const prepared = translateResolvedSentence(resolved, meta, signal, directJapanese, delivery.needsTranslation)
      .catch(e => { if (!isAbortError(e) && sess === session) onError('一句配音失败（不影响聊天）：' + voiceErrorMessage(e)); return null })
    synthChain = synthChain.then(async () => {
      const req = await prepared
      if (!req || signal.aborted || !deliveryFor(meta)) return null
      return synthesize(req, meta, signal, delivery)
    }).then(item => {
      if (!item) return
      if (!deliveryFor(meta)) { item.stream?.cancel(); return }
      engine.enqueueSynthesized(item, meta.mid, sess)
    }).catch(e => { if (!isAbortError(e) && sess === session) onError('一句配音失败（不影响聊天）：' + voiceErrorMessage(e)) })
      .finally(() => {
        if (sess !== session) return; pending = Math.max(0, pending - 1)
        if (pending === 0 && !engine.isPlayingOrQueued()) onStatus('')
        notifyActivity()
      })
  }

  function resolveSentenceEmotion(sourceText: string, meta: VoiceTurn): { cleaned: string; emotion: string; lockedReference: string } | null {
    const dialogue = extractSpokenDialogue(sourceText)
    const cleaned = dialogue.text.replace(/[「」『』"""']/g, '').trim()
    if (!cleaned) return null
    const directionText = dialogue.directions.join(' ')
    const directionEmotion = directionText ? inferEmotion(directionText, meta.character) : 'neutral'
    const hasExplicitDirection = directionEmotion !== 'neutral'
    let emotion: string
    if (hasExplicitDirection) {
      emotion = directionEmotion
      _neutralStreak = 0
    } else if (meta.explicitEmotion) {
      emotion = meta.explicitEmotion
      _neutralStreak = 0
    } else {
      const rawEmotion = inferEmotion(cleaned, meta.character)
      if (rawEmotion === 'neutral') {
        _neutralStreak++
        emotion = _neutralStreak >= 3 ? 'neutral' : _lastEmotion
      } else {
        _neutralStreak = 0
        emotion = rawEmotion
      }
    }
    _lastEmotion = emotion
    // Lock the acoustic reference WAV for the whole turn so GPT-SoVITS does not
    // abruptly jump voice/timbre mid-reply on stray keywords. Only an explicit
    // [mood=...] tag or an explicit stage direction updates the turn reference.
    if (hasExplicitDirection) {
      meta.referenceEmotion = directionEmotion
    } else if (meta.explicitEmotion) {
      meta.referenceEmotion = meta.explicitEmotion
    } else if (!meta.referenceEmotion) {
      meta.referenceEmotion = emotion
    }
    return { cleaned, emotion, lockedReference: meta.referenceEmotion || emotion }
  }

  async function translateResolvedSentence(
    resolved: { cleaned: string; emotion: string; lockedReference: string },
    meta: VoiceTurn,
    signal: AbortSignal,
    directJapanese: boolean,
    needsTranslation: boolean,
  ): Promise<PreparedSentence | null> {
    const { cleaned, emotion, lockedReference } = resolved
    let translated = '', translationFailed = false
    if (!directJapanese && needsTranslation) {
      try {
        const result = await voiceApi.translate(cleaned, { signal })
        translated = result.translation.replace(/\n+/g, '。').trim()
      } catch (e) {
        if (isAbortError(e) || (e instanceof ApiClientError && e.kind === 'aborted')) throw e
        translationFailed = true
      }
      if (signal.aborted || meta.session !== session) return null
      if (translationFailed && !_warnedTranslation) { _warnedTranslation = true; onError('日文翻译不可用，本次改用中文发音。') }
    }
    return {
      text: translated || cleaned,
      language: directJapanese || translated ? 'ja' : 'zh',
      emotion,
      referenceEmotion: lockedReference,
      consistency: 'locked',
    }
  }

  async function requestTts(request: PreparedSentence, meta: VoiceTurn): Promise<string> {
    // Canonical whole-clip address remains available for replay and GPT.
    // VoxCPM2 uses the PCM route below to start playback before synthesis ends.
    const params = new URLSearchParams({
      voice: meta.voice,
      text: request.text,
      language: request.language,
      emotion: request.emotion,
      referenceEmotion: request.referenceEmotion,
      consistency: request.consistency,
      speed: '1',
    })
    return '/api/tts?' + params.toString()
  }

  async function synthesize(request: PreparedSentence, meta: VoiceTurn, signal: AbortSignal, delivery: VoiceDelivery): Promise<SynthesizedClip> {
    // Playback or next-sentence prefetch starts the request. Each player owns
    // its errors and cancellation; this step only selects the playback route.
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (delivery.engineId === 'system') {
      return {
        url: '',
        emotion: request.emotion,
        speechText: request.text,
        speechVoice: meta.voice,
        speechLanguage: request.language,
      }
    }
    const url = await requestTts(request, meta)
    const clip = { url, emotion: request.emotion, source: { voice: meta.voice, delivery } }
    if (!delivery.streamingPcm) return clip
    // A missing streaming chunk can still play the same sentence through the whole-clip route.
    return { ...clip, stream: new VoicePcmStream(url.replace('/api/tts?', '/api/tts-stream?')) }
  }

  function stop(opts: { preserveMessageAudio?: boolean; silent?: boolean; preservePreparation?: boolean } = {}) {
    session++; controller?.abort(); controller = null; turn = null
    if (!opts.preservePreparation) preparation.cancelPreparation()
    sentenceBuffer.reset(); synthChain = Promise.resolve(); pending = 0
    _lastEmotion = 'neutral'; _neutralStreak = 0
    engine.stopPlayback(opts)
    notifyActivity()
  }

  function destroy() {
    destroyed = true; unwatchDelivery(); unwatchOwner(); preparation.dispose()
    stop({ preserveMessageAudio: false, silent: true, preservePreparation: true })
    engine.destroy()
  }

  return {
    availability,
    refreshAvailability,
    readyFor,
    prepare,
    ensureAudioContext: engine.ensureAudioContext,
    isActive,
    ownsTurn,
    wantsJapanese,
    startTurn,
    setTurnEmotion,
    append,
    appendJapanese,
    finishTurn,
    stop,
    destroy,
    playMessage: (mid: string) => engine.playMessage(mid, ownsTurn(mid)),
    hasAudio: engine.hasAudio,
    cachedAudio: engine.cachedAudio,
    clearMessages: engine.clearMessages,
    setVolume: engine.setVolume,
  }
}
