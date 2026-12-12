import { computed, ref } from 'vue'
import { videoDraftCodec as codec } from '@/storage/videoDraftCodec'
import type { ProfileWriteReceipt } from '@/platform/web/profileWriteReceipt'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { createVideoDraftStorage, readVideoTaskHistory, removeVideoTaskHistory, clearImageHandoff } from '@/storage/videoDraftStorage'
import type { VideoCtxPayload, StagedScenarioAct, VideoDraftPayload, ShotsDraftPayload } from '@/types/videoDraft'
export type { VideoCtxPayload, StagedScenarioAct, VideoDraftPayload, ShotsDraftPayload, VideoReferenceImage, ShotSubmissionRecord, ShotsDraftShot } from '@/types/videoDraft'
import { defineStore } from 'pinia'
import {
  VIDEO_CONTEXT_KEY,
  VIDEO_DRAFT_KEY,
  VIDEO_SCENARIO_CONTEXT_KEY,
  VIDEO_SHOTS_BATCH_KEY,
  VIDEO_SHOTS_CONTEXT_KEY,
  VIDEO_SHOTS_DRAFT_KEY,
  VIDEO_TASK_KEY,
} from '@/utils/storageKeys'

/** 旧版只含 ID 的视频记录：仅作读取兼容，新提交走持久请求 journal。 */
interface VideoTaskRecord {
  jobId: string
  mode: string
  submittedAt: number
}

/** 旧版分镜 ID 读取兼容；不能由 404/410 推导出可以重复提交。 */
interface ShotsBatchRecord {
  batchId: string
  submittedAt: number
}

const IMAGE_CTX_KEY = VIDEO_CONTEXT_KEY
/** 分镜短片批量带入：绘图页逐张「加入分镜」累积，视频页分镜模式一次性消费。 */
const SHOTS_CTX_KEY = VIDEO_SHOTS_CONTEXT_KEY
/** 剧本模式分幕 → 分镜短片：无图纯文本载荷，视频页一次性消费。 */
const SCENARIO_CTX_KEY = VIDEO_SCENARIO_CONTEXT_KEY

function isVideoTaskRecord(value: unknown): value is VideoTaskRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<VideoTaskRecord>
  return typeof record.jobId === 'string' && record.jobId.length > 0
}

function isShotsBatchRecord(value: unknown): value is ShotsBatchRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<ShotsBatchRecord>
  return typeof record.batchId === 'string' && record.batchId.length > 0
}

export const useVideoStore = defineStore('videoStudio', () => {
  const drafts = createVideoDraftStorage()
  const videoReloadVersion = ref(0), shotsReloadVersion = ref(0)
  const draftReadIssue = computed(() => Object.values(drafts.issues.value).join('；'))
  const draftWriteIssue = computed(() => Object.values(drafts.writeErrors.value).join('；'))
  const draftIssue = computed(() => [draftReadIssue.value, draftWriteIssue.value].filter(Boolean).join('；'))
  // ── 状态（初始化时从 sessionStorage 水合，刷新不丢） ──
  const pendingImageCtx = ref<VideoCtxPayload | null>(drafts.read(IMAGE_CTX_KEY, codec.context))
  const pendingShotCtxs = ref<VideoCtxPayload[]>(drafts.read(SHOTS_CTX_KEY, codec.contexts) || [])
  const pendingScenarioActs = ref<StagedScenarioAct[]>(drafts.read(SCENARIO_CTX_KEY, codec.acts) || [])

  // ── 单图出视频交接 ──
  function stageImageCtx(ctx: VideoCtxPayload): boolean {
    const saved = drafts.write(IMAGE_CTX_KEY, ctx, codec.context)
    if (!saved) return false
    pendingImageCtx.value = saved
    return true
  }

  let imageConsumption: { ctx: VideoCtxPayload; owner: TempResultOwner; receipt: ProfileWriteReceipt } | undefined

  /** Keep the inbox and original clear receipt until the already-saved draft's handoff is acknowledged. */
  async function consumeImageCtx(expected: VideoCtxPayload): Promise<boolean> {
    if (pendingImageCtx.value !== expected) return false
    if (imageConsumption?.ctx === expected && !sameTempResultOwner(imageConsumption.owner)) return false
    try {
      if (imageConsumption?.ctx !== expected) {
        const owner = tempResultOwner()
        imageConsumption = { ctx: expected, owner, receipt: clearImageHandoff() }
      }
      const consumption = imageConsumption
      await consumption.receipt.confirm()
      if (!sameTempResultOwner(consumption.owner)) return false
      if (imageConsumption === consumption) {
        imageConsumption = undefined
        if (pendingImageCtx.value === expected) pendingImageCtx.value = null
      }
      return true
    } catch { return false }
  }

  // ── 分镜短片批量交接 ──
  /** Validation failures leave the prior list intact. */
  function appendShotCtx(ctx: VideoCtxPayload): { ok: boolean; count: number } {
    const saved = drafts.write(SHOTS_CTX_KEY, [...pendingShotCtxs.value, ctx], codec.contexts)
    if (!saved) {
      return { ok: false, count: pendingShotCtxs.value.length }
    }
    const list = [...pendingShotCtxs.value, saved[saved.length - 1]]
    pendingShotCtxs.value = list
    return { ok: true, count: list.length }
  }

  function stageShotCtxs(list: VideoCtxPayload[]): boolean {
    const saved = drafts.write(SHOTS_CTX_KEY, list, codec.contexts)
    if (!saved) return false
    pendingShotCtxs.value = list.map((item, index) => pendingShotCtxs.value.includes(item) ? item : saved[index])
    return true
  }

  function stageScenarioActs(list: StagedScenarioAct[]): boolean {
    const pending = list.map(act => ({ ...act,
      importId: typeof act.importId === 'string' && act.importId ? act.importId : crypto.randomUUID() }))
    const saved = drafts.write(SCENARIO_CTX_KEY, pending, codec.acts)
    if (!saved) return false
    pendingScenarioActs.value = saved
    return true
  }

  // ── 创作草稿与任务记录（F1：切页/刷新不丢创作上下文）─────────────────────
  const videoDraft = ref<VideoDraftPayload | null>(drafts.read(VIDEO_DRAFT_KEY, codec.video))
  const legacyVideo = readVideoTaskHistory(VIDEO_TASK_KEY, isVideoTaskRecord)
  const videoTask = ref<VideoTaskRecord | null>(legacyVideo.record)
  const videoTaskIssue = ref(legacyVideo.issue)
  const shotsDraft = ref<ShotsDraftPayload | null>(drafts.read(VIDEO_SHOTS_DRAFT_KEY, codec.shots))
  const legacyBatch = readVideoTaskHistory(VIDEO_SHOTS_BATCH_KEY, isShotsBatchRecord)
  const shotsBatch = ref<ShotsBatchRecord | null>(legacyBatch.record)
  const shotsBatchIssue = ref(legacyBatch.issue)

  /** Enqueue a detached draft; confirmDrafts acknowledges persistence before handoff/submission. */
  function saveVideoDraft(draft: VideoDraftPayload): boolean {
    const saved = drafts.write(VIDEO_DRAFT_KEY, draft, codec.video, snapshot => { videoDraft.value = snapshot })
    if (!saved) return false
    videoDraft.value = saved
    return true
  }

  function clearVideoTask(): void {
    videoTask.value = null
    removeVideoTaskHistory(VIDEO_TASK_KEY)
  }

  function saveShotsDraft(draft: ShotsDraftPayload): boolean {
    const saved = drafts.write(VIDEO_SHOTS_DRAFT_KEY, draft, codec.shots, snapshot => { shotsDraft.value = snapshot })
    if (!saved) return false
    shotsDraft.value = saved
    return true
  }

  function clearShotsBatch(): void {
    shotsBatch.value = null
    removeVideoTaskHistory(VIDEO_SHOTS_BATCH_KEY)
  }

  function reloadDamagedDrafts() {
    const keys = new Set(Object.keys(drafts.issues.value))
    if (keys.has(IMAGE_CTX_KEY)) pendingImageCtx.value = drafts.read(IMAGE_CTX_KEY, codec.context)
    if (keys.has(SHOTS_CTX_KEY)) pendingShotCtxs.value = drafts.read(SHOTS_CTX_KEY, codec.contexts) || []
    if (keys.has(SCENARIO_CTX_KEY)) pendingScenarioActs.value = drafts.read(SCENARIO_CTX_KEY, codec.acts) || []
    if (keys.has(VIDEO_DRAFT_KEY)) { videoDraft.value = drafts.read(VIDEO_DRAFT_KEY, codec.video); if (videoDraft.value) videoReloadVersion.value++ }
    if (keys.has(VIDEO_SHOTS_DRAFT_KEY)) { shotsDraft.value = drafts.read(VIDEO_SHOTS_DRAFT_KEY, codec.shots); if (shotsDraft.value) shotsReloadVersion.value++ }
  }
  return {
    confirmDrafts: drafts.confirm, draftIssue, draftReadIssue, draftWriteIssue,
    retryDraftWrites: drafts.retryFailedWrites, exportUnsavedDrafts: drafts.exportUnsaved, videoReloadVersion, shotsReloadVersion, reloadDamagedDrafts, exportDamagedDrafts: drafts.exportOriginals, discardDamagedDrafts: drafts.discard,
    pendingImageCtx,
    pendingShotCtxs,
    stageImageCtx,
    consumeImageCtx,
    appendShotCtx,
    stageShotCtxs,
    pendingScenarioActs,
    stageScenarioActs,
    videoDraft,
    videoTask, videoTaskIssue,
    shotsDraft,
    shotsBatch, shotsBatchIssue,
    saveVideoDraft,
    clearVideoTask,
    saveShotsDraft,
    clearShotsBatch,
  }
})
