import { createLocaleBook } from './runtime'

const messages = {
  discarded: "结果已移出收件箱，已入册作品保留。",
  providerChanged: "推理服务或配置已更改，原任务已保留。请恢复原来的服务和配置，重启绘遇后重新核对。",
  nativeUnknown: "尚未确认原生进程退出，请稍后重新核对。如仍无法确认，请重启电脑后尽快重新核对。确认退出前会保留原任务，不会自动重发。",
  nativeRetry: "原生处理因重启中断，未自动重跑。核对结束后可用已保存的原图和参数重试。待主力机验证。",
  nativeRestart: "原生处理因重启中断，未自动重跑。请返回入口重新发起；适配待主力机验证。",
  partialManga: "重启前仅保存了部分结果；已保存图片仍可查看、导出或入册，其余未恢复。待主力机验证。",
  resumeUnsafe: "恢复条件不足，原输入或运行环境不可用。请返回入口重新发起，或取消原任务。",
  collectionPending: "处理已结束，结果保存等待重试；会继续收取同一结果，不会重新运行模型。",
  lineMissing: "请在控制室准备 MangaLine ONNX 线稿与运行库。",
  rewriteMissing: "请在控制室准备 QWEN-Manga Turbo INT8 和 sd.cpp 原生核心。",
  rewriteUnsupported: "请在漫画编辑器改选 QWEN-Manga Turbo INT8 后重新提交。",
  mangaFailed: "漫画或线稿任务未完成，请核对任务详情后重试。",
  mangaFailedCode: "漫画或线稿任务未完成（{code}），请核对任务详情后重试。",
  webuiSaved: "你已确认 WebUI 已停止或重启，任务占用已解除。已保存结果仍可查看和入册。",
  webuiUnknown: "你已确认 WebUI 已停止或重启，任务占用已解除。原任务已保留，未取回的结果仍未确认。",
  continueShots: "已发镜头已核对，等待你继续剩余分镜。",
  unknown: "状态尚未确认，已保留任务和输出。可重新核对，不会自动重发。",
  interrupted: "尚未提交，等待你确认继续。",
  cancelling: "取消意图已记录，正在等待上游结束。",
  saved: "结果已入册。",
  inbox: "结果已保存在收件箱，尚未入册。",
  unavailable: "生成已经结束，结果暂时无法取回，可重新核对。",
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
