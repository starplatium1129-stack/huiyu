import { createLocaleBook } from './runtime'

const messages = {
  unavailable: "分镜视频暂时无法读取。",
  journalUnreadable: "上次提交的批次记录无法读取，请查看项目生成历史。",
  generated: "「{value}」已生成，视频已存入素材库。",
  finished: "{length} 个镜头任务已结束，可在生成历史中查看。",
  exported: "整片导出已完成，可以播放或保存视频文件。",
  exportEnded: "整片导出已结束，可查看导出记录。",
  exportOffline: "当前工作区未连接整片导出。",
  noReceipt: "提交状态暂未返回，请稍后刷新。",
  exportSent: "已提交 {length} 个镜头的整片导出。",
  submitted: "已提交 {length} 个镜头。",
  canVerify: "{value} 可刷新状态或重试原批次。",
  verifyPrevious: "请先刷新上次提交的批次状态。",
  checkInputs: "请检查所选镜头、版本与设置。",
  otherWindow: "另一窗口已更改待提交的批次，请查看项目历史。",
  found: "已找到原批次。",
  cancelled: "这条镜头任务已取消。",
  cancelRequested: "已请求取消，正在更新镜头状态。",
  paused: "本机队列已暂停接续任务，正在执行的镜头会继续生成。",
  resumed: "本机队列已继续。",
  replaced: "已替换「{title}」在时间线上的成片。",
  cancelExport: "已请求取消这次整片导出。",
} as const

export type VideoBoardFeedbackMessageKey = keyof typeof messages
export const videoBoardFeedbackText = createLocaleBook('videoBoardFeedback', messages, {
  en: () => import('./en/videoBoardFeedback'),
  ja: () => import('./ja/videoBoardFeedback'),
})
