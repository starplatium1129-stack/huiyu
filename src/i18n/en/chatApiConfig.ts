import type { ChatApiConfigMessageKey } from '../chatApiConfig.ts'

export default {
  chatApiOpenRouterFree: "Free auto-select · openrouter/free",
  chatApiSiliconFlow: "SiliconFlow",
  chatApiQwen: "Qwen (DashScope)",
  chatApiStrataModel: "Qwen4 Compact · SC117 low-refusal",
  chatApiCustom: "Custom",
  chatApiErrMissing: "Enter a complete API URL, e.g. https://api.example.com/v1.",
  chatApiErrHttps: "Remote endpoints must start with https://; http:// is only allowed for loopback addresses (localhost / 127.0.0.1).",
  chatApiErrExtras: "URL cannot contain credentials, query strings (?), or fragments (#). Keep only the base endpoint path and enter your key below.",
  chatApiErrLong: "API URL cannot exceed 500 characters (currently {length}). Shorten it or remove extra pasted text.",
  chatApiErrBadUrl: "Invalid URL format. Enter a valid complete API URL, e.g. https://api.example.com/v1.",
} as const satisfies Readonly<Record<ChatApiConfigMessageKey, string>>
