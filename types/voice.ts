/** Runtime request DTOs are optional at the boundary because malformed JSON is
 * still possible; handlers validate before invoking the service. */
export interface TranslateRequest {
  text?: string
  provider?: 'local' | 'api' | 'chatgpt' | 'strata' | 'muse'
  model?: string
  hostConfig?: boolean
  api?: { baseUrl: string; model: string; apiKey: string }
  strataProfile?: string
  chatgptClientId?: string
}
export interface VoiceBinding {
  expectedEngineId?: string
  expectedVoiceRevision?: string
}
export interface VoicePrepareRequest extends VoiceBinding { voice?: string; translation?: boolean; background?: boolean }
export interface TtsRequest extends VoiceBinding {
  voice?: string
  text?: string
  language?: string
  emotion?: string
  referenceEmotion?: string
  consistency?: string
  speed?: number
}
