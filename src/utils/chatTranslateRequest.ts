import type { TranslateRequest } from '../../types/voice.ts'
import { profileLocalStorage } from '../platform/web/profileStorage.ts'
import { readChatPreferences } from '../storage/chatPreferences.ts'
import { loadSavedStrataProfile } from '../storage/chatWindowState.ts'
import { createChatCredentials } from './chatApiDrafts.ts'

/** Reuse the user's active chat AI provider for zh->ja voice script translation. */
export async function buildChatTranslateRequest(text: string): Promise<TranslateRequest> {
  let prefs = null
  try {
    prefs = readChatPreferences()
  } catch {
    prefs = null
  }
  if (!prefs) return { text }
  if (prefs.provider === 'strata') {
    const strataProfile = loadSavedStrataProfile()
    return { text, provider: 'strata', ...(strataProfile ? { strataProfile } : {}) }
  }
  if (prefs.provider === 'chatgpt') {
    return { text, provider: 'chatgpt' }
  }
  if (prefs.provider === 'local') {
    const savedModel = (prefs.model || profileLocalStorage.getItem('aics_chat_model') || '').trim()
    return { text, provider: 'local', ...(savedModel ? { model: savedModel } : {}) }
  }
  if (prefs.provider === 'api' && prefs.apiConfiguredByUser === true) {
    const baseUrl = (prefs.apiBaseUrl || '').trim()
    const model = (prefs.apiModel || '').trim()
    if (baseUrl && model) {
      try {
        const apiKey = await createChatCredentials().load(baseUrl, '')
        return { text, provider: 'api', api: { baseUrl, model, apiKey } }
      } catch {
        return { text }
      }
    }
  }
  return { text }
}
