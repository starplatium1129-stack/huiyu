import type { ChatRoomPortraitMessageKey } from '../chatRoomPortrait'

export default {
  variants: "Expression portraits ({spriteCount}/6)",
  generate: "Generate expression portraits",
  neutral: "Neutral",
  happy: "Happy",
  gentle: "Gentle",
  shy: "Shy",
  serious: "Serious",
  sad: "Sad",
} satisfies Readonly<Record<ChatRoomPortraitMessageKey, string>>
