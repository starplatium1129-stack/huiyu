import type { TaskRecoveryMessageKey } from '../taskRecovery'

export default {
  videoReview: "The video receipt or result is unconfirmed. Check it in the studio; it won’t be generated again.",
  videoFinished: "Video complete. View it in the studio.",
  videoSynced: "Video task status is up to date.",
  batchReview: "The storyboard receipt or results are unconfirmed. Check them in the studio; shots won’t be generated again.",
  batchProgress: "Shots completed: {done} / {total}. Failed: {failed}.",
  partial: "Some task statuses couldn’t be checked. Try again; tasks won’t be resubmitted automatically.",
  historyFailed: "Couldn’t load task records. Try again.",
  openFailed: "Couldn’t open Task Center. Try again.",
  storeFailed: "Task summaries haven’t been saved. Current tasks are still running.",
  readFailed: "Couldn’t load earlier task summaries. Try again.",
} satisfies Readonly<Record<TaskRecoveryMessageKey, string>>
