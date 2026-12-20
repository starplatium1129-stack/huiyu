import type { NoticesMessageKey } from '../notices'

export default {
  region: "通知",
  showCount: "{count}件の通知を表示",
  dismiss: "通知を閉じる：{message}",
  copied: "クリップボードにコピーしました",
  manualCopy: "コピーできませんでした。内容を選択して Ctrl/Cmd+C でコピーしてください",
  diagnosticsSaved: "個人情報を除いた診断パッケージを保存しました",
  diagnosticsFailed: "診断パッケージを保存できませんでした。保存先を確認して再試行してください",
  zoomNotSaved: "表示倍率を保存できませんでした。もう一度お試しください。",
} satisfies Readonly<Record<NoticesMessageKey, string>>
