import type { SDQueueJob } from '@/types/sdQueue'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { SD_PENDING_QUEUE_KEY, SD_QUEUE_SNAPSHOT_KEY } from '@/utils/storageKeys'
import { profileDraftStorage, profileLocalStorage as localStorage, profileRuntimeActive, writeProfileDraft } from '@/platform/web/profileStorage'

function assertQueueAuthority() {
  if (!profileRuntimeActive()) throw new Error(tStorageRuntime('queueNotConnected'))
}

function decodePendingSdQueue(raw: string | null): SDQueueJob[] {
  if (!raw) return []
  const value = JSON.parse(raw)
  if (value?.version !== 1 || !Array.isArray(value.jobs) || value.jobs.some((job: SDQueueJob) =>
    !job || typeof job.id !== 'string' || typeof job.prompt !== 'string'
    || (job.attempt && (typeof job.attempt.key !== 'string' || !job.attempt.key || typeof job.attempt.submitted !== 'boolean')))) {
    throw new Error(tStorageRuntime('queueUnreadable'))
  }
  return value.jobs
}

export function createPendingSdQueueStorage() {
  let observed: string | null = null
  return {
    read() { assertQueueAuthority(); observed = profileDraftStorage.getItem(SD_PENDING_QUEUE_KEY); return decodePendingSdQueue(observed) },
    async persist(jobs: readonly SDQueueJob[]) {
      assertQueueAuthority()
      // A profile refresh may advance its shared revision independently of this
      // page. Do not borrow that revision to overwrite a changed queue body.
      if (profileDraftStorage.getItem(SD_PENDING_QUEUE_KEY) !== observed) throw new Error(tStorageRuntime('queueUpdated'))
      const next = JSON.stringify({ version: 1, jobs })
      const receipt = writeProfileDraft(SD_PENDING_QUEUE_KEY, next)
      observed = next
      await receipt.confirm()
    },
  }
}

export function readWebQueue(): SDQueueJob[] {
  try {
    const raw = localStorage.getItem(SD_QUEUE_SNAPSHOT_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((job): job is SDQueueJob =>
      Boolean(job) && typeof job === 'object' && typeof (job as SDQueueJob).id === 'string')
  } catch { return [] }
}

export function saveWebQueue(jobs: readonly SDQueueJob[]) {
  try {
    if (!jobs.length) { localStorage.removeItem(SD_QUEUE_SNAPSHOT_KEY); return }
    localStorage.setItem(SD_QUEUE_SNAPSHOT_KEY, JSON.stringify(jobs))
  } catch { /* 快照写失败不阻断出图主链路 */ }
}
