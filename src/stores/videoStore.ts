import { profileDraftStorage as sessionStorage, writeProfileDraft } from '../platform/web/profileStorage.ts'
import { computed, ref } from 'vue'
import { videoDraftCodec as codec } from '@/storage/videoDraftCodec'
import type { ProfileWriteReceipt } from '@/platform/web/profileWriteReceipt'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { createVideoDraftStorage } from '@/storage/videoDraftStorage'
import type { FirstFrameRequest } from '@/types/generation'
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

/** Cross-page handoffs survive reload and are consumed once. Images stay in the media store. */

export interface VideoCtxPayload {
  storyOrigin?: import('@/types/scene').StoryOrigin
  imageId: string
  /** 最近一次实际出图的完整提示词（视频提示词首选源）。 */
  prompt: string
  /** 用户出图时写的场景描述（prompt 为空时的次选源）。 */
  story: string
  blueprintId: string | null
  characterId: string
  /**
   * 参考卡按角色和服装匹配；旧载荷为 null 时回退默认服装。
   */
  outfitId?: string | null
  sceneId: string | null
}

/** 剧本模式一幕 → 分镜镜头（无图纯文本；首帧走分镜的「一键首帧」或手动上传）。 */
export interface StagedScenarioAct {
  storyOrigin?: import('@/types/scene').StoryOrigin
  /** Stable receipt for this pending act; legacy lists are upgraded on import. */
  importId?: string
  prompt: string
  dialogue: string
  shotSize: 'wide' | 'medium' | 'closeup'
  camera: 'still' | 'push' | 'pull' | 'pan' | 'orbit'
  motion: 'subtle' | 'natural' | 'expressive'
  duration: number
  /** 工作室角色（nene / natsume）：参考卡由用户在分镜模式手动挂载。 */
  characterId: string
}

// 图片本体不入草稿：首帧/尾帧只记耐久图片 ID，恢复时重读预览；
// 每次明确生成再从原图/工作区引用确认受控输入，受控名不作恢复凭据。

export interface VideoReferenceImage {
  imageId: string
  name: string
}

/** 单任务视频的编辑草稿。 */
export interface VideoDraftPayload {
  mode: string
  prompt: string
  promptRecipes?: import('../../types/videoPrompt').VideoPromptDrafts
  negative: string
  modelId: string
  aspectRatio: string
  quality: string
  wanResolution?: import('@/api/videoApi').WanResolution
  steps: number
  nativeH3Steps?: import('@/api/videoApi').H3StepChoice
  videoAttention?: import('@/api/videoApi').VideoAttention
  h3LightVae?: boolean
  driver?: import('@/api/videoApi').VideoDriver
  duration: number
  camera: string
  motion: string
  seedText: string
  /** 首帧 IndexedDB 图片 id（空串=未带图）。 */
  videoImageId: string
  /** Acknowledged drawing import; remains stable when the draft is edited. */
  importSourceImageId?: string
  /** 尾帧 IndexedDB 图片 id（空串=未带图）。 */
  lastFrameImageId: string
  referenceImages?: VideoReferenceImage[]
  updatedAt: number
}

/** 旧版只含 ID 的视频记录：仅作读取兼容，新提交走持久请求 journal。 */
interface VideoTaskRecord {
  jobId: string
  mode: string
  submittedAt: number
}

/** 分镜参考卡元信息和原图引用；草稿不写入媒体字节。 */
interface ShotsDraftCard {
  referenceImages?: VideoReferenceImage[]
  outfitProseOverride?: string
  label: string
  characterId: string
  outfitId: string
}

export interface ShotSubmissionRecord {
  batchId: string
  shotIndex: number
}

export interface ShotsDraftShot {
  storyOrigin?: import('@/types/scene').StoryOrigin
  /** Explicit submission provenance; absent on legacy or unsubmitted rows. */
  submission?: ShotSubmissionRecord
  /** Opaque per-submission row identity; never copied onto editable row objects. */
  submissionToken?: string
  prompt: string
  dialogue: string
  shotSize: string
  camera: string
  motion: string
  duration: number
  seedText: string
  cast: string
  firstFramePrompt?: string
  firstFrameRequest?: FirstFrameRequest
  /** 首帧 IndexedDB 图片 id（空串=无首帧；恢复时重上传换新受控名）。 */
  imageId: string
  /** Stable source of an acknowledged drawing-to-shot import. */
  importSourceImageId?: string
  importSourceActId?: string
}

/** 分镜短片整页编辑草稿。 */
export interface ShotsDraftPayload {
  /** Pending acts already saved, retained even after their editable rows are deleted. */
  scenarioImportReceipts?: string[]
  aspectRatio: string
  quality: string
  steps: number
  nativeH3Steps?: import('@/api/videoApi').H3StepChoice
  h3LightVae?: boolean
  linkLastFrame: boolean
  identityCard: string
  cards: ShotsDraftCard[]
  shots: ShotsDraftShot[]
  updatedAt: number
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

function readTaskHistory<T>(key: string, validate: (value: unknown) => value is T): { record: T | null; issue: string } {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return { record: null, issue: '' }
    const parsed: unknown = JSON.parse(raw)
    if (!validate(parsed)) throw new Error('invalid')
    return { record: parsed, issue: '' }
  } catch { return { record: null, issue: '旧任务身份无法读取，记录已保留；请核对原任务，不能重复提交' } }
}

function removeKey(key: string): void {
  try { sessionStorage.removeItem(key) } catch { /* 忽略 */ }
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
        imageConsumption = { ctx: expected, owner, receipt: writeProfileDraft(IMAGE_CTX_KEY, null) }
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
  const legacyVideo = readTaskHistory(VIDEO_TASK_KEY, isVideoTaskRecord)
  const videoTask = ref<VideoTaskRecord | null>(legacyVideo.record)
  const videoTaskIssue = ref(legacyVideo.issue)
  const shotsDraft = ref<ShotsDraftPayload | null>(drafts.read(VIDEO_SHOTS_DRAFT_KEY, codec.shots))
  const legacyBatch = readTaskHistory(VIDEO_SHOTS_BATCH_KEY, isShotsBatchRecord)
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
    removeKey(VIDEO_TASK_KEY)
  }

  function saveShotsDraft(draft: ShotsDraftPayload): boolean {
    const saved = drafts.write(VIDEO_SHOTS_DRAFT_KEY, draft, codec.shots, snapshot => { shotsDraft.value = snapshot })
    if (!saved) return false
    shotsDraft.value = saved
    return true
  }

  function clearShotsBatch(): void {
    shotsBatch.value = null
    removeKey(VIDEO_SHOTS_BATCH_KEY)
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
