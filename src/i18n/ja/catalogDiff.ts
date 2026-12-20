import type { CatalogDiffMessageKey } from '../catalogDiff'

export default {
  title: "変更のプレビュー",
  result: "プロンプト元の項目を {checkedFields} 件確認しました。コンパイル結果と実際の画像は別途確認が必要です。",
  pending: "整理待ちの内容",
  added: "新規追加",
  archived: "アーカイブ予定",
  edited: "編集済み",
  review: "要確認・{field}：{message}",
  before: "変更前",
  empty: "未入力",
  after: "変更後",
  reordered: "表示位置が変更されました。",
  full: "変更内容をすべて表示",
  identity: "アーカイブ済みIDとして登録",
  keep: "アーカイブ済みのIDを保持し、新規のコンテンツで再利用しないようにします。",
  yes: "はい",
  no: "いいえ",
} satisfies Readonly<Record<CatalogDiffMessageKey, string>>
