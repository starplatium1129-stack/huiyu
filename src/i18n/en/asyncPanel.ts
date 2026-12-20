import type { AsyncPanelMessageKey } from '../asyncPanel'

export default {
  panelOpening: "Opening {name}…",
  panelLoadFailed: "Couldn’t load {name}. Try again.",
  panelReload: "Still couldn’t load {name}. Check your connection and reload the app.",
  reloadApp: "Reload app",
  retry: "Try again",
} satisfies Readonly<Record<AsyncPanelMessageKey, string>>
