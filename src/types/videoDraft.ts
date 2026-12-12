import type { FirstFrameRequest } from '@/types/generation'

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
  wanResolution?: import('./videoModels').WanResolution
  steps: number
  nativeH3Steps?: import('./videoModels').H3StepChoice
  videoAttention?: import('./videoModels').VideoAttention
  h3LightVae?: boolean
  driver?: import('./generation').VideoDriver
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
  nativeH3Steps?: import('./videoModels').H3StepChoice
  h3LightVae?: boolean
  linkLastFrame: boolean
  identityCard: string
  cards: ShotsDraftCard[]
  shots: ShotsDraftShot[]
  updatedAt: number
}
