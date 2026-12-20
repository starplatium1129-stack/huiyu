import { createLocaleBook } from './runtime'

const messages = {
  variants: "表情差分 ({spriteCount}/6)",
  generate: "生成表情差分",
  neutral: "常态",
  happy: "开心",
  gentle: "温柔",
  shy: "害羞",
  serious: "认真",
  sad: "难过",
} as const

export type ChatRoomPortraitMessageKey = keyof typeof messages
export const chatRoomPortraitText = createLocaleBook('chatRoomPortrait', messages, {
  en: () => import('./en/chatRoomPortrait'),
  ja: () => import('./ja/chatRoomPortrait'),
})
