import type { TranslateRequest } from '../../types/voice.ts'
import { chatApi } from '../api/chatApi.ts'
import { profileLocalStorage } from '../platform/web/profileStorage.ts'
import { readChatPreferences } from '../storage/chatPreferences.ts'
import { loadSavedStrataProfile } from '../storage/chatWindowState.ts'
import { createChatCredentials } from './chatApiDrafts.ts'

export type ChatCompletionConfig = Omit<TranslateRequest, 'text'>

/** Resolve the user's active chat AI provider for translation, video AI, and helper completions. */
export async function buildChatCompletionContext(signal?: AbortSignal): Promise<ChatCompletionConfig> {
  let prefs = null
  try {
    prefs = readChatPreferences()
  } catch {
    prefs = null
  }
  if (!prefs) return {}
  if (prefs.provider === 'strata') {
    const strataProfile = loadSavedStrataProfile()
    return { provider: 'strata', ...(strataProfile ? { strataProfile } : {}) }
  }
  if (prefs.provider === 'chatgpt') {
    try {
      const status = await chatApi.getChatGptStatus({ signal })
      return {
        provider: 'chatgpt',
        ...(status.activeClientId ? { chatgptClientId: status.activeClientId } : {}),
        ...(status.selectedModel ? { model: status.selectedModel } : {}),
      }
    } catch {
      return { provider: 'chatgpt' }
    }
  }
  if (prefs.provider === 'local') {
    const savedModel = (prefs.model || profileLocalStorage.getItem('aics_chat_model') || '').trim()
    return { provider: 'local', ...(savedModel ? { model: savedModel } : {}) }
  }
  if (prefs.provider === 'api' && prefs.apiConfiguredByUser === true) {
    const baseUrl = (prefs.apiBaseUrl || '').trim()
    const model = (prefs.apiModel || '').trim()
    if (baseUrl && model) {
      try {
        const apiKey = await createChatCredentials().load(baseUrl, '')
        return { provider: 'api', api: { baseUrl, model, apiKey } }
      } catch {
        return {}
      }
    }
  }
  return {}
}

/** Reuse the user's active chat AI provider for zh->ja voice script translation. */
export async function buildChatTranslateRequest(text: string, signal?: AbortSignal): Promise<TranslateRequest> {
  const context = await buildChatCompletionContext(signal)
  return { text, ...context }
}
