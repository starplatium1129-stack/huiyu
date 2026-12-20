import type { ShotVideoLabelsMessageKey } from '../shotVideoLabels'

export default {
  modeFirstLast: "開始・終了フレーム",
  modeFirst: "開始フレームのみ",
  modeDialogue: "キャラクターの会話",
  cameraFixed: "固定",
  cameraPush: "ドリーイン",
  cameraPull: "ドリーアウト",
  cameraPan: "パン",
  cameraTrack: "移動",
  motionLow: "弱め",
  motionMedium: "標準",
  motionHigh: "強め",
  qualityFast: "高速",
  qualityStandard: "標準",
  qualityQuality: "画質優先",
  statusQueued: "待機中",
  statusRunning: "生成中",
  statusSucceeded: "完了",
  statusFailed: "失敗",
  statusCancelled: "キャンセル済み",
  statusInterrupted: "中断",
} satisfies Readonly<Record<ShotVideoLabelsMessageKey, string>>
