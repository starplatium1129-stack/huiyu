import type { AsyncPanelMessageKey } from '../asyncPanel'

export default {
  panelOpening: "「{name}」を開いています…",
  panelLoadFailed: "「{name}」を読み込めませんでした。もう一度お試しください。",
  panelReload: "「{name}」を読み込めません。接続を確認してアプリを再読み込みしてください。",
  reloadApp: "アプリを再読み込み",
  retry: "再試行",
} satisfies Readonly<Record<AsyncPanelMessageKey, string>>
