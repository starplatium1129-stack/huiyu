import type { TaskRecoveryMessageKey } from '../taskRecovery'

export default {
  videoReview: "動画の受付または結果は未確認です。スタジオで確認してください。再生成はされません。",
  videoFinished: "動画が完成しました。スタジオで確認できます。",
  videoSynced: "動画タスクの状態を同期しました。",
  batchReview: "絵コンテの受付または結果は未確認です。スタジオで確認してください。再生成はされません。",
  batchProgress: "完了：{total}カット中{done}カット、失敗：{failed}カット",
  partial: "一部のタスクの状態を取得できませんでした。再度お試しください。自動再送信はされません。",
  historyFailed: "タスク記録を読み込めませんでした。もう一度お試しください。",
  openFailed: "タスクセンターを開けませんでした。もう一度お試しください。",
  storeFailed: "タスク概要はまだ保存されていません。実行中のタスクは継続します。",
  readFailed: "以前のタスク概要を読み込めませんでした。もう一度お試しください。",
} satisfies Readonly<Record<TaskRecoveryMessageKey, string>>
