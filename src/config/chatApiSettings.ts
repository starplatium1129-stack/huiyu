import { chatApiPreset } from './chatApi.ts'
import { CHAT_API_VENDOR_IDS, type ApiVendor } from './chatProviderIdentity.ts'

interface PresetDetails {
  note: string
  keyUrl?: string
  docsUrl?: string
  freeTier?: boolean
  local?: boolean
}

/** Settings-only links and plan badges must not ride along with requests, profile reads or drafts. */
const details: Record<ApiVendor, PresetDetails> = {
  deepseek: { note: '官方按量 API',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/' },
  openai: { note: '官方按量 API',
    keyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://developers.openai.com/api/docs/models/gpt-6-luna' },
  gemini: { note: '有免费额度', freeTier: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai' },
  openrouter: { note: '免费模型 / 按量', freeTier: true,
    keyUrl: 'https://openrouter.ai/settings/keys',
    docsUrl: 'https://openrouter.ai/docs/guides/routing/routers/free-router' },
  groq: { note: 'Free 免费额度', freeTier: true,
    keyUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs/rate-limits' },
  siliconflow: { note: '国内多模型',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docsUrl: 'https://docs.siliconflow.cn/docs/userguide/quickstart' },
  qwen: { note: '百炼 · 北京',
    keyUrl: 'https://help.aliyun.com/zh/model-studio/get-api-key',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions' },
  kimi: { note: '官方按量 API',
    keyUrl: 'https://platform.kimi.com/console/api-keys',
    docsUrl: 'https://platform.kimi.com/docs/get-api-key' },
  cliproxy: { note: '已有本机代理', local: true,
    docsUrl: 'https://help.router-for.me/' },
  strata: { note: '本机 Qwen4', local: true },
  lmstudio: { note: '已有本地模型', local: true,
    docsUrl: 'https://lmstudio.ai/docs/developer/core/server' },
  ollama: { note: '已有本地服务', local: true,
    docsUrl: 'https://docs.ollama.com/api/openai-compatibility' },
  opencode: { note: '按量 / 限时模型',
    keyUrl: 'https://opencode.ai/auth',
    docsUrl: 'https://opencode.ai/docs/zen/' },
  'opencode-go': { note: '旧配置 · 编码套餐',
    keyUrl: 'https://opencode.ai/auth',
    docsUrl: 'https://opencode.ai/docs/go/' },
  custom: { note: 'OpenAI 兼容' },
}

export function chatApiSettingsPreset(vendor: ApiVendor) {
  const preset = chatApiPreset(vendor)
  return { ...preset, ...details[preset.value] }
}
export const CHAT_API_SETTINGS_PRESETS = CHAT_API_VENDOR_IDS.map(chatApiSettingsPreset)
