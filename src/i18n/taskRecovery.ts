import { createLocaleBook } from './runtime'

const messages = {
  videoReview: "视频状态暂未同步，请返回工作台刷新。",
  videoFinished: "视频已完成，可返回工作台查看。",
  videoSynced: "已同步视频任务状态。",
  batchReview: "分镜状态暂未同步，请返回工作台刷新。",
  batchProgress: "{done} / {total} 镜完成，{failed} 镜失败",
  partial: "部分任务状态读取失败，请点击刷新。",
  historyFailed: "任务记录读取失败，请重试。",
  openFailed: "任务中心暂时无法打开，请重试。",
  storeFailed: "任务摘要暂未保存；当前任务继续运行。",
  readFailed: "暂时无法读取之前的任务摘要，可重新尝试。",
} as const

export type TaskRecoveryMessageKey = keyof typeof messages
export const taskRecoveryText = createLocaleBook('taskRecovery', messages, {
  en: () => import('./en/taskRecovery'),
  ja: () => import('./ja/taskRecovery'),
})

// Never persist translated display text in a task record or diagnostic.
export const sourceTaskRecoveryText = (key: TaskRecoveryMessageKey, values?: Readonly<Record<string, string | number>>): string =>
  values ? messages[key].replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? String(values[name]) : match) : messages[key]
