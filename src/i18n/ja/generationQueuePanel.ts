import type { GenerationQueuePanelMessageKey } from '../generationQueuePanel'

export default {
  legacySdHeader: "旧 SD タスク · {headerText}",
  verifyOriginalTask: "元のタスクを確認",
  pause: "一時停止",
  clearWaiting: "待機をクリア",
  verifying: "確認中",
  jobMeta: "{size} · シード {seed}",
  progressAriaKnown: "現在のタスクの生成進捗",
  progressAriaRunning: "現在のタスクを生成中",
  inProgress: "進行中",
  removeFromQueue: "キューから削除",
  confirmClearWaiting: "待機中のタスク {length} 件をキューから削除しますか？",
  randomSeed: "ランダム",
  pausedSuffix: "（一時停止中）",
  runningSummary: "{current} / 全 {batchTotal} 件{pausedSuffix}",
  idleSummary: "完了 {done} · 待機 {length} 枚{pausedSuffix}",
} satisfies Readonly<Record<GenerationQueuePanelMessageKey, string>>
