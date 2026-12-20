import type { KeyframeJobsMessageKey } from '../keyframeJobs'

export default {
  failed: "Operation did not finish. Try again.",
  finishBatch: "Finish or cancel this batch before changing reference images.",
  refLimit: "This model supports up to {limit} reference images.",
  preparing: "Preparing clean portrait",
  candidate: "Candidate {value}/{count}",
  reconnecting: "Reconnecting to original task",
  prepareRefs: "Preparing references",
  refMissing: "One reference image is no longer readable",
  portraitMissing: "Prepared portrait not found. Cancel remaining candidates, then retry.",
  portraitReady: "Clean portrait ready.",
  portraitSaved: "Clean portrait saved. Remaining candidates were canceled.",
  partial: "Successful candidates were added to the library. Unfinished: {incomplete}.",
  collected: "Candidates added to the asset library.",
  selectInputs: "Select a ready model and reference image, then enter an editing instruction.",
  duplicate: "References include the same original more than once. Remove duplicates.",
  unsupported: "This model does not support the current image size or reference count. Adjust them before generating.",
  steps: "This model does not support this sampling step count",
  variationLimit: "Use up to four variation instructions per batch and 4000 characters per combined instruction.",
  cancelled: "Unfinished candidates canceled. Results already in the library were kept.",
} satisfies Readonly<Record<KeyframeJobsMessageKey, string>>
