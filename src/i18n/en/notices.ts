import type { NoticesMessageKey } from '../notices'

export default {
  region: "Notifications",
  showCount: "View notifications ({count})",
  dismiss: "Dismiss notification: {message}",
} satisfies Readonly<Record<NoticesMessageKey, string>>
