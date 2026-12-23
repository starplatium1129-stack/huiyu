import type { CompanionToolExecMessageKey } from '../companionToolExec.ts'

export default {
  localToolPermReadFailed: "Could not read local tool permissions. Tools remain off.",
  localConnChangedToolsOff: "Local connection changed. Tools remain off.",
  toolPermUnavailable: "Tool permissions unavailable",
  toolPermNotSaved: "Tool permissions not saved",
  enableRoomToolsAndScreenCapture: "Go to Character room → Chat settings → More options and enable \"Room tools\" and \"Screen capture\". Each capture still requires confirmation.",
  roomToolPermThisClosed: "This room tool permission is turned off.",
  screenDestinationUnknown: "Could not verify which API would receive the screenshot. Capture stopped.",
  allowScreenCaptureTitle: "Allow screen capture?",
  allowScreenCaptureMessage: "Send to {destination}\nCaptures the primary display once. Hide any private content first.",
  captureAndSend: "Capture & send",
  decline: "Decline",
  userDeclinedScreenCapture: "User declined this screen capture. Do not ask again.",
  screenCapturePermClosed: "Screen capture permission is off.",
  localToolInvalidResponse: "Local tool returned an invalid response.",
  toolPermClosedNotSentApi: "Tool permission is off. Output will not be sent to the API.",
  localToolNoDetails: "Local tool returned no details.",
} as const satisfies Readonly<Record<CompanionToolExecMessageKey, string>>
