import type { DrawingDraftStatusMessageKey } from '../drawingDraftStatus'

export default {
  savingDraft: "Saving draft…",
  savedDraft: "Draft saved. Reopen it to continue.",
  failedDraft: "Draft not saved: {reason}",
  pendingDraft: "Draft waiting to save…",
  restoredDraft: "Previous draft restored.",
  savedRecovery: "Current edit saved; previous draft kept.",
  pendingRecovery: "Current edit has not been autosaved yet.",
  reopenWorkspace: "Reopen this page to connect to the current workspace.",
  prepareSelected: "Set up the selected {model} model first.",
  inputNotRestored: "The original task inputs were not restored. Reload them, or remove them to generate from text.",
  enterPrompt: "Enter an image description or editing instruction.",
  enableResize: "Enable resizing for copies of the input images.",
  pendingReceipt: "Task status unknown. Check progress or cancel.",
} satisfies Readonly<Record<DrawingDraftStatusMessageKey, string>>
