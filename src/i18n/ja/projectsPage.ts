import type { ProjectsPageMessageKey } from '../projectsPage'

export default {
  title: "制作プロジェクト",
  shotCount: "{title}・{length} ショット",
  films: "ショート動画",
  importHelp: "プロジェクトを選び、絵コンテのタイムラインで「以前の絵コンテ下書きを読み込む」を選択してください。",
  current: "現在のプロジェクト",
  newProject: "制作プロジェクトを新規作成",
  name: "新しいプロジェクト名",
  nameHint: "例：雨上がりの駅",
  create: "プロジェクトを作成",
  created: "「{created}」を作成しました。このショットの編集後、「現在のプロジェクト」で切り替えられます。",
  reload: "プロジェクトを再読み込み",
  loading: "制作プロジェクトを読み込み中…",
  emptyTitle: "最初の絵コンテプロジェクトを始めましょう",
  emptyHint: "プロジェクトを作成すると、キャラクター設定、参考素材、開始・終了キーフレーム、動画のショットをまとめて管理できます。",
  workbench: "ショット作業台",
  keyframes: "キーフレーム工房",
  storyboard: "絵コンテ動画",
  retry: "読み込めませんでした。もう一度お試しください。",
  notFound: "選択したプロジェクトはこのライブラリにありません",
  assetsNotReady: "素材ライブラリを準備中です",
} satisfies Readonly<Record<ProjectsPageMessageKey, string>>
