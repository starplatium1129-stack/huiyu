import type { CatalogDocumentMessageKey } from '../catalogDocument'

export default {
  search: "タグを検索",
  searchHint: "タグを検索…",
  updateHint: "用語の名前を変更または削除すると、関連するストーリーも更新されます。保存前に変更を確認できます。",
  retired: "旧用語 {retiredCount} 件はアーカイブ済みです。既存のストーリーの参照を保持し、一覧には使用中の用語だけを表示します。",
  weight: "ウェイト",
  delete: "タグを削除",
  add: "タグを追加",
  pages: "タグのページ",
  idHint: "1行に1つのストーリーIDを表示順に入力してください。",
  conflicts: "重複語や別名の割り当ては詳細項目で管理します。用語の変更と併せてプレビュー・保存できます。新しい競合は割り当て先を選択してください。",
  readonly: "この資料は専用の手順で管理されます。ここでは内容を確認できます。",
  keywords: "描画キーワード",
  name: "表示名",
  category: "カテゴリ",
  core: "キャラクターの主要シーン",
  signature: "代表シーン",
  featured: "注目のシーン",
  review: "レビュー待ちのシーン",
} satisfies Readonly<Record<CatalogDocumentMessageKey, string>>
