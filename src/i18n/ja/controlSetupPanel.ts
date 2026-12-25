import type { ControlSetupPanelMessageKey } from '../controlSetupPanel'

export default {
  entry: "設定の入口",
  quick: "ローカル描画（推奨）",
  chat: "オフライン会話",
  advanced: "詳細ワークフロー（ComfyUI）",
  checking: "描画エンジンを確認中…",
  local: "描画とオフライン会話",
  chatLocal: "オフライン会話モデル",
} satisfies Readonly<Record<ControlSetupPanelMessageKey, string>>
