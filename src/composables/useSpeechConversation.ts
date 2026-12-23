import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import type { UseVoiceInput, UseVoiceInputOptions, VoiceInputMode, VoiceInputState, VoiceTextSource } from './voiceInputRecorder'
import { type SpeechInputConfig, isSpeechInputReady } from '../utils/speechInputConfig'
import { computed, onScopeDispose, ref, type Ref } from 'vue'
import { tComposablesVoice } from '@/i18n/composablesVoice'

type Hold = { kind: 'pointer'; id: number; target: Element } | { kind: 'key'; code: string }
type ManualVoiceInput = Pick<UseVoiceInput, 'state' | 'autoListening' | 'start' | 'stop' | 'cancel'>

/** One manual gesture owns the recorder until its matching release or cancellation.
 * Wake listening and text delivery remain with the caller's speech policy. */
export function useManualSpeechHold(input: ManualVoiceInput, canStart: () => boolean) {
  let held: Hold | null = null, disposed = false

  function clearHold() {
    const previous = held
    held = null
    if (previous?.kind === 'pointer' && previous.target.hasPointerCapture(previous.id)) {
      try { previous.target.releasePointerCapture(previous.id) } catch { /* The browser may already have released it. */ }
    }
  }
  function cancel() { clearHold(); input.cancel() }
  function cancelHeld() { if (held) cancel() }
  function begin(next: Hold) {
    if (disposed || held || !canStart()) return false
    if (input.autoListening.value) input.cancel()
    if (['acquiring', 'capturing', 'recognizing'].includes(input.state.value)) return false
    held = next
    if (next.kind === 'pointer') {
      try { next.target.setPointerCapture(next.id) }
      catch { held = null; return false }
    }
    void input.start('manual')
    return true
  }
  function release() {
    // Normal release can dispatch lostpointercapture immediately. Clear its
    // ownership before releasing capture, so it cannot cancel the new ASR call.
    clearHold()
    if (input.state.value === 'acquiring') input.cancel()
    else input.stop()
  }
  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || !event.isPrimary || !(event.currentTarget instanceof Element)) return
    begin({ kind: 'pointer', id: event.pointerId, target: event.currentTarget })
  }
  function pointerUp(event: PointerEvent) {
    if (held?.kind === 'pointer' && held.id === event.pointerId) release()
  }
  function pointerCancel(event: PointerEvent) {
    if (held?.kind === 'pointer' && held.id === event.pointerId) cancel()
  }
  function keyDown(event: KeyboardEvent) {
    if (![' ', 'Enter'].includes(event.key) || event.repeat || event.isComposing || event.keyCode === 229
      || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    if (begin({ kind: 'key', code: event.code || event.key })) event.preventDefault()
  }
  function keyUp(event: KeyboardEvent) {
    if (held?.kind !== 'key' || held.code !== (event.code || event.key)) return
    event.preventDefault()
    release()
  }
  window.addEventListener('blur', cancelHeld)
  onScopeDispose(() => { disposed = true; window.removeEventListener('blur', cancelHeld); cancel() })
  return { pointerDown, pointerUp, pointerCancel, keyDown, keyUp, cancelHeld, cancel }
}

export type { VoiceTextSource } from './voiceInputRecorder';

/** Vue owns stable UI state and maintenance admission; the audio implementation
 * loads only when requested. Unlock AudioContext before the asynchronous import. */
export function useVoiceInput(options: UseVoiceInputOptions): UseVoiceInput {
  const state = ref<VoiceInputState>('idle'), errorMessage = ref(''), level = ref(0), autoListening = ref(false)
  const supported = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)
  let recorder: ReturnType<typeof import('./voiceInputRecorder').createVoiceInputRecorder> | null = null
  let prepared: AudioContext | null = null, generation = 0, disposed = false
  const releaseMaintenance = registerMaintenanceParticipant(() => {
    if (['acquiring', 'capturing', 'recognizing'].includes(state.value)) throw new Error('SPEECH_BUSY')
  })
  function cancel() {
    generation++
    const previous = prepared; prepared = null
    if (previous && previous.state !== 'closed') void previous.close().catch(() => {})
    recorder?.cancel(); state.value = 'idle'
  }
  async function start(mode: VoiceInputMode = 'manual') {
    if (disposed || ['acquiring', 'capturing', 'recognizing'].includes(state.value)) return
    const token = ++generation
    state.value = 'acquiring'; errorMessage.value = ''
    try {
      if (!supported) throw new Error(tComposablesVoice('scMicUnavailable'))
      if (!isSpeechInputReady(options.config())) throw new Error(tComposablesVoice('scEnableSpeechFirst'))
      const context = new AudioContext()
      prepared = context
      const resumed = context.resume()
      void resumed.catch(() => {})
      const audio = await import('./voiceInputRecorder')
      if (disposed || token !== generation) return
      recorder ??= audio.createVoiceInputRecorder(options, { state, errorMessage, level, autoListening }, supported)
      prepared = null
      await recorder.start(mode, { context, resumed })
    } catch (error) {
      if (disposed || token !== generation) return
      cancel()
      const message = error instanceof Error ? error.message : tComposablesVoice('scStartFailed')
      state.value = 'error'; errorMessage.value = message
      options.onStateChange?.('error', message); options.onError?.(message)
    }
  }
  function release() { if (disposed) return; disposed = true; cancel(); recorder?.release(); releaseMaintenance() }
  return { state, errorMessage, level, supported, autoListening, start, stop: () => recorder?.stop(), cancel, release }
}

/**
 * 语音会话状态机（纯 TS，无 DOM）。
 *
 * 唤醒词激活连续对话 → 会话内直接说话 → 结束词退出。
 * 这里只管理会话意愿；采集/识别与忙碌门控由 useVoiceInput 和调用方管理，
 * 安静时段与勿扰的抑制由调用方在启动自动监听前检查。
 */

type SpeechSessionState =
  | 'disabled'        // 语音输入未启用
  | 'waitingForWake'  // 自动监听中，等待唤醒词
  | 'waitingForReply' // 已提交，等待角色回复
  | 'continuousReady' // 连续会话中，等待下一轮语音
  | 'ending'          // 已命中结束词，等最后一轮回复完成

type SessionTextAction = 'submit' | 'end' | 'ignore'

interface SpeechSessionHandle {
  /** 应用配置并重置会话（enabled/wakeEnabled 变化时调用） */
  applyConfig(config: SpeechInputConfig, fallbackWakeWord?: string): void
  state(): SpeechSessionState
  /** 连续会话是否激活（waitingForReply/continuousReady/ending） */
  isSessionActive(): boolean
  /** 当前是否需要持续自动监听（空闲且已启用自动监听） */
  shouldAutoListen(): boolean
  /** 唤醒词判定：识别文本命中唤醒词 → 激活会话 */
  onWakeText(text: string): boolean
  /** 会话内识别文本判定：结束词 → 'end'；非空 → 'submit'；空 → 'ignore' */
  onSessionText(text: string): SessionTextAction
  /** 回复链路空闲：按当前态恢复（continuousReady 或回 waitingForWake） */
  markReplyIdle(): void
  /** 会话手动退出（如用户主动关闭连续对话） */
  endSession(): void
  onChange(listener: () => void): () => void
}

function normalizeWords(words: string[]): string[] {
  return [...new Set(words.map(word => word.trim()).filter(word => word.length > 0))]
}

export function createSpeechSession(): SpeechSessionHandle {
  let config: SpeechInputConfig | null = null
  let wakeWords: string[] = []
  let endWords: string[] = []
  let state: SpeechSessionState = 'disabled'
  const listeners = new Set<() => void>()
  function notify(): void { listeners.forEach(listener => listener()) }
  function setState(next: SpeechSessionState): void {
    if (state === next) return
    state = next
    notify()
  }

  function toWaiting(): void {
    setState(config?.wakeEnabled ? 'waitingForWake' : 'disabled')
  }

  return {
    applyConfig(next: SpeechInputConfig, fallbackWakeWord?: string): void {
      config = next
      const wake = normalizeWords(next.wakeWords)
      if (wake.length === 0 && fallbackWakeWord && fallbackWakeWord.trim()) {
        wake.push(fallbackWakeWord.trim())
      }
      wakeWords = wake
      endWords = normalizeWords(next.endWords)
      if (endWords.length === 0) endWords = [tComposablesVoice('scEndConversation')]
      toWaiting()
    },

    onChange(listener: () => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    state(): SpeechSessionState {
      return state
    },

    isSessionActive(): boolean {
      return state === 'waitingForReply' || state === 'continuousReady' || state === 'ending'
    },

    shouldAutoListen(): boolean {
      if (!config?.enabled || !config.wakeEnabled) return false
      return state === 'waitingForWake' || state === 'continuousReady'
    },

    onWakeText(text: string): boolean {
      const trimmed = text.trim()
      if (!trimmed) return false
      const hit = wakeWords.some(word => trimmed === word || trimmed.includes(word))
      if (!hit) return false
      if (state === 'waitingForWake' || state === 'continuousReady') {
        setState('continuousReady')
      }
      return true
    },

    onSessionText(text: string): SessionTextAction {
      const trimmed = text.trim()
      if (!trimmed) return 'ignore'
      if (state === 'ending') return 'ignore'
      if (endWords.some(word => trimmed === word || trimmed.includes(word))) {
        setState('ending')
        return 'end'
      }
      if (state === 'waitingForReply') {
        return 'ignore'
      }
      setState('waitingForReply')
      return 'submit'
    },

    markReplyIdle(): void {
      if (state === 'waitingForReply') {
        setState('continuousReady')
      } else if (state === 'ending') {
        toWaiting()
      }
    },

    endSession(): void {
      toWaiting()
    },
  }
}

/** Settle admission once, including writer rejection; reply completion remains separate. */
export type SubmitSpeechText = (accepted: (value: boolean) => void) => void

interface SpeechConversationOptions {
  speechConfig: Readonly<Ref<SpeechInputConfig>>
  currentCharacterName: () => string
  inputText: Ref<string>
  onInputChange: () => void
  canSend: () => boolean
  handleSend: SubmitSpeechText
}

/** Shared transcript/session rules; each surface owns microphone admission and release. */
export function useSpeechConversation(options: SpeechConversationOptions) {
  const speechSession = createSpeechSession()
  const state = ref(speechSession.state())
  const speechNotice = ref('')
  let submission = 0
  const stop = speechSession.onChange(() => { state.value = speechSession.state() })
  onScopeDispose(() => { submission++; stop() })

  const speechSessionActive = computed(() => {
    void state.value
    return speechSession.isSessionActive()
  })

  function applySpeechSession() {
    submission++
    speechSession.applyConfig(options.speechConfig.value, options.currentCharacterName())
  }

  function commitSpeechText(text: string) {
    const request = ++submission
    const input = options.inputText
    input.value = input.value.trim() ? `${input.value.trimEnd()}\n${text}` : text
    options.onInputChange()
    if (options.speechConfig.value.autoSend && options.canSend()) options.handleSend(accepted => {
      // A rejected writer never starts a busy→idle cycle. Keep the transcript,
      // but do not wait for a reply that this surface did not submit.
      if (!accepted && request === submission) speechSession.markReplyIdle()
    })
    else speechSession.markReplyIdle()
  }

  function onSpeechText(text: string, source: VoiceTextSource) {
    if (source === 'manual') {
      speechNotice.value = tComposablesVoice('scTextInserted')
      commitSpeechText(text)
      return
    }
    if (source === 'auto' && !speechSession.isSessionActive()) {
      if (speechSession.onWakeText(text))
        speechNotice.value = tComposablesVoice('scWakeSuccess', { name: options.currentCharacterName() })
      return
    }
    const action = speechSession.onSessionText(text)
    if (action === 'end') {
      speechSession.endSession()
      speechNotice.value = tComposablesVoice('scExitedContinuous')
    } else if (action === 'submit') {
      speechNotice.value = ''
      commitSpeechText(text)
    }
  }

  return { speechSession, speechSessionActive, speechNotice, applySpeechSession, onSpeechText }
}
