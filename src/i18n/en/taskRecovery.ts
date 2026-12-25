import type { TaskRecoveryMessageKey } from '../taskRecovery'

export default {
  videoReview: "Video status out of sync. Refresh in the studio.",
  videoFinished: "Video complete. View it in the studio.",
  videoSynced: "Video task status is up to date.",
  batchReview: "Storyboard status out of sync. Refresh in the studio.",
  batchProgress: "Shots completed: {done} / {total}. Failed: {failed}.",
  partial: "Some task statuses could not load. Click refresh.",
  historyFailed: "Couldn’t load task records. Try again.",
  openFailed: "Couldn’t open Task Center. Try again.",
  storeFailed: "Task summaries haven’t been saved. Current tasks are still running.",
  readFailed: "Couldn’t load earlier task summaries. Try again.",
} satisfies Readonly<Record<TaskRecoveryMessageKey, string>>
