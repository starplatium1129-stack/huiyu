import type { TaskReceiptMessageKey } from '../taskReceipt'

export default {
  label: "Chat image receipt",
  receipt: "Chat image · {status}",
  received: "Received",
  pending: "Submission unconfirmed",
  checking: "Checking…",
  check: "Check receipt",
  cancelling: "Cancelling…",
  cancel: "Cancel submission",
  checkNote: "Checking the original request won’t generate the image again.",
  mismatch: "The image receipt doesn’t match the original task. Reopen its connection and check again.",
  changed: "The original image request or workspace changed. Check again.",
  ended: "The original image request ended. You can start a new drawing.",
  notFound: "No receipt found yet. Check later or cancel this submission; the image won’t be generated again.",
  originalImage: "Original image found. Return to the character chat to retrieve it.",
  stopUnconfirmed: "Stop hasn’t been confirmed. The original request is kept.",
  originalTask: "Original task found. Continue in the character chat where it started.",
  checkFailed: "The check didn’t finish. Try again in a moment.",
} satisfies Readonly<Record<TaskReceiptMessageKey, string>>
