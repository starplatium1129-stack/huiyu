import type { ShotVideoLabelsMessageKey } from '../shotVideoLabels'

export default {
  modeFirstLast: "First and last frames",
  modeFirst: "First frame only",
  modeDialogue: "Character dialogue",
  cameraFixed: "Fixed",
  cameraPush: "Push in",
  cameraPull: "Pull back",
  cameraPan: "Pan",
  cameraTrack: "Tracking",
  motionLow: "Subtle",
  motionMedium: "Moderate",
  motionHigh: "Strong",
  qualityFast: "Fast",
  qualityStandard: "Standard",
  qualityQuality: "Quality first",
  statusQueued: "Queued",
  statusRunning: "Generating",
  statusSucceeded: "Completed",
  statusFailed: "Failed",
  statusCancelled: "Canceled",
  statusInterrupted: "Interrupted",
} satisfies Readonly<Record<ShotVideoLabelsMessageKey, string>>
