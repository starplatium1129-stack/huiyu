import type { ControlLogsPanelMessageKey } from '../controlLogsPanel'

export default {
  title: "実行ログ",
  actions: "ログ操作",
  exportHelp: "実行状態とシステムのバージョンを診断パッケージに書き出します",
  preparing: "準備中…",
  export: "診断パッケージを書き出す",
  reading: "読み込み中…",
  readAgain: "再読み込み",
  clearView: "表示をクリア",
  output: "実行ログの出力",
  empty: "ログはありません",
  unread: "ログの読み込み待ち",
} satisfies Readonly<Record<ControlLogsPanelMessageKey, string>>
