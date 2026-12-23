import type { DrawingFeedbackMessageKey } from '../drawingFeedback.ts'

export default {
  stageQueued: "待機中…",
  stagePreparing: "描画を準備中…",
  stageLoading: "モデルを読み込み中…",
  stageEncoding: "プロンプトを解析中…",
  stageSampling: "描画中…",
  stageDecoding: "高精細画像をデコード中…",
  stageSaving: "作品を保存中…",
  stagePresenting: "画像を表示中…",
  stageCancelling: "キャンセル中…",
} as const satisfies Readonly<Record<DrawingFeedbackMessageKey, string>>
