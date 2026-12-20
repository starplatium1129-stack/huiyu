import type { NoticesMessageKey } from '../notices'

export default {
  region: "Notifications",
  showCount: "View notifications ({count})",
  dismiss: "Dismiss notification: {message}",
  copied: "Copied to clipboard.",
  manualCopy: "Could not copy. Select the content and press Ctrl/Cmd+C to copy it manually.",
  diagnosticsSaved: "Redacted diagnostics package saved.",
  diagnosticsFailed: "Diagnostics package not saved. Check the save location and try again.",
  zoomNotSaved: "Zoom was not saved. Try again.",
} satisfies Readonly<Record<NoticesMessageKey, string>>
