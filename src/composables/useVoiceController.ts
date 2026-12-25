import { watch } from 'vue'
import { IRODORI_ENGINE, irodoriJapaneseOnly, irodoriLocalOnly, irodoriSynthesisIssue } from '../application/voice/enginePolicy.ts'
import { isAbortError } from '../utils/abortError.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { runtimeResourceIdentity } from '../platform/runtimeUrl.ts'
import { desktopRuntimeIdentity, onDesktopRuntime } from '../platform/desktop/connection.ts'
import { cancelSpeculative } from '../api/speculativeApi.ts'
import { irodoriPauseMs } from './voice/irodoriPauses.ts'
import { inferIrodoriCueEmotion } from '../utils/irodoriExpression.ts'
import type { createVoicePlaybackEngine, SynthesizedClip, VoiceMessageSource } from './voice/voicePlaybackEngine.ts'

export type { VoiceAvailability } from './useVoicePreparation.ts'
import { useVoicePreparation, voiceErrorMessage, type VoiceDelivery } from './useVoicePreparation.ts'
import { tComposablesVoice } from '@/i18n/composablesVoice'

const loadVoicePcm = () => import('./voicePcmStream.ts')
const loadVoicePlaybackEngine = () => import('./voice/voicePlaybackEngine.ts')
const loadVoiceStreamTools = () => import('../utils/stream.ts')
type VoicePlaybackEngine = ReturnType<typeof createVoicePlaybackEngine>
type VoiceStreamTools = Pick<typeof import('../utils/stream.ts'), 'SentenceBuffer' | 'extractSpokenDialogue' | 'inferEmotion'>
type VoiceSentenceBuffer = InstanceType<VoiceStreamTools['SentenceBuffer']>
type PendingTurnOp =
  | { type: 'emotion'; emotion: string; explicit: boolean }
  | { type: 'append'; text: string; language: 'zh' | 'ja' }
  | { type: 'finish' }

interface VoiceTurn {
  mid: string
  message?: VoiceMessageSource
  voice: string
  character: string
  session: number
  referenceEmotion: string
  delivery: VoiceDelivery | null
  bufferedLanguage?: 'zh' | 'ja'
  irodoriSpeech?: 'ignored-chinese' | 'received-japanese' | 'reported'
  needsIrodoriClip?: boolean
  /** Explicit mood from [mood=...] protocol tag or companion performance cue. */
  explicitEmotion: string
  /** Heuristic emotion inferred from the companion Chinese stream for Japanese voice fallback. */
  hintEmotion: string
}

export interface VoiceTurnMetrics {
  mid: string
  turnStartAt: number
  firstSentenceAt: number | null
  firstPlayAt: number | null
  turnToFirstPlayMs: number | null
  firstSentenceToPlayMs: number | null
  speculativeHit: 'hit' | 'inflight-hit' | 'miss' | null
  interSentenceGapsMs: number[]
}

export interface SpeculativeVoiceHint {
  voice: string
  language: 'zh' | 'ja'
  emotion: string
  referenceEmotion: string
  consistency: 'locked'
  speed: number
}

interface PreparedSentence {
  text: string
  language: 'ja' | 'zh'
  emotion: string
  referenceEmotion: string
  consistency: 'locked' | 'adaptive'
}

export function createVoiceController(options: {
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
  // Fetch the decoder alongside voice preparation, before a first sentence arrives.
  // A failed preload is reported by the awaited import during synthesis.
  const unwatchPcm = watch(() => enabled() && (availability.value.streamingPcm || availability.value.engineId === IRODORI_ENGINE),
    needed => { if (needed) void loadVoicePcm().catch(() => {}) })
  const unwatchEngine = watch(enabled, active => {
    if (!active) return
    void ensureEngine().catch(() => {})
    void ensureStreamTools().catch(() => {})
  }, { immediate: true })

  // 内部不需要响应式的可变状态
  // GPT-SoVITS is much more stable with a little sentence context. Holding a
  // short interjection for the following sentence avoids clipped, repeated
  // "诶…那个…" style fragments.
  // 首句及其他引擎保留 56 个 UTF-16 单元上限。Irodori 后文按段合成。
  // 首句在句末累计 4 字即可放行，让短自然开场尽快开播。
  let streamTools: VoiceStreamTools | null = null
  let streamToolsPromise: Promise<VoiceStreamTools> | null = null
  let sentenceBuffer: VoiceSentenceBuffer | null = null
  let pendingTurnOps: PendingTurnOp[] = []
  let flushingSession = -1
  let session = 0, controller: AbortController | null = null
  let synthChain: Promise<void> = Promise.resolve()
  let pending = 0
  let turn: VoiceTurn | null = null, _lastEmotion = 'neutral', _neutralStreak = 0
  let turnMetrics: VoiceTurnMetrics | null = null
  let lastClipEndedAt = 0
  let destroyed = false
  let engine: VoicePlaybackEngine | null = null
  let enginePromise: Promise<VoicePlaybackEngine> | null = null
  let pendingVolume: number | null = null

  function ensureStreamTools(): Promise<VoiceStreamTools> {
    if (streamTools && sentenceBuffer) return Promise.resolve(streamTools)
    if (!streamToolsPromise) {
      streamToolsPromise = loadVoiceStreamTools().then(mod => {
        streamTools = mod
        if (!sentenceBuffer) {
          sentenceBuffer = new mod.SentenceBuffer({ minimumLength: 12, maximumLength: 56, firstThreshold: 4 })
        }
        return mod
      }).catch(error => {
        streamToolsPromise = null
        throw error
      })
    }
    return streamToolsPromise
  }

  function schedulePendingTurnFlush(turnSession: number) {
    if (flushingSession === turnSession) return
    flushingSession = turnSession
    void ensureStreamTools().then(() => {
      if (destroyed || turnSession !== session || !turn) return
      while (pendingTurnOps.length > 0) {
        const ops = pendingTurnOps
        pendingTurnOps = []
        for (const op of ops) {
          if (destroyed || turnSession !== session || !turn) return
          if (op.type === 'emotion') applyTurnEmotion(op.emotion, op.explicit)
          else if (op.type === 'append') applyAppendText(op.text, op.language)
          else applyFinishTurn()
        }
      }
    }).catch(e => {
      if (turnSession === session) {
        pendingTurnOps = []
        if (!isAbortError(e)) onError(tComposablesVoice('voiceModuleLoadFailed', { reason: voiceErrorMessage(e) }))
      }
    }).finally(() => {
      if (flushingSession === turnSession) flushingSession = -1
    })
  }

  function ensureEngine(): Promise<VoicePlaybackEngine> {
    if (engine) return Promise.resolve(engine)
    if (!enginePromise) {
      enginePromise = loadVoicePlaybackEngine().then(({ createVoicePlaybackEngine }) => {
        const created = createVoicePlaybackEngine({
          getSession: () => session,
          refreshAvailability,
          canRequest: (voice, delivery, retain = false) => matchesDelivery(voice, delivery, retain),
          hasPending: () => pending > 0,
          onNeedIrodoriClip: () => {
            if (!turn || turn.bufferedLanguage !== 'ja' || pending || !sentenceBuffer) return
            const delivery = deliveryFor(turn)
            if (delivery?.engineId !== IRODORI_ENGINE) return
            turn.needsIrodoriClip = true
            collectIrodori(turn, delivery, '')
          },
          isDestroyed: () => destroyed,
          stopForReplay: () => stop({ preserveMessageAudio: true, silent: true }),
          notifyActivity,
          onStatus,
          onError,
          onSpeaking: (speaking, mid, speculativeHit) => {
            const now = performance.now()
            if (speaking && turnMetrics && mid === turnMetrics.mid) {
              if (turnMetrics.firstPlayAt === null) {
                turnMetrics.firstPlayAt = now
                turnMetrics.turnToFirstPlayMs = Math.max(0, Math.round(now - turnMetrics.turnStartAt))
                turnMetrics.firstSentenceToPlayMs = turnMetrics.firstSentenceAt !== null
                  ? Math.max(0, Math.round(now - turnMetrics.firstSentenceAt))
                  : null
                turnMetrics.speculativeHit = speculativeHit ?? null
                const metric = {
                  turnToFirstPlayMs: turnMetrics.turnToFirstPlayMs,
                  firstSentenceToPlayMs: turnMetrics.firstSentenceToPlayMs,
                  speculativeHit: turnMetrics.speculativeHit,
                }
                void import('../utils/localDiagnostics.ts').then(({ recordVoiceFirstAudioMetric }) => recordVoiceFirstAudioMetric(metric)).catch(() => {})
              } else if (lastClipEndedAt > 0) {
                turnMetrics.interSentenceGapsMs.push(Math.max(0, Math.round(now - lastClipEndedAt)))
                lastClipEndedAt = 0
              }
            } else if (!speaking && turnMetrics && mid === turnMetrics.mid) {
              lastClipEndedAt = now
            }
            onSpeaking(speaking, mid)
          },
          onExpression,
          onMouth,
          onAudioLevel,
        })
        if (destroyed) {
          created.destroy()
          return created
        }
        if (pendingVolume !== null) created.setVolume(pendingVolume)
        engine = created
        return created
      }).catch(error => {
        enginePromise = null
        throw error
      })
    }
    return enginePromise
  }

  function ensureAudioContext() {
    if (engine) engine.ensureAudioContext()
    else void ensureEngine().then(created => { if (!destroyed) created.ensureAudioContext() }).catch(() => {})
  }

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

  function isActive() { return Boolean(pending > 0 || pendingTurnOps.length > 0 || engine?.isBusy()) }
  function ownsTurn(mid: string) { return turn?.mid === mid }
  function notifyActivity() { onActivity(isActive()) }

  function wantsJapanese(voice: string) {
    const delivery = enabled() ? preparation.confirmedDelivery(voice) : null
    return delivery?.engineId === IRODORI_ENGINE || delivery?.needsTranslation === true
  }

  function speculativeVoiceHint(voice: string): SpeculativeVoiceHint | undefined {
    if (!enabled() || !voice) return undefined
    const delivery = preparation.confirmedDelivery(voice)
    if (!delivery || (delivery.engineId !== 'voxcpm2' && delivery.engineId !== 'gpt-sovits-native' && delivery.engineId !== IRODORI_ENGINE)) return undefined
    return {
      voice,
      language: delivery.engineId === IRODORI_ENGINE || delivery.needsTranslation ? 'ja' : 'zh',
      emotion: 'neutral',
      referenceEmotion: 'neutral',
      consistency: 'locked',
      speed: 1,
    }
  }

  function deliveryFor(meta: VoiceTurn): VoiceDelivery | null {
    if (!enabled() || meta.session !== session) return null
    if (!meta.delivery) return meta.delivery = preparation.confirmedDelivery(meta.voice)
    return matchesDelivery(meta.voice, meta.delivery, true) ? meta.delivery : null
  }

  function matchesDelivery(voice: string, delivery: VoiceDelivery, retain: boolean) {
    const next = preparation.confirmedDelivery(voice)
    if (!next) return retain && preparation.mayRetainDelivery(delivery)
    return delivery.runtime === next.runtime && delivery.engineId === next.engineId && delivery.voiceRevision === next.voiceRevision
      && delivery.needsTranslation === next.needsTranslation
      && delivery.streamingPcm === next.streamingPcm
  }

  function checkActiveDelivery() {
    // A known capability or runtime change must also cancel already queued
    // sentences, rather than letting the queue pick up the replacement backend.
    const replayUnavailable = Boolean(engine && !engine.replayAvailable())
    if ((turn?.delivery && !deliveryFor(turn)) || replayUnavailable) {
      stop({ preserveMessageAudio: true })
      if (replayUnavailable && enabled()) onError(tComposablesVoice('voiceProfileChangedStop'))
    }
  }

  function startTurn(meta: {
    mid: string; voice: string; character: string; emotion?: string; directJapanese?: boolean; deferPreparation?: boolean
    message?: VoiceMessageSource
  }) {
    if (destroyed) return
    const translate = !meta.directJapanese && availability.value.needsTranslation !== false
    stop({ preserveMessageAudio: true, silent: true, preservePreparation: !meta.deferPreparation && enabled() && preparation.matches(meta.voice, translate) })
    if (!meta.voice) return
    if (enabled()) {
      ensureAudioContext()
      if (!streamTools) void ensureStreamTools().catch(() => {})
    }
    session++
    controller = new AbortController()
    sentenceBuffer?.reset(); pendingTurnOps = []; synthChain = Promise.resolve()
    const initialEmotion = meta.emotion?.trim().toLowerCase() || ''
    pending = 0
    turn = {
      mid: meta.mid,
      message: meta.message,
      voice: meta.voice,
      character: meta.character,
      session,
      delivery: enabled() ? preparation.confirmedDelivery(meta.voice) : null,
      referenceEmotion: initialEmotion,
      explicitEmotion: initialEmotion,
      hintEmotion: '',
    }
    turnMetrics = {
      mid: meta.mid,
      turnStartAt: performance.now(),
      firstSentenceAt: null,
      firstPlayAt: null,
      turnToFirstPlayMs: null,
      firstSentenceToPlayMs: null,
      speculativeHit: null,
      interSentenceGapsMs: [],
    }
    lastClipEndedAt = 0
    _lastEmotion = initialEmotion || 'neutral'; _neutralStreak = 0
    // Overlap foreground voice engine warmup with the chat request so the first spoken chunk does not wait on cold load.
    if (!meta.deferPreparation) void prepare(meta.voice, translate, false)
    if (enabled() && !readyFor(meta.voice)) {
      if (availability.value.engineId === 'off') onStatus(tComposablesVoice('voiceMuted'))
      else if (availability.value.engineId === IRODORI_ENGINE) {
        onStatus(!isLocalStudioHost() ? irodoriLocalOnly() : irodoriSynthesisIssue(availability.value, meta.voice, 'ja'))
      }
      else onStatus(availability.value.online || availability.value.available ? tComposablesVoice('voiceNotConfigured') : tComposablesVoice('voiceServiceNotRunning'))
    }
  }

  function setTurnEmotion(emotion: string, explicit = false) {
    if (!turn) return
    if (!streamTools || !sentenceBuffer || pendingTurnOps.length > 0) {
      pendingTurnOps.push({ type: 'emotion', emotion, explicit })
      schedulePendingTurnFlush(turn.session)
      return
    }
    applyTurnEmotion(emotion, explicit)
  }

  function applyTurnEmotion(emotion: string, explicit = false) {
    if (!turn) return
    const next = emotion.trim().toLowerCase()
    if (!next) return
    if (!explicit) {
      if (!turn.explicitEmotion && next !== 'neutral') {
        turn.hintEmotion = next
        if (!turn.referenceEmotion) turn.referenceEmotion = next
      }
      return
    }
    // Commit the preceding lines under their original direction before the
    // next explicit mood takes effect. Keep the streaming markup filter alive.
    if (turn.bufferedLanguage === 'ja' && next !== turn.explicitEmotion) {
      const delivery = deliveryFor(turn)
      if (delivery?.engineId === IRODORI_ENGINE) collectIrodori(turn, delivery, '', true)
    }
    turn.explicitEmotion = next
    turn.referenceEmotion = next
    _lastEmotion = next
    _neutralStreak = 0
  }

  function appendText(text: string, language: 'zh' | 'ja') {
    if (!text || !turn) return
    if (!streamTools || !sentenceBuffer || pendingTurnOps.length > 0) {
      pendingTurnOps.push({ type: 'append', text, language })
      schedulePendingTurnFlush(turn.session)
      return
    }
    applyAppendText(text, language)
  }

  function applyAppendText(text: string, language: 'zh' | 'ja') {
    if (!text || !sentenceBuffer) return
    const activeTurn = turn
    const delivery = activeTurn && deliveryFor(activeTurn)
    if (!activeTurn || !delivery) return
    if (delivery.engineId === IRODORI_ENGINE) {
      // The Chinese captions often arrive before the separate Japanese speech
      // lane. Never send captions to this Japanese-only engine or a translator.
      if (language !== 'ja') {
        if (!activeTurn.irodoriSpeech) activeTurn.irodoriSpeech = 'ignored-chinese'
        return
      }
      activeTurn.irodoriSpeech = 'received-japanese'
    } else if (language === 'ja' && !delivery.needsTranslation) return
    // Merge short sentences only within their source language. A held Japanese
    // tail can be all kanji; kana detection cannot recover its original route.
    if (activeTurn.bufferedLanguage && activeTurn.bufferedLanguage !== language) applyFinishTurn()
    activeTurn.bufferedLanguage = language
    if (delivery.engineId === IRODORI_ENGINE) return collectIrodori(activeTurn, delivery, text)
    sentenceBuffer.push(text)
      .forEach(s => enqueue(s, activeTurn, delivery, language === 'ja'))
  }

  function collectIrodori(meta: VoiceTurn, delivery: VoiceDelivery, text: string, emotionChange = false) {
    if (!sentenceBuffer) return
    const mode = emotionChange ? 'emotion' : meta.needsIrodoriClip ? 'prefetch' : 'collect'
    for (const line of sentenceBuffer.push(text, false, mode)) {
      meta.needsIrodoriClip = false
      enqueue(line, meta, delivery, true)
    }
  }

  function finishTurn() {
    if (!turn) return
    if (!streamTools || !sentenceBuffer || pendingTurnOps.length > 0) {
      pendingTurnOps.push({ type: 'finish' })
      schedulePendingTurnFlush(turn.session)
      return
    }
    applyFinishTurn()
  }

  function applyFinishTurn() {
    if (!sentenceBuffer) return
    const activeTurn = turn
    const delivery = activeTurn && deliveryFor(activeTurn)
    if (!activeTurn || !delivery) return
    if (delivery.engineId === IRODORI_ENGINE && activeTurn.irodoriSpeech === 'ignored-chinese') {
      activeTurn.irodoriSpeech = 'reported'
      onError(tComposablesVoice('voiceNoJaScript'))
    }
    sentenceBuffer.push('', true, delivery.engineId === IRODORI_ENGINE ? 'collect' : undefined)
      .forEach(s => enqueue(s, activeTurn, delivery, activeTurn.bufferedLanguage === 'ja'))
    activeTurn.bufferedLanguage = undefined
  }

  function enqueue(sentence: string, meta: VoiceTurn, delivery: VoiceDelivery, directJapanese = false) {
    const sess = meta.session
    if (sess !== session || !controller) return
    const signal = controller.signal
    // Resolve dialogue text and emotion synchronously in arrival order so turn
    // emotion locking stays strictly deterministic while translations run concurrently.
    const resolved = resolveSentenceEmotion(sentence, meta, delivery.engineId === IRODORI_ENGINE)
    if (!resolved) return
    if (turnMetrics && turnMetrics.mid === meta.mid && turnMetrics.firstSentenceAt === null) {
      turnMetrics.firstSentenceAt = performance.now()
    }
    pending++; if (!engine?.isPlaying()) onStatus(tComposablesVoice('voiceSynthesizing')); notifyActivity()
    const prepared = prepareResolvedSentence(resolved, directJapanese)
    synthChain = synthChain.then(async () => {
      if (signal.aborted || !deliveryFor(meta)) return null
      const [item, activeEngine] = await Promise.all([
        synthesize(prepared, meta, signal, delivery, sentence.startsWith('\n')),
        ensureEngine(),
      ])
      return { item, activeEngine }
    }).then(result => {
      if (!result) return
      if (!deliveryFor(meta)) { result.item.stream?.cancel(); return }
      result.activeEngine.enqueueSynthesized(result.item, meta.mid, sess)
    }).catch(e => { if (!isAbortError(e) && sess === session) onError(tComposablesVoice('voiceLineFailed', { reason: voiceErrorMessage(e) })) })
      .finally(() => {
        if (sess !== session) return; pending = Math.max(0, pending - 1)
        if (pending === 0 && !engine?.isPlayingOrQueued()) onStatus('')
        notifyActivity()
      })
  }

  function resolveSentenceEmotion(
    sourceText: string,
    meta: VoiceTurn,
    preserveIrodoriCues = false,
  ): { cleaned: string; emotion: string; lockedReference: string } | null {
    if (!streamTools) return null
    const dialogue = streamTools.extractSpokenDialogue(sourceText, { preserveIrodoriCues })
    const cleaned = dialogue.text.replace(/[「」『』"""']/g, '').trim()
    if (!cleaned) return null
    const cueEmotion = preserveIrodoriCues ? inferIrodoriCueEmotion(cleaned) : null
    const directionText = dialogue.directions.join(' ')
    const directionEmotion = cueEmotion || (directionText ? streamTools.inferEmotion(directionText, meta.character) : 'neutral')
    const hasExplicitDirection = directionEmotion !== 'neutral'
    let emotion: string
    if (hasExplicitDirection) {
      emotion = directionEmotion
      _neutralStreak = 0
    } else if (meta.explicitEmotion) {
      emotion = meta.explicitEmotion
      _neutralStreak = 0
    } else {
      const rawEmotion = streamTools.inferEmotion(cleaned, meta.character)
      if (rawEmotion === 'neutral') {
        if (meta.hintEmotion) {
          emotion = meta.hintEmotion
          _neutralStreak = 0
        } else {
          _neutralStreak++
          emotion = _neutralStreak >= 3 ? 'neutral' : _lastEmotion
        }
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

  function prepareResolvedSentence(
    resolved: { cleaned: string; emotion: string; lockedReference: string },
    directJapanese: boolean,
  ): PreparedSentence {
    const { cleaned, emotion, lockedReference } = resolved
    return {
      text: cleaned,
      language: directJapanese ? 'ja' : 'zh',
      emotion,
      referenceEmotion: lockedReference,
      consistency: 'locked',
    }
  }

  async function requestTts(request: PreparedSentence, meta: VoiceTurn, delivery: VoiceDelivery): Promise<string> {
    // Canonical whole-clip address remains available for replay and GPT.
    // VoxCPM2 uses the PCM route below to start playback before synthesis ends.
    const params = new URLSearchParams({
      expectedEngineId: delivery.engineId,
      voice: meta.voice,
      text: request.text,
      language: request.language,
      emotion: request.emotion,
      referenceEmotion: request.referenceEmotion,
      consistency: request.consistency,
      speed: '1',
    })
    if (delivery.voiceRevision) params.set('expectedVoiceRevision', delivery.voiceRevision)
    return '/api/tts?' + params.toString()
  }

  async function resolveSpeechRequest(request: PreparedSentence, signal: AbortSignal, delivery: VoiceDelivery): Promise<PreparedSentence> {
    if (delivery.engineId === IRODORI_ENGINE) {
      if (request.language !== 'ja') throw new Error(irodoriJapaneseOnly())
      return request
    }
    if (!delivery.needsTranslation || request.language === 'ja') return request
    if (/[\u3040-\u30ff]/.test(request.text)) return { ...request, language: 'ja' }
    const [{ buildChatTranslateRequest }, { voiceApi }, tools] = await Promise.all([
      import('../utils/chatTranslateRequest.ts'),
      import('../api/voiceApi.ts'),
      ensureStreamTools(),
    ])
    const translateRequest = await buildChatTranslateRequest(request.text, signal)
    signal.throwIfAborted()
    const translated = await voiceApi.translate(translateRequest, { signal })
    signal.throwIfAborted()
    const cleaned = tools.extractSpokenDialogue(translated.translation).text.replace(/[「」『』"""']/g, '').trim()
    if (!cleaned) throw new Error(tComposablesVoice('voiceSkippedZhRead'))
    return { ...request, text: cleaned, language: 'ja' }
  }

  async function synthesize(request: PreparedSentence, meta: VoiceTurn, signal: AbortSignal, delivery: VoiceDelivery, paragraph: boolean): Promise<SynthesizedClip> {
    // Playback or next-sentence prefetch starts the request. Each player owns
    // its errors and cancellation; this step only selects the playback route.
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    const source = { voice: meta.voice, delivery, message: meta.message }
    if (delivery.engineId === 'system') {
      return {
        url: '',
        emotion: request.emotion,
        speechText: request.text,
        source,
        speechVoice: meta.voice,
        speechLanguage: request.language,
      }
    }
    const effective = await resolveSpeechRequest(request, signal, delivery)
    const url = await requestTts(effective, meta, delivery)
    const clip = { url, emotion: effective.emotion, source }
    if (!delivery.streamingPcm && delivery.engineId !== IRODORI_ENGINE) return clip
    const { VoicePcmStream } = await loadVoicePcm()
    signal.throwIfAborted()
    const timing = delivery.engineId === IRODORI_ENGINE
      ? { paragraph, afterMs: irodoriPauseMs(effective.text), leadingMs: 0, trailingMs: 0 } : undefined
    const endpoint = delivery.streamingPcm ? url.replace('/api/tts?', '/api/tts-stream?') : url
    return { ...clip, timing, stream: new VoicePcmStream(endpoint, timing, !delivery.streamingPcm) }
  }

  function stop(opts: { preserveMessageAudio?: boolean; silent?: boolean; preservePreparation?: boolean; cancelSpeculativeReason?: 'client-cancel' | 'regenerate' | 'session-switch' | 'tool-call' } = {}) {
    const hadActive = Boolean(turn || pending > 0 || engine?.isBusy())
    session++; controller?.abort(); controller = null; turn = null
    if (!opts.preservePreparation) preparation.cancelPreparation()
    if (opts.cancelSpeculativeReason || (hadActive && !opts.preservePreparation)) {
      cancelSpeculative({ lane: 'voice', reason: opts.cancelSpeculativeReason ?? 'client-cancel' })
    }
    sentenceBuffer?.reset(); pendingTurnOps = []; synthChain = Promise.resolve(); pending = 0
    _lastEmotion = 'neutral'; _neutralStreak = 0
    engine?.stopPlayback(opts)
    notifyActivity()
  }

  function destroy() {
    destroyed = true; unwatchPcm(); unwatchEngine(); unwatchDelivery(); unwatchOwner(); preparation.dispose()
    stop({ preserveMessageAudio: false, silent: true, preservePreparation: true })
    engine?.destroy()
  }

  return {
    availability,
    refreshAvailability,
    readyFor,
    prepare,
    ensureAudioContext,
    isActive,
    ownsTurn,
    wantsJapanese,
    speculativeVoiceHint,
    startTurn,
    setTurnEmotion,
    append: (text: string) => appendText(text, 'zh'),
    appendJapanese: (text: string) => appendText(text, 'ja'),
    finishTurn,
    stop,
    destroy,
    playMessage: (mid: string) => engine ? engine.playMessage(mid, ownsTurn(mid)) : false,
    hasAudio: (mid: string) => engine ? engine.hasAudio(mid) : false,
    cachedAudio: (mid: string) => engine ? engine.cachedAudio(mid) : [],
    clearMessages: (mids: string[]) => { engine?.clearMessages(mids) },
    setVolume: (value: number) => { pendingVolume = value; engine?.setVolume(value) },
    lastTurnMetrics: () => turnMetrics ? { ...turnMetrics, interSentenceGapsMs: [...turnMetrics.interSentenceGapsMs] } : null,
  }
}
