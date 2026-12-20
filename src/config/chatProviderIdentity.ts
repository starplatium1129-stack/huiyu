/** Stable persisted identifiers and defaults; reading a chat or draft needs no model catalogue. */
export const CHAT_API_VENDOR_IDS = [
  'deepseek', 'openai', 'gemini', 'openrouter', 'groq', 'siliconflow', 'qwen', 'kimi',
  'cliproxy', 'strata', 'lmstudio', 'ollama', 'opencode', 'opencode-go', 'custom',
] as const
export type ApiVendor = typeof CHAT_API_VENDOR_IDS[number]

export const DEFAULT_CHAT_API_BASE_URL = 'https://openrouter.ai/api/v1'
export const DEFAULT_CHAT_API_MODEL = 'openrouter/free'

export function supportsRoomTools(provider: string): boolean {
  return provider === 'api' || provider === 'chatgpt' || provider === 'strata'
}
export function textOnlyChatProvider(provider: string, strataVision = false): boolean {
  return provider === 'muse' || (provider === 'strata' && !strataVision)
}
