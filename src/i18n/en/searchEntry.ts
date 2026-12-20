import type { SearchEntryMessageKey } from '../searchEntry'

export default {
  preparation: "Search status",
  title: "Studio search",
  retryFailed: "Search still couldn’t load. Check your connection and reload the app.",
  loadFailed: "Search couldn’t load. Try again.",
  loading: "Opening search…",
  reloadApp: "Reload app",
  retry: "Try again",
  cancel: "Cancel opening search",
} satisfies Readonly<Record<SearchEntryMessageKey, string>>
