import type { IrodoriRuntimeStatus, TtsEngine } from '../types/api.ts'
import { IRODORI_ENGINE, irodoriRuntimeReady, irodoriSynthesisIssue, isTtsEngine, readIrodoriRuntime } from '../application/voice/enginePolicy.ts'
import { ref } from 'vue'
import { voiceApi } from '../api/voiceApi.ts'
import { ApiClientError } from '../api/client.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi.ts'
import { runtimeResourceIdentity } from '../platform/runtimeUrl.ts'
import { isSystemSpeechSupported } from './voiceSpeechSynthesis.ts'
import { isAbortError } from '../utils/stream.ts'

export interface VoiceAvailability {
  online: boolean; available?: boolean
  engine?: string
  engineId?: TtsEngine
  voiceRevision?: string
  needsTranslation?: boolean
  clientSide?: boolean
  voices?: Record<string, boolean>
  voiceLabels?: Record<string, string>
  voiceCatalogMap?: Record<string, string>
  translation?: { ready: boolean }
  activeVoice?: string
  irodori?: IrodoriRuntimeStatus
  streamingPcm?: boolean
  error?: string
}

export interface VoiceDelivery {
  runtime: string
  engineId: TtsEngine
  voiceRevision?: string
  needsTranslation: boolean
  streamingPcm: boolean
}

interface StatusError extends Error {
  status?: number
  detail?: unknown
}

export function voiceErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const rawDetail = (error as StatusError).detail
  const detail = typeof rawDetail === 'string'
    ? rawDetail.replace(/\s+/g, ' ').trim().slice(0, 240)
    : ''
  return detail && !error.message.includes(detail) ? `${error.message}：${detail}` : error.message
}

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null }

function readVoiceAvailability(value: unknown): VoiceAvailability {
  if (!isRecord(value)) throw new Error('语音状态响应格式无效')
  const voices = isRecord(value.voices)
    ? Object.fromEntries(Object.entries(value.voices).map(([key, available]) => [key, Boolean(available)]))
    : {}
  const voiceLabels = isRecord(value.voiceLabels)
    ? Object.fromEntries(Object.entries(value.voiceLabels).filter(([, label]) => typeof label === 'string').map(([key, label]) => [key, String(label)]))
    : undefined
  const voiceCatalogMap = isRecord(value.voiceCatalogMap)
    ? Object.fromEntries(Object.entries(value.voiceCatalogMap).filter(([, voice]) => typeof voice === 'string').map(([key, voice]) => [key, String(voice)]))
    : undefined
  const translation = isRecord(value.translation)
    ? { ready: Boolean(value.translation.ready) }
    : undefined
  return {
    online: Boolean(value.online), available: value.available === true,
    engine: typeof value.engine === 'string' ? value.engine : undefined,
    voiceRevision: typeof value.voiceRevision === 'string' ? value.voiceRevision : undefined,
    engineId: isTtsEngine(value.engineId) ? value.engineId : undefined,
    irodori: readIrodoriRuntime(value.irodori),
    needsTranslation: typeof value.needsTranslation === 'boolean' ? value.needsTranslation : undefined,
    clientSide: value.clientSide === true,
    voices,
    voiceLabels,
    voiceCatalogMap,
    translation,
    activeVoice: typeof value.activeVoice === 'string' ? value.activeVoice : undefined,
    streamingPcm: value.streamingPcm === true,
    error: typeof value.error === 'string' ? value.error : undefined,
  }
}

export function useVoicePreparation(enabled: () => boolean, onStatus: (text: string) => void, onError: (message: string) => void, onAvailabilityChange: () => void) {
  const availability = ref<VoiceAvailability>({ online: false, voices: {} })
  let prepareKey = '', preparing: Promise<boolean> | null = null
  let prepareController: AbortController | null = null
  let prepareRevision = 0, availabilityRevision = 0, destroyed = false
  let observedRuntime: string | undefined
  let observation: 'unknown' | 'verified' | 'transient' = 'unknown'

  async function refreshAvailability() {
    const revision = ++availabilityRevision
    const runtime = runtimeResourceIdentity()
    let value: VoiceAvailability
    let evidence: typeof observation
    try {
      value = readVoiceAvailability(await voiceApi.getStatus())
      evidence = 'verified'
    } catch (error) {
      // An explicit HTTP denial is not a transient loss of health evidence, even
      // if its response body could not be parsed.
      const transient = error instanceof ApiClientError && (
        error.kind === 'network' || error.kind === 'timeout'
        || (error.kind === 'invalid-response' && error.status >= 200 && error.status < 300
          && !error.responseBody?.error && !error.responseBody?.code)
      )
      value = { online: false, voices: {}, error: voiceErrorMessage(error) }
      evidence = transient ? 'transient' : 'unknown'
    }
    if (destroyed || revision !== availabilityRevision || runtime !== runtimeResourceIdentity()) return availability.value
    observedRuntime = runtime; observation = evidence
    availability.value = value
    onAvailabilityChange()
    return availability.value
  }

  function readyFor(voice: string) {
    if (observation !== 'verified' || observedRuntime !== runtimeResourceIdentity()) return false
    const { engineId, voices, online, available } = availability.value
    if (!engineId || engineId === 'off') return false
    if (engineId === 'system') {
      return Boolean(voice && (online || available)) && voices?.[voice] !== false && isSystemSpeechSupported()
    }
    if (engineId === IRODORI_ENGINE) return isLocalStudioHost() && !irodoriSynthesisIssue(availability.value, voice, 'ja')
    return Boolean((online || available) && voices?.[voice] === true)
  }

  function confirmedDelivery(voice: string): VoiceDelivery | null {
    const { engineId, voiceRevision, needsTranslation, streamingPcm } = availability.value
    if (!engineId || !readyFor(voice)) return null
    return { runtime: runtimeResourceIdentity(), engineId, voiceRevision, needsTranslation: needsTranslation !== false, streamingPcm: streamingPcm === true }
  }

  function mayRetainDelivery(delivery: VoiceDelivery) {
    return observation === 'transient' && observedRuntime === delivery.runtime && delivery.runtime === runtimeResourceIdentity()
  }

  function preparationKey(voice: string, delivery: VoiceDelivery) {
    return JSON.stringify([voice, delivery.runtime, delivery.engineId, delivery.voiceRevision, delivery.streamingPcm, delivery.needsTranslation])
  }

  function prepare(voice: string, _needsTranslation = false, background = false): Promise<boolean> {
    if (destroyed || !enabled()) return Promise.resolve(false)
    if (availability.value.engineId === 'off') return Promise.resolve(false)
    if (availability.value.engineId === 'system') {
      const ok = readyFor(voice)
      if (ok) onStatus('')
      return Promise.resolve(ok)
    }
    const delivery = confirmedDelivery(voice)
    if (!delivery) return Promise.resolve(false)
    if (background && delivery.engineId === IRODORI_ENGINE && !irodoriRuntimeReady(availability.value.irodori)) return Promise.resolve(false)
    const key = preparationKey(voice, delivery)
    if (preparing && prepareKey === key) return preparing
    if (!background && !preparing && availability.value.activeVoice === voice) { prepareKey = key; return Promise.resolve(true) }
    const revision = ++prepareRevision
    prepareController?.abort()
    prepareController = new AbortController()
    prepareKey = key
    if (!background) onStatus('正在准备语音播放…')
    const current = () => !destroyed && revision === prepareRevision && delivery.runtime === runtimeResourceIdentity()
    const engineChanged = () => {
      if (!current()) return false
      // Revoke the old turn before refreshing: a late sentence must not be
      // synthesized by the replacement provider, even on the same gateway.
      observation = 'unknown'
      availability.value = { online: false, voices: {} }
      onAvailabilityChange()
      if (!background) onError('语音方式或声线配置已更改，本次朗读已停止，文字回复不受影响。')
      void refreshAvailability()
      return false
    }
    preparing = voiceApi.prepare({
      voice, translation: false, background,
      expectedEngineId: delivery.engineId, expectedVoiceRevision: delivery.voiceRevision,
    }, { signal: prepareController.signal }).then(result => {
      if (!current()) return false
      if (result.engineId !== delivery.engineId && (result.engineId !== undefined || delivery.engineId === IRODORI_ENGINE)) return engineChanged()
      const active = confirmedDelivery(voice)
      if (!active || preparationKey(voice, active) !== key || result.prepared === false || result.voice !== voice) return false
      availability.value.activeVoice = voice
      if (!background) onStatus('')
      return true
    }).catch((e) => {
      if (e instanceof ApiClientError && e.code === 'VOICE_ENGINE_CHANGED') return engineChanged()
      if (!background && current() && !isAbortError(e)) {
        if (e instanceof ApiClientError && ['COMFY_RELEASE_UNCONFIRMED', 'DRAWING_BUSY', 'VOICE_BUSY', 'TTS_UNAVAILABLE', 'TTS_FAILED', 'TERMINATION_UNCONFIRMED'].includes(e.code || '')) onError(e.message)
        else onStatus('声线会在首次播放时加载')
      }
      return false
    }).finally(() => { if (revision === prepareRevision) { preparing = null; prepareController = null } })
    return preparing
  }

  function cancelPreparation() {
    prepareRevision++; prepareKey = ''; preparing = null
    prepareController?.abort(); prepareController = null
  }
  function dispose() { destroyed = true; availabilityRevision++; cancelPreparation() }
  return { availability, refreshAvailability, readyFor, prepare, cancelPreparation, dispose, confirmedDelivery, mayRetainDelivery,
    matches: (voice: string, _translation?: boolean) => {
      const active = confirmedDelivery(voice)
      return !!active && prepareKey === preparationKey(voice, active)
    } }
}
