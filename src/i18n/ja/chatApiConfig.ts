import type { ChatApiConfigMessageKey } from '../chatApiConfig.ts'

export default {
  chatApiOpenRouterFree: "無料自動選択 · openrouter/free",
  chatApiSiliconFlow: "SiliconFlow",
  chatApiQwen: "Qwen（通義千問）",
  chatApiStrataModel: "Qwen4 Compact · SC117 低拒否版",
  chatApiCustom: "カスタム",
  chatApiErrMissing: "完全な API URL を入力してください（例：https://api.example.com/v1）。",
  chatApiErrHttps: "リモート URL は https:// で始める必要があります（http:// は localhost / 127.0.0.1 のみ許可）。",
  chatApiErrExtras: "URL に認証情報・クエリ（?）・フラグメント（#）は含められません。基本エンドポイントのみ入力し、キーは下の API Key 欄へ記入してください。",
  chatApiErrLong: "API URL は 500 文字以内にしてください（現在 {length} 文字）。余分な文字列がないか確認してください。",
  chatApiErrBadUrl: "URL 形式が無効です。正しい完全な API URL を入力してください（例：https://api.example.com/v1）。",
} as const satisfies Readonly<Record<ChatApiConfigMessageKey, string>>
