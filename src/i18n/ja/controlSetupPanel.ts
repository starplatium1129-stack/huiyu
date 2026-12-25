import type { ControlSetupPanelMessageKey } from '../controlSetupPanel'

export default {
  entry: "設定の入口",
  quick: "かんたんイラスト設定（推奨）",
  chat: "ローカルチャット（任意）",
  advanced: "ComfyUI 互換（上級者向け）",
  checking: "現在のイラスト生成エンジンを確認中です。上の入口から直接選ぶこともできます。",
  local: "イラスト生成とローカルチャット",
  chatLocal: "ローカルチャットモデル",
} satisfies Readonly<Record<ControlSetupPanelMessageKey, string>>
