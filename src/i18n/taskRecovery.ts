import { createLocaleBook } from './runtime'

const messages = {
  videoReview: "原视频接收或结果状态尚未确认，请返回工作台核对；不会重新生成。",
  videoFinished: "视频已完成，可返回工作台查看。",
  videoSynced: "已同步视频任务状态。",
  batchReview: "原分镜接收或结果状态尚未确认，请返回工作台核对；不会重新生成。",
  batchProgress: "{done} / {total} 镜完成，{failed} 镜失败",
  partial: "部分任务状态暂时无法查询，请重试；不会自动重新提交任务。",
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
