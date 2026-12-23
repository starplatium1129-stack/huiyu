import { chatApiPreset } from './chatApi.ts'
import { CHAT_API_VENDOR_IDS, type ApiVendor } from './chatProviderIdentity.ts'
import { tConfigCatalog } from '../i18n/configCatalog.ts'

interface PresetDetails {
  note: string
  keyUrl?: string
  docsUrl?: string
  freeTier?: boolean
  local?: boolean
}

/** Settings-only links and plan badges must not ride along with requests, profile reads or drafts. */
const details: Record<ApiVendor, PresetDetails> = {
  deepseek: { get note() { return tConfigCatalog('chatApiNoteOfficial') },
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/' },
  openai: { get note() { return tConfigCatalog('chatApiNoteOfficial') },
    keyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://developers.openai.com/api/docs/models/gpt-6-luna' },
  gemini: { get note() { return tConfigCatalog('chatApiNoteFreeQuota') }, freeTier: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai' },
  openrouter: { get note() { return tConfigCatalog('chatApiNoteOpenRouter') }, freeTier: true,
    keyUrl: 'https://openrouter.ai/settings/keys',
    docsUrl: 'https://openrouter.ai/docs/guides/routing/routers/free-router' },
  groq: { get note() { return tConfigCatalog('chatApiNoteGroqFree') }, freeTier: true,
    keyUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs/rate-limits' },
  siliconflow: { get note() { return tConfigCatalog('chatApiNoteDomestic') },
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docsUrl: 'https://docs.siliconflow.cn/docs/userguide/quickstart' },
  qwen: { get note() { return tConfigCatalog('chatApiNoteBailian') },
    keyUrl: 'https://help.aliyun.com/zh/model-studio/get-api-key',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions' },
  kimi: { get note() { return tConfigCatalog('chatApiNoteOfficial') },
    keyUrl: 'https://platform.kimi.com/console/api-keys',
    docsUrl: 'https://platform.kimi.com/docs/get-api-key' },
  cliproxy: { get note() { return tConfigCatalog('chatApiNoteLocalProxy') }, local: true,
    docsUrl: 'https://help.router-for.me/' },
  strata: { get note() { return tConfigCatalog('chatApiNoteLocalQwen4') }, local: true },
  lmstudio: { get note() { return tConfigCatalog('chatApiNoteLocalModel') }, local: true,
    docsUrl: 'https://lmstudio.ai/docs/developer/core/server' },
  ollama: { get note() { return tConfigCatalog('chatApiNoteLocalSvc') }, local: true,
    docsUrl: 'https://docs.ollama.com/api/openai-compatibility' },
  opencode: { get note() { return tConfigCatalog('chatApiNoteOpenCode') },
    keyUrl: 'https://opencode.ai/auth',
    docsUrl: 'https://opencode.ai/docs/zen/' },
  'opencode-go': { get note() { return tConfigCatalog('chatApiNoteOpenCodeGo') },
    keyUrl: 'https://opencode.ai/auth',
    docsUrl: 'https://opencode.ai/docs/go/' },
  custom: { get note() { return tConfigCatalog('chatApiNoteOpenAiCompat') } },
}

export function chatApiSettingsPreset(vendor: ApiVendor) {
  const preset = chatApiPreset(vendor)
  return { ...preset, ...details[preset.value] }
}
export const CHAT_API_SETTINGS_PRESETS = CHAT_API_VENDOR_IDS.map(chatApiSettingsPreset)
