import type { NoticesMessageKey } from '../notices'

export default {
  region: "通知",
  showCount: "{count}件の通知を表示",
  dismiss: "通知を閉じる：{message}",
} satisfies Readonly<Record<NoticesMessageKey, string>>
