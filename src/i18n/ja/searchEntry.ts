import type { SearchEntryMessageKey } from '../searchEntry'

export default {
  preparation: "検索の準備状況",
  title: "スタジオ検索",
  retryFailed: "検索を読み込めません。接続を確認してアプリを再読み込みしてください。",
  loadFailed: "検索を読み込めませんでした。もう一度お試しください。",
  loading: "検索を開いています…",
  reloadApp: "アプリを再読み込み",
  retry: "再試行",
  cancel: "検索の起動をキャンセル",
} satisfies Readonly<Record<SearchEntryMessageKey, string>>
