import { createLocaleBook } from './runtime'

const messages = {
  title: "运行日志",
  actions: "日志操作",
  exportHelp: "导出运行状态与系统版本诊断包",
  preparing: "整理中…",
  export: "导出诊断包",
  reading: "读取中…",
  readAgain: "重新读取",
  clearView: "清空显示",
  output: "运行日志输出",
  empty: "暂无日志",
  unread: "待读取日志",
} as const

export type ControlLogsPanelMessageKey = keyof typeof messages
export const controlLogsPanelText = createLocaleBook('controlLogsPanel', messages, {
  en: () => import('./en/controlLogsPanel'),
  ja: () => import('./ja/controlLogsPanel'),
})
