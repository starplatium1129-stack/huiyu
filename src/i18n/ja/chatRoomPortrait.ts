import type { ChatRoomPortraitMessageKey } from '../chatRoomPortrait'

export default {
  variants: "表情差分（{spriteCount}/6）",
  generate: "表情差分を生成",
  neutral: "通常",
  happy: "喜び",
  gentle: "穏やか",
  shy: "照れ",
  serious: "真剣",
  sad: "悲しみ",
} satisfies Readonly<Record<ChatRoomPortraitMessageKey, string>>
