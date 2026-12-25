import type { TaskRecoveryMessageKey } from '../taskRecovery'

export default {
  videoReview: "動画の状態が未同期です。スタジオで更新してください。",
  videoFinished: "動画が完成しました。スタジオで確認できます。",
  videoSynced: "動画タスクの状態を同期しました。",
  batchReview: "絵コンテの状態が未同期です。スタジオで更新してください。",
  batchProgress: "完了：{total}カット中{done}カット、失敗：{failed}カット",
  partial: "一部のタスク状態を読み込めませんでした。更新してください。",
  historyFailed: "タスク記録を読み込めませんでした。もう一度お試しください。",
  openFailed: "タスクセンターを開けませんでした。もう一度お試しください。",
  storeFailed: "タスク概要はまだ保存されていません。実行中のタスクは継続します。",
  readFailed: "以前のタスク概要を読み込めませんでした。もう一度お試しください。",
} satisfies Readonly<Record<TaskRecoveryMessageKey, string>>
