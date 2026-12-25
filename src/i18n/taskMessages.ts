import { createLocaleBook } from './runtime'

const messages = {
  discarded: "结果已移出收件箱，已入册作品保留。",
  providerChanged: "引擎配置已变更，恢复原配置并重启后可刷新状态。",
  nativeUnknown: "后台进程状态未同步，请稍后刷新；如仍无响应可重启电脑。",
  nativeRetry: "重启导致处理中断，刷新后可用原图和参数重试。",
  nativeRestart: "重启导致处理中断，请返回入口重新发起。",
  partialManga: "重启前仅保存了部分结果，其余请重新生成。",
  resumeUnsafe: "原素材或环境已变化，请返回入口重新发起。",
  collectionPending: "生成已完成，点击重试即可保存结果。",
  lineMissing: "请在控制室准备 MangaLine ONNX 线稿与运行库。",
  rewriteMissing: "请在控制室准备 QWEN-Manga Turbo INT8 和 sd.cpp 原生核心。",
  rewriteUnsupported: "请在漫画编辑器改选 QWEN-Manga Turbo INT8 后重新提交。",
  mangaFailed: "漫画或线稿任务未完成，请查看任务详情后重试。",
  mangaFailedCode: "漫画或线稿任务未完成（{code}），请查看任务详情后重试。",
  webuiSaved: "已解除 WebUI 占用，已保存的结果可继续查看。",
  webuiUnknown: "已解除 WebUI 占用，可发起新任务。",
  continueShots: "已完成镜头已同步，点击继续生成剩余分镜。",
  unknown: "任务状态暂未同步，请点击刷新查看。",
  interrupted: "任务已暂停，确认后可继续。",
  cancelling: "正在停止任务…",
  saved: "结果已入册。",
  inbox: "结果已保存在收件箱，尚未入册。",
  unavailable: "生成已结束，结果暂时无法取回，请稍后刷新。",
  failed: "任务未完成，请检查生成环境后重新发起。",
  queued: "任务已接收。",
  submitting: "正在提交生成。",
  running: "正在生成，可切换页面。",
  succeeded: "正在收取结果。",
  cancelled: "任务已取消。",
} as const

export type TaskMessagesMessageKey = keyof typeof messages
export const taskMessagesText = createLocaleBook('taskMessages', messages, {
  en: () => import('./en/taskMessages'),
  ja: () => import('./ja/taskMessages'),
})

// Never persist translated display text in a task record or diagnostic.
export const sourceTaskMessagesText = (key: TaskMessagesMessageKey, values?: Readonly<Record<string, string | number>>): string =>
  values ? messages[key].replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? String(values[name]) : match) : messages[key]
