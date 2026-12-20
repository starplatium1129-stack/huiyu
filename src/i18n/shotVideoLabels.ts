import { createLocaleBook } from './runtime'

const messages = {
  modeFirstLast: "首尾帧",
  modeFirst: "仅首帧",
  modeDialogue: "角色对白",
  cameraFixed: "固定",
  cameraPush: "推近",
  cameraPull: "拉远",
  cameraPan: "摇镜",
  cameraTrack: "移动",
  motionLow: "轻微",
  motionMedium: "适中",
  motionHigh: "明显",
  qualityFast: "快速",
  qualityStandard: "标准",
  qualityQuality: "画质优先",
  statusQueued: "排队中",
  statusRunning: "生成中",
  statusSucceeded: "已完成",
  statusFailed: "失败",
  statusCancelled: "已取消",
  statusInterrupted: "已中断",
} as const

export type ShotVideoLabelsMessageKey = keyof typeof messages
export const shotVideoLabelsText = createLocaleBook('shotVideoLabels', messages, {
  en: () => import('./en/shotVideoLabels'),
  ja: () => import('./ja/shotVideoLabels'),
})
