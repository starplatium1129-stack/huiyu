import type { DrawingDraftStatusMessageKey } from '../drawingDraftStatus'

export default {
  savingDraft: "Saving draft…",
  savedDraft: "Draft saved. Reopen it to continue.",
  failedDraft: "Draft not saved: {reason}",
  pendingDraft: "Draft waiting to save…",
  restoredDraft: "Previous draft restored.",
  savedRecovery: "Current edit saved; the previous draft is kept in recovery.",
  pendingRecovery: "The previous draft is preserved. The current edit has not been autosaved.",
  reopenWorkspace: "Reopen this page to connect to the current workspace.",
  prepareSelected: "Set up the selected {model} model first.",
  inputNotRestored: "The original task inputs were not restored. Reload them, or remove them to generate from text.",
  enterPrompt: "Enter an image description or editing instruction.",
  enableResize: "Enable resizing for copies of the input images.",
  pendingReceipt: "Receipt is unconfirmed. Check the original operation or request cancellation.",
} satisfies Readonly<Record<DrawingDraftStatusMessageKey, string>>
