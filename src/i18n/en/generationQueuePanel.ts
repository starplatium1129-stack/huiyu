import type { GenerationQueuePanelMessageKey } from '../generationQueuePanel'

export default {
  legacySdHeader: "Legacy SD tasks · {headerText}",
  verifyOriginalTask: "Verify original task",
  pause: "Pause",
  clearWaiting: "Clear waiting",
  verifying: "Checking",
  jobMeta: "{size} · seed {seed}",
  progressAriaKnown: "Current task generation progress",
  progressAriaRunning: "Current task generation in progress",
  inProgress: "In progress",
  removeFromQueue: "Remove from queue",
  confirmClearWaiting: "Remove {length} waiting tasks?",
  randomSeed: "Random",
  pausedSuffix: " (paused)",
  runningSummary: "{current} of {batchTotal}{pausedSuffix}",
  idleSummary: "Completed {done} · Waiting {length}{pausedSuffix}",
} satisfies Readonly<Record<GenerationQueuePanelMessageKey, string>>
