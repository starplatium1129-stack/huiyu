import type { ControlLogsPanelMessageKey } from '../controlLogsPanel'

export default {
  title: "Runtime log",
  actions: "Log actions",
  exportHelp: "Export a diagnostic bundle with runtime status and system versions",
  preparing: "Preparing…",
  export: "Export diagnostics",
  reading: "Reading…",
  readAgain: "Reload",
  clearView: "Clear display",
  output: "Runtime log output",
  empty: "No log entries",
  unread: "Waiting to read logs",
} satisfies Readonly<Record<ControlLogsPanelMessageKey, string>>
