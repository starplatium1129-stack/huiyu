import { createLocaleBook } from './runtime'

const messages = {
  listening: "正在聆听",
  expandFullReply: "展开完整回复",
  expand: "展开",
  collapseBubble: "收起回复气泡",
} as const

export type CompanionFloatMessageKey = keyof typeof messages
export const companionFloatText = createLocaleBook('companionFloat', messages, {
  en: () => import('./en/companionFloat'),
  ja: () => import('./ja/companionFloat'),
})
