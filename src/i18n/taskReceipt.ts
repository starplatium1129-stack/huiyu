import { createLocaleBook } from './runtime'

const messages = {
  label: "对话绘图回执",
  receipt: "对话绘图 · {status}",
  received: "已接收",
  pending: "提交待确认",
  checking: "查询中…",
  check: "查询接收状态",
  cancelling: "正在取消…",
  cancel: "取消这次提交",
  checkNote: "查询仅核对原请求，不会重复生成。",
  mismatch: "图片回执与原任务不符，请回到原连接核对。",
  changed: "原图片请求或工作区已变化，请重新核对。",
  ended: "原图片请求已结束，可以开始新的绘图。",
  notFound: "暂未查到接收记录。可稍后再查，或取消这次提交；不会重复生成。",
  originalImage: "已找到原图，请回到原角色对话继续取图。",
  stopUnconfirmed: "停止尚未确认，已保留原请求。",
  originalTask: "已找到原任务，请回到原角色对话继续查看。",
  checkFailed: "核对尚未完成，请稍后重试。",
} as const

export type TaskReceiptMessageKey = keyof typeof messages
export const taskReceiptText = createLocaleBook('taskReceipt', messages, {
  en: () => import('./en/taskReceipt'),
  ja: () => import('./ja/taskReceipt'),
})

export const sourceTaskReceiptText = (key: TaskReceiptMessageKey): string => messages[key]
