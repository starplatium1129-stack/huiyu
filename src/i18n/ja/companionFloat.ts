import type { CompanionFloatMessageKey } from '../companionFloat'

export default {
  listening: "聞き取り中",
  expandFullReply: "返信の全文を表示",
  expand: "展開",
  collapseBubble: "返信の吹き出しを閉じる",
} satisfies Readonly<Record<CompanionFloatMessageKey, string>>
