import { onScopeDispose, watch, type Ref } from 'vue'
import { useVideoStore, type VideoDraftPayload, type VideoReferenceImage } from '@/stores/videoStore'
import type { H3StepChoice, VideoAttention, VideoDefaults, VideoDriver, VideoMode, WanResolution } from '@/api/videoApi'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { sameTempResultOwner, tempResultOwner } from '@/utils/tempResult'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { VIDEO_DRAFT_KEY } from '@/utils/storageKeys'
import { registerVideoDraftCloseGuard } from '@/storage/videoDraftStorage'
import type { VideoPromptDrafts } from '../../../types/videoPrompt'

/** Editable frame references and parameters; admission belongs to useVideoRequest. */
interface VideoStudioDraftDeps {
  selectedMode: Ref<VideoMode | 'shots'>
  prompt: Ref<string>
  promptRecipes: Ref<VideoPromptDrafts>
  negative: Ref<string>
  selectedModelId: Ref<string>
  aspectRatio: Ref<VideoDefaults['aspectRatio']>
  quality: Ref<VideoDefaults['quality']>
  wanResolution: Ref<WanResolution>
  steps: Ref<4 | 8>
  nativeH3Steps: Ref<H3StepChoice>
  videoAttention: Ref<VideoAttention>
  h3LightVae: Ref<boolean>
  driver: Ref<VideoDriver | null>
  duration: Ref<VideoDefaults['duration']>
  camera: Ref<VideoDefaults['camera']>
  motion: Ref<VideoDefaults['motion']>
  seedText: Ref<string>
  videoImageId: Ref<string>
  lastFrameImageId: Ref<string>
  referenceImages: Ref<VideoReferenceImage[]>
  /** 草稿写入/恢复失败的用户可见通道（view 的 statusError）。 */
  onPersistError: (message: string) => void
}

export function useVideoStudioDraft(deps: VideoStudioDraftDeps) {
  const videoStore = useVideoStore()
  const owner = tempResultOwner()
  let restoring = false
  let draftTimer = 0
  let saveFailed = false
  let disposed = false
  let importSourceImageId = ''
  onScopeDispose(() => { disposed = true }, true)
  watch(() => videoStore.videoReloadVersion, () => {
    window.clearTimeout(draftTimer); draftTimer = 0
    restoreDraft()
  }, { flush: 'sync' })

  function checkOwner() {
    if (sameTempResultOwner(owner)) return
    const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
    // A disconnect keeps the logical draft owner. The existing profile outbox
    // decides whether it can save now; no old IDs are moved to a new workspace.
    if (owner.kind === 'workspace' && workspace?.workspaceId === owner.workspaceId
      && workspace.principalId === owner.principalId) return
    throw new Error('视频所属资料已变化，请回到原工作区保存')
  }

  function persistDraft(sourceImageId?: string): boolean {
    if (disposed || restoring) return false
    try { checkOwner() } catch {
      saveFailed = true
      deps.onPersistError('视频草稿所属资料已变化，原内容仍在页面中；请恢复原工作区后保存')
      return false
    }
    if (sourceImageId) importSourceImageId = sourceImageId
    window.clearTimeout(draftTimer); draftTimer = 0
    const draft: VideoDraftPayload = {
      mode: deps.selectedMode.value,
      prompt: deps.prompt.value,
      promptRecipes: deps.promptRecipes.value,
      negative: deps.negative.value,
      modelId: deps.selectedModelId.value,
      aspectRatio: deps.aspectRatio.value,
      quality: deps.quality.value,
      wanResolution: deps.wanResolution.value,
      steps: deps.steps.value,
      nativeH3Steps: deps.nativeH3Steps.value,
      videoAttention: deps.videoAttention.value,
      h3LightVae: deps.h3LightVae.value,
      ...(deps.driver.value ? { driver: { ...deps.driver.value } } : {}),
      duration: deps.duration.value,
      camera: deps.camera.value,
      motion: deps.motion.value,
      seedText: deps.seedText.value,
      videoImageId: deps.videoImageId.value,
      ...(importSourceImageId ? { importSourceImageId } : {}),
      lastFrameImageId: deps.lastFrameImageId.value,
      ...(deps.referenceImages.value.length ? { referenceImages: deps.referenceImages.value } : {}),
      updatedAt: Date.now(),
    }
    saveFailed = !videoStore.saveVideoDraft(draft)
    if (saveFailed) {
      deps.onPersistError(videoStore.draftIssue || '视频草稿尚未保存：内容仍在页面中，请保持窗口打开并重试')
    }
    return !saveFailed
  }

  async function persistImportedCtx(sourceImageId: string) {
    checkOwner()
    if (!persistDraft(sourceImageId)) throw new Error('视频草稿保存失败')
    await videoStore.confirmDrafts([VIDEO_DRAFT_KEY])
    checkOwner()
  }

  /** 监听草稿字段（防抖 350ms）；返回停止函数由调用方挂到卸载钩子。 */
  function startDraftWatch(): () => void {
    const releaseCloseGuard = registerVideoDraftCloseGuard(() => Boolean(draftTimer || saveFailed), persistDraft)
    const releaseMaintenance = registerMaintenanceParticipant(async () => {
      if (restoring) throw new Error('DRAFT_RESTORING')
      if (draftTimer || saveFailed) persistDraft()
      if (saveFailed) throw new Error('DRAFT_SAVE_FAILED')
      await videoStore.confirmDrafts([VIDEO_DRAFT_KEY])
    })
    const stop = watch(
      [deps.selectedMode, deps.prompt, deps.promptRecipes, deps.negative, deps.selectedModelId, deps.aspectRatio,
        deps.quality, deps.wanResolution, deps.steps, deps.nativeH3Steps, deps.videoAttention, deps.h3LightVae, deps.duration, deps.camera, deps.motion, deps.seedText,
        deps.videoImageId, deps.lastFrameImageId, deps.referenceImages, deps.driver],
      () => {
        window.clearTimeout(draftTimer)
        draftTimer = window.setTimeout(persistDraft, 350)
      },
    )
    return () => { releaseCloseGuard(); releaseMaintenance(); stop(); window.clearTimeout(draftTimer); persistDraft() }
  }

  /**
   * 只同步水合编辑参数和耐久图片 ID；预览由 useVideoFrames 统一恢复。
   * 不恢复 mode 为 shots 的草稿（分镜草稿由 ShotListEditor 自己的草稿承担）。
   */
  function restoreDraft(): void {
    if (disposed) return
    try { checkOwner() } catch {
      deps.onPersistError('视频草稿所属资料尚未确认，请恢复原工作区连接后重新进入页面')
      return
    }
    const draft = videoStore.videoDraft
    if (!draft) return
    restoring = true
    try {
      importSourceImageId = typeof draft.importSourceImageId === 'string' ? draft.importSourceImageId : ''
      if (['text', 'image', 'first-last-frame', 'reference'].includes(draft.mode)) {
        deps.selectedMode.value = draft.mode as VideoMode
      }
      deps.prompt.value = draft.prompt || ''
      deps.promptRecipes.value = draft.promptRecipes ?? {}
      deps.negative.value = draft.negative || ''
      if (draft.modelId) deps.selectedModelId.value = draft.modelId
      if (['landscape', 'portrait', 'square', 'original'].includes(draft.aspectRatio)) {
        deps.aspectRatio.value = draft.aspectRatio as VideoDefaults['aspectRatio']
      }
      if (['fast', 'standard', 'fine'].includes(draft.quality)) {
        deps.quality.value = draft.quality as VideoDefaults['quality']
      }
      deps.wanResolution.value = draft.wanResolution ?? 480
      if (draft.steps === 4 || draft.steps === 8) deps.steps.value = draft.steps
      deps.nativeH3Steps.value = draft.nativeH3Steps ?? 'auto'
      deps.videoAttention.value = draft.videoAttention ?? 'auto'
      deps.h3LightVae.value = draft.h3LightVae !== false
      deps.driver.value = draft.driver ?? null
      if ([2, 3, 5, 10, 15].includes(draft.duration)) {
        deps.duration.value = draft.duration as VideoDefaults['duration']
      }
      if (['still', 'push', 'pull', 'pan', 'orbit'].includes(draft.camera)) {
        deps.camera.value = draft.camera as VideoDefaults['camera']
      }
      if (['subtle', 'natural', 'expressive'].includes(draft.motion)) {
        deps.motion.value = draft.motion as VideoDefaults['motion']
      }
      deps.seedText.value = draft.seedText || ''
      deps.videoImageId.value = draft.videoImageId || ''
      deps.lastFrameImageId.value = draft.lastFrameImageId || ''
      deps.referenceImages.value = draft.referenceImages ?? []
    } finally {
      restoring = false
    }
  }

  return { startDraftWatch, persistImportedCtx, restoreDraft }
}
