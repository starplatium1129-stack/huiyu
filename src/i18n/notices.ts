import { createLocaleBook } from './runtime'

const messages = {
  region: "提示",
  showCount: "查看 {count} 条提示",
  dismiss: "关闭提示：{message}",
  copied: "已复制到剪贴板",
  manualCopy: "复制未完成，请选中内容后按 Ctrl/Cmd+C 手动复制",
  diagnosticsSaved: "脱敏诊断包已保存",
  diagnosticsFailed: "诊断包未保存，请检查保存位置后重试",
  zoomNotSaved: "缩放未保存，请重试。",
} as const

export type NoticesMessageKey = keyof typeof messages
export const noticesText = createLocaleBook('notices', messages, {
  en: () => import('./en/notices'),
  ja: () => import('./ja/notices'),
})
