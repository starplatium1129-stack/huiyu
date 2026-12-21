import { createLocaleBook } from './runtime'

const messages = {
  legacySdHeader: "旧 SD 任务 · {headerText}",
  verifyOriginalTask: "核对原任务",
  pause: "暂停",
  clearWaiting: "清空等待",
  verifying: "核对中",
  jobMeta: "{size} · seed {seed}",
  progressAriaKnown: "当前任务生成进度",
  progressAriaRunning: "当前任务生成进行中",
  inProgress: "进行中",
  removeFromQueue: "移出队列",
  confirmClearWaiting: "移出 {length} 项等待任务？",
  randomSeed: "随机",
  pausedSuffix: "（已暂停）",
  runningSummary: "第 {current} / 共 {batchTotal}{pausedSuffix}",
  idleSummary: "已完成 {done} · 等待 {length} 张{pausedSuffix}",
} as const

export type GenerationQueuePanelMessageKey = keyof typeof messages
export const generationQueuePanelText = createLocaleBook('generationQueuePanel', messages, {
  en: () => import('./en/generationQueuePanel'),
  ja: () => import('./ja/generationQueuePanel'),
})
