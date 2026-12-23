import { CHAT_API_VENDOR_IDS, DEFAULT_CHAT_API_BASE_URL, DEFAULT_CHAT_API_MODEL, type ApiVendor } from './chatProviderIdentity.ts'
import { tChatApiConfig } from '../i18n/chatApiConfig.ts'
export { DEFAULT_CHAT_API_BASE_URL, DEFAULT_CHAT_API_MODEL, supportsRoomTools, textOnlyChatProvider, type ApiVendor } from './chatProviderIdentity.ts'

/** Chat Completions presets; free options verified on 2026-10-18, others on 2026-10-11.
 * Sources and protocol limits: docs/guides/setup-and-models.md#房间-api-连接
 * Presets are suggestions, never proof of account access. Saved model IDs stay unchanged.
 */
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash'
const CLIPROXY_BASE_URL = 'http://127.0.0.1:8317/v1'
const OPENCODE_BASE_URL = 'https://opencode.ai/zen/v1'
const OPENCODE_DEFAULT_MODEL = 'deepseek-v4.1-flash'
const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1'

interface ChatApiPreset {
  value: ApiVendor
  label: string
  baseUrl: string
  models: Array<{ value: string; label: string }>
  keyRequired: boolean
}
const models = (...values: string[]) => values.map(value => ({ value, label: value }))

const routes = {
  deepseek: { label: 'DeepSeek', baseUrl: DEEPSEEK_BASE_URL,
    models: models(DEEPSEEK_DEFAULT_MODEL, 'deepseek-v4-pro'), keyRequired: true },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    models: models('gpt-6-luna'), keyRequired: true },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: models('gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'), keyRequired: true },
  openrouter: { label: 'OpenRouter', baseUrl: DEFAULT_CHAT_API_BASE_URL,
    models: [{ value: DEFAULT_CHAT_API_MODEL, get label() { return tChatApiConfig('chatApiOpenRouterFree') } }], keyRequired: true },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1',
    models: models('openai/gpt-oss-20b', 'openai/gpt-oss-120b'), keyRequired: true },
  siliconflow: { get label() { return tChatApiConfig('chatApiSiliconFlow') }, baseUrl: 'https://api.siliconflow.cn/v1',
    models: [], keyRequired: true },
  qwen: { get label() { return tChatApiConfig('chatApiQwen') }, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: models('qwen3.8-flash', 'qwen3.7-plus'), keyRequired: true },
  kimi: { label: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1',
    models: models('kimi-k2.6'), keyRequired: true },
  cliproxy: { label: 'CLIProxyAPI', baseUrl: CLIPROXY_BASE_URL,
    models: [], keyRequired: false },
  strata: { label: 'Strata', baseUrl: 'http://127.0.0.1:8080/v1',
    models: [{ value: 'qwen4-35b-a3b-compact', get label() { return tChatApiConfig('chatApiStrataModel') } }], keyRequired: false },
  lmstudio: { label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1',
    models: [], keyRequired: false },
  ollama: { label: 'Ollama API', baseUrl: 'http://127.0.0.1:11434/v1',
    models: [], keyRequired: false },
  opencode: { label: 'OpenCode Zen', baseUrl: OPENCODE_BASE_URL,
    models: models(OPENCODE_DEFAULT_MODEL, 'kimi-k2.6', 'minimax-m3'), keyRequired: true },
  'opencode-go': { label: 'OpenCode Go', baseUrl: OPENCODE_GO_BASE_URL,
    models: [], keyRequired: true },
  custom: { get label() { return tChatApiConfig('chatApiCustom') }, baseUrl: '',
    models: [], keyRequired: false },
} satisfies Record<ApiVendor, Omit<ChatApiPreset, 'value'>>

const presets: ChatApiPreset[] = CHAT_API_VENDOR_IDS.map(value => ({ value, get label() { return routes[value].label }, baseUrl: routes[value].baseUrl, models: routes[value].models, keyRequired: routes[value].keyRequired }))

export function chatApiPreset(vendor: ApiVendor): ChatApiPreset {
  return presets.find(preset => preset.value === vendor) ?? presets[presets.length - 1]!
}
export function isOpenRouterFreeModel(model: string): boolean {
  return model === DEFAULT_CHAT_API_MODEL || model.endsWith(':free')
}
export function chatApiEndpoint(baseUrl: string): string {
  try {
    const url = new URL(baseUrl.trim())
    if (url.username || url.password || url.search || url.hash) return ''
    const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
    return `${url.origin}${path}`
  } catch { return '' }
}
export function chatApiVendorFor(baseUrl: string, model: string): ApiVendor {
  const endpoint = chatApiEndpoint(baseUrl)
  // Port 8080 is also used by other local OpenAI-compatible servers.
  const loopbackEndpoint = endpoint.replace(/\/\/(localhost|\[::1\]):/, '//127.0.0.1:')
  const preset = presets.find(preset => preset.value === 'strata'
    ? preset.baseUrl === loopbackEndpoint && preset.models.some(item => item.value === model.trim())
    : preset.baseUrl && preset.baseUrl === endpoint)
  if (preset) return preset.value
  if (endpoint === `${DEEPSEEK_BASE_URL}/v1`) return 'deepseek'
  if (endpoint === 'https://api.moonshot.ai/v1') return 'kimi'
  if (endpoint === 'https://opencode.ai/inference/v1') return 'opencode'
  if (endpoint === 'https://opencode.ai/inference/go/v1') return 'opencode-go'
  // Only official regional/workspace hosts; never infer a provider from a proxy's model ID.
  if (/^https:\/\/(?:dashscope-intl\.aliyuncs\.com|dashscope-us\.aliyuncs\.com|cn-hongkong\.dashscope\.aliyuncs\.com|[a-z0-9-]+\.maas\.aliyuncs\.com)\/compatible-mode\/v1$/.test(endpoint)) return 'qwen'
  return 'custom'
}
export function chatApiAddressIssue(baseUrl: string) {
  if (!baseUrl.trim()) return 'addressMissing'
  try {
    const url = new URL(baseUrl)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return 'remoteHttps'
    if (url.username || url.password || url.search || url.hash) return 'addressExtras'
    if (baseUrl.length > 500) return 'addressLong'
    return ''
  } catch { return 'badUrl' }
}

export function chatApiAddressError(baseUrl: string): string {
  switch (chatApiAddressIssue(baseUrl)) {
    case 'addressMissing': return tChatApiConfig('chatApiErrMissing')
    case 'remoteHttps': return tChatApiConfig('chatApiErrHttps')
    case 'addressExtras': return tChatApiConfig('chatApiErrExtras')
    case 'addressLong': return tChatApiConfig('chatApiErrLong', { length: baseUrl.length })
    case 'badUrl': return tChatApiConfig('chatApiErrBadUrl')
    default: return ''
  }
}
