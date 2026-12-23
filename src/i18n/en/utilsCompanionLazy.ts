import type { UtilsCompanionLazyMessageKey } from '../utilsCompanionLazy.ts'

export default {
  screenNotCapturedRetry: "Could not capture the screen. Please try again.",
  screenImageInvalidRetry: "Did not receive a valid screen image. Please try again.",
  screenImageUnreadableRetry: "Could not read the screenshot. Please capture again.",
  browserNoScreenShare: "This browser does not support screen sharing. Use the desktop app or a supported browser.",
  noScreenFrameAcquired: "Could not acquire a screen frame.",
  screenUnavailableRestore: "Screen is unavailable. Restore the shared window and try again.",
  screenReadFailedRetry: "Could not read the screen frame. Please try again.",
  sendFrameConfirmTitle: "Send this frame?",
  sendFrameConfirmMessage: "Sharing stopped. Only this captured frame will be sent to {origin} for recognition; it may contain private info.",
  sendFrameConfirmBtn: "Send frame",
  sendFrameCancelBtn: "Don't send",
  clipboardImageReadFailed: "Could not read the image. Copy it again and retry.",
  localCompanionsHttpError: "Local character directory HTTP {status}",
  localCompanionsInvalidFormat: "Invalid local character directory format",
  museConnTailscale: "Use HUIYU's Tailscale address and port",
  museConnRemoteToken: "Reuse HUIYU's remote drawing address and X-Token",
  museInstHeader: "{connection} to run a standalone HUIYU desktop inbox polling loop.",
  museInstStep1: "1. Continuously GET {inbox}?wait=25 (HTTP timeout ≥40s). Reconnect immediately on empty inbox (or wait 2s if inboxWaitSeconds is missing), and back off per Retry-After on errors.",
  museInstStep2: "2. Reply according to conversationId, character persona, and messages, then POST {\"requestKey\":\"<key>\",\"text\":\"<reply>\"} to {reply} before expiresAt.",
  museInstStep3: "3. When the user requests images and drawingAllowed is true, include a drawing object (using remote batch ids or items, omitting requestKey). Text replies first and HUIYU renders the batch in chat. Reply once per requestKey and reuse the same key and payload on retries.",
} as const satisfies Readonly<Record<UtilsCompanionLazyMessageKey, string>>
