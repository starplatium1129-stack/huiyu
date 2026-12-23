import { createLocaleBook } from './runtime.ts'

const messages = {
  chatApiOpenRouterFree: "免费自动选择 · openrouter/free",
  chatApiSiliconFlow: "硅基流动",
  chatApiQwen: "通义千问",
  chatApiStrataModel: "Qwen4 Compact · SC117 低拒答版",
  chatApiCustom: "自定义",
  chatApiErrMissing: "请填写完整 API 地址，例如 https://api.example.com/v1。",
  chatApiErrHttps: "远程服务地址必须以 https:// 开头；只有本地回环地址（localhost / 127.0.0.1）允许 http://。",
  chatApiErrExtras: "地址不能带有账号、查询参数（?）或锚点（#）；请只保留基础端点路径，密钥请填在下方的 API Key 框。",
  chatApiErrLong: "API 地址不能超过 500 个字符（当前 {length} 字），请缩减或检查是否多复制了冗余内容。",
  chatApiErrBadUrl: "URL 格式无效，请填写格式正确的完整 API 地址，例如 https://api.example.com/v1。",
} as const

export type ChatApiConfigMessageKey = keyof typeof messages

export const tChatApiConfig = createLocaleBook('chatApiConfig', messages, {
  en: () => import('./en/chatApiConfig.ts'),
  ja: () => import('./ja/chatApiConfig.ts'),
})
