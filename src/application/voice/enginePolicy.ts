import type { IrodoriProfileCandidate, IrodoriRuntimeStatus, IrodoriVoiceSetupStatus, TtsEngine, TtsStatus } from '../../types/api'
import { isRecord } from '../../utils/dataRecords.ts'

export const IRODORI_ENGINE = 'irodori-tts'
// The runtime allows a bounded 360s cold load. Keep the client connected
// through that deadline only for this engine, leaving the other timeouts alone.
export const IRODORI_REQUEST_TIMEOUT_MS = 365_000
export const IRODORI_LOCAL_ONLY = 'Irodori-TTS 日语发声仅限本机连接。'
export const IRODORI_JAPANESE_ONLY = 'Irodori-TTS 只支持日文发声。中文原文保留，不会自动翻译或换用其他声线。'

export const voiceEngineLabels: Readonly<Record<TtsEngine, string>> = {
  off: '已关闭',
  system: '系统朗读',
  'openai-tts': '云端语音接口',
  'gpt-sovits-native': 'GPT-SoVITS 本机',
  'gpt-sovits': 'GPT-SoVITS',
  voxcpm2: 'VoxCPM2',
  [IRODORI_ENGINE]: 'Irodori-TTS 本机',
}

export function isTtsEngine(value: unknown): value is TtsEngine {
  return typeof value === 'string' && Object.hasOwn(voiceEngineLabels, value)
}

/** Unknown versions and file-only checks are never evidence of a working engine. */
export function readIrodoriRuntime(value: unknown): IrodoriRuntimeStatus | undefined {
  if (!isRecord(value) || value.protocol !== 4 || value.version !== '0.19.0' ||
      typeof value.runnerPresent !== 'boolean' || typeof value.modelPresent !== 'boolean') return
  const phase = value.phase
  if (phase !== 'missing-runtime' && phase !== 'missing-model' && phase !== 'cold'
      && phase !== 'starting' && phase !== 'ready' && phase !== 'failed') return
  return {
    phase, runnerPresent: value.runnerPresent, modelPresent: value.modelPresent,
    protocol: 4, version: '0.19.0',
    ...(typeof value.device === 'string' && /^(cpu|Vulkan\d{1,3})$/i.test(value.device) ? { device: value.device } : {}),
    ...(typeof value.errorCode === 'string' ? { errorCode: value.errorCode } : {}),
  }
}

export function irodoriRuntimeReady(value: unknown): boolean {
  const runtime = readIrodoriRuntime(value)
  return runtime?.phase === 'ready' && runtime.runnerPresent && runtime.modelPresent
}

/** A clip binds the actual engine and the exact opted-in voice snapshot. */
export function irodoriSynthesisIssue(
  status: Pick<TtsStatus, 'engineId' | 'online' | 'available' | 'voiceRevision' | 'irodori'> & { voices?: TtsStatus['voices'] },
  voice: string, language: 'ja' | 'zh',
  describe?: (issue: 'japaneseOnly' | 'unverifiedRuntime' | 'unconfiguredIrodori') => string,
): string {
  if (status.engineId !== IRODORI_ENGINE) return ''
  if (language !== 'ja') return describe?.('japaneseOnly') ?? IRODORI_JAPANESE_ONLY
  const runtime = readIrodoriRuntime(status.irodori)
  // The already selected engine releases its process when idle. "Cold" can
  // admit an explicit request; it must never be rendered as a live worker.
  const admitted = runtime?.runnerPresent && runtime.modelPresent && (status.online === true
    ? runtime.phase === 'ready' : runtime.phase === 'cold' || runtime.phase === 'starting')
  if (!admitted || status.available !== true || !status.voiceRevision?.trim()) {
    return describe?.('unverifiedRuntime') ?? 'Irodori-TTS 尚未通过本机运行检查，请到「语音配置」核对。'
  }
  if (!voice || !Object.hasOwn(status.voices ?? {}, voice) || status.voices?.[voice] !== true) {
    return describe?.('unconfiguredIrodori') ?? '这个角色尚未启用 Irodori 声线。可前往「语音配置」选择它的日语参考音频。'
  }
  return ''
}

export function isVoiceProfileId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)
}

export function isIrodoriProfileCandidate(value: unknown): value is IrodoriProfileCandidate {
  return isRecord(value) && typeof value.eligible === 'boolean' && typeof value.enabled === 'boolean'
    && typeof value.revision === 'string' && value.revision.trim().length > 0 && value.revision.length <= 256
    && (value.reason === undefined || typeof value.reason === 'string')
}

export function readIrodoriVoiceSetup(value: unknown): IrodoriVoiceSetupStatus | undefined {
  const runtime = readIrodoriRuntime(value)
  if (!runtime || !isRecord(value) || !isRecord(value.profileCandidates)) return
  const candidates: Record<string, IrodoriProfileCandidate> = Object.create(null)
  for (const [id, candidate] of Object.entries(value.profileCandidates)) {
    if (!isVoiceProfileId(id) || !isIrodoriProfileCandidate(candidate)) return
    candidates[id] = candidate
  }
  return { ...runtime, profileCandidates: candidates,
    ...(typeof value.profileCandidatesError === 'string' ? { profileCandidatesError: value.profileCandidatesError } : {}),
  }
}
