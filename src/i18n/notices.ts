import { createLocaleBook } from './runtime'

const messages = {
  region: "提示",
  showCount: "查看 {count} 条提示",
  dismiss: "关闭提示：{message}",
} as const

export type NoticesMessageKey = keyof typeof messages
export const noticesText = createLocaleBook('notices', messages, {
  en: () => import('./en/notices'),
  ja: () => import('./ja/notices'),
})
