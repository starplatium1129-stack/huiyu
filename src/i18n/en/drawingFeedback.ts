import type { DrawingFeedbackMessageKey } from '../drawingFeedback.ts'

export default {
  stageQueued: "Queued…",
  stagePreparing: "Preparing to draw…",
  stageLoading: "Loading model…",
  stageEncoding: "Understanding prompt…",
  stageSampling: "Drawing…",
  stageDecoding: "Decoding high-res image…",
  stageSaving: "Saving artwork…",
  stagePresenting: "Displaying image…",
  stageCancelling: "Cancelling…",
} as const satisfies Readonly<Record<DrawingFeedbackMessageKey, string>>
