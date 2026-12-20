import { createLocaleBook } from './runtime'

const messages = {
  title: "本机生成队列",
  refresh: "刷新",
  waitingGpu: "正在等待显卡",
  processing: "正在处理",
  warming: "预热中",
  idle: "空闲",
  next: "预计下一项",
  waiting: "等待中",
  longest: "最久 ",
  count: "{waiting} 项{value}",
  resident: "已驻留模型",
  none: "无",
  lastQueue: "最近一次排队",
  lastRun: "上一次执行",
  reading: "正在读取队列…",
  unavailable: "暂时无法读取本机队列，请检查服务连接。",
  checkingRelease: "等待确认上一个任务已释放显卡。",
  comfy: "ComfyUI 正在使用显卡",
  warmingModel: "模型正在预热",
  waitingPrevious: "正在等待上一个任务释放显卡",
  longWait: "，已等待至少 1 分钟。请在任务中心核对进度，避免重复提交。",
  afterRelease: "，释放后开始执行。",
  comfyRelease: "ComfyUI 正在使用显卡，释放后可接续本机任务。",
  paused: "队列已暂停，正在执行的任务会继续。",
  policy: "本机图片与视频共用一个执行位置。优先处理手动任务，等待过久的任务会提前。",
  subSecond: "不足 1 秒",
  seconds: " 秒",
  minutes: " 分 ",
} as const

export type GpuQueueStatusMessageKey = keyof typeof messages
export const gpuQueueStatusText = createLocaleBook('gpuQueueStatus', messages, {
  en: () => import('./en/gpuQueueStatus'),
  ja: () => import('./ja/gpuQueueStatus'),
})
