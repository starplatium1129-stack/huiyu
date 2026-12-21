import { onActivated, onBeforeUnmount, onDeactivated, watch, type Ref } from 'vue'
import type { H3StepChoice, VideoBatch, VideoQuality } from '@/api/videoApi'
import type { ShotDraft } from './shotListTypes'
import { blankReferenceCards, type ReferenceCard, type useReferenceCards } from './useReferenceCards'
import { useVideoStore, type ShotSubmissionRecord } from '@/stores/videoStore'
import { VIDEO_SHOTS_DRAFT_KEY } from '@/utils/storageKeys'
import { ownsVideoDraft, registerVideoDraftCloseGuard } from '@/storage/videoDraftStorage'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import { tempResultOwner } from '@/utils/tempResult'
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic'

interface ShotDraftDeps {
  aspectRatio: Ref<VideoBatch['aspectRatio']>
  quality: Ref<VideoQuality>
  steps: Ref<4 | 8>
  nativeH3Steps: Ref<H3StepChoice>
  h3LightVae: Ref<boolean>
  linkLastFrame: Ref<boolean>
  identityCard: Ref<string>
  referenceCards: Ref<ReferenceCard[]>
  shots: Ref<ShotDraft[]>
  batchError: Ref<string>
  getShotSubmission: (shot: ShotDraft) => ShotSubmissionRecord | undefined
  restoreShotSubmission: (shot: ShotDraft, submission: ShotSubmissionRecord | undefined) => void
  selectCardCharacter: ReturnType<typeof useReferenceCards>['selectCardCharacter']
  retryReferences: ReturnType<typeof useReferenceCards>['retryReferences']
  retryPendingFrames: () => Promise<{ fixed: number; remaining: number } | null>
}

export function useShotDraft(deps: ShotDraftDeps) {
  const { aspectRatio, quality, steps, linkLastFrame, identityCard, referenceCards, shots,
    batchError, selectCardCharacter, retryPendingFrames } = deps
  const videoStore = useVideoStore()
  const owner = tempResultOwner()
let restoringDraft = false
let shotsDraftTimer = 0
let saveFailed = false
let disposed = false
let active = true, framesPending = false
let frameRestore: Promise<void> | null = null
let draftRevision = 0
const submissionTokens = new WeakMap<ShotDraft, string>()
let scenarioImportReceipts: string[] = []
watch(() => videoStore.shotsReloadVersion, () => {
  window.clearTimeout(shotsDraftTimer); shotsDraftTimer = 0
  void restoreShotsDraft().catch(cause => { batchError.value = cause instanceof Error ? cause.message : t('shotDraftRestoreIncomplete') })
}, { flush: 'sync' })

function persistShotsDraft(sourceActIds: readonly string[] = []): boolean {
  if (restoringDraft || disposed) return false
  window.clearTimeout(shotsDraftTimer); shotsDraftTimer = 0
  if (!ownsVideoDraft(owner)) {
    saveFailed = true
    batchError.value = t('shotDraftWorkspaceChangedSave')
    return false
  }
  const pendingIds = new Set(videoStore.pendingScenarioActs.map(act => act.importId))
  const receipts = [...new Set([...scenarioImportReceipts, ...sourceActIds])].filter(id => pendingIds.has(id))
  const ok = videoStore.saveShotsDraft({
    ...(receipts.length ? { scenarioImportReceipts: receipts } : {}),
    aspectRatio: aspectRatio.value,
    quality: quality.value,
    steps: steps.value,
    nativeH3Steps: deps.nativeH3Steps.value,
    h3LightVae: deps.h3LightVae.value,
    linkLastFrame: linkLastFrame.value,
    identityCard: identityCard.value,
    cards: referenceCards.value.map(card => ({
      outfitProseOverride: card.outfitProseOverride,
      label: card.label,
      characterId: card.characterId || '',
      outfitId: card.outfitId || '',
      referenceImages: card.images.flatMap(image => image.imageId ? [{ imageId: image.imageId, name: image.sourceName }] : []),
    })),
    shots: shots.value.map(shot => ({
      storyOrigin: readStoryOrigin(shot.storyOrigin),
      submission: deps.getShotSubmission(shot),
      submissionToken: submissionTokens.get(shot),
      prompt: shot.prompt,
      dialogue: shot.dialogue,
      shotSize: shot.shotSize,
      camera: shot.camera,
      motion: shot.motion,
      duration: shot.duration,
      seedText: shot.seedText,
      cast: shot.cast,
      firstFramePrompt: shot.firstFramePrompt,
      firstFrameRequest: shot.firstFrameRequest ? JSON.parse(JSON.stringify(shot.firstFrameRequest)) : undefined,
      imageId: shot.imageId || '',
      importSourceImageId: shot.importSourceImageId,
      importSourceActId: shot.importSourceActId,
    })),
    updatedAt: Date.now(),
  })
  if (!ok) batchError.value = videoStore.draftIssue || t('shotDraftNotSaved')
  saveFailed = !ok
  if (ok) scenarioImportReceipts = receipts
  return ok
}
// Tokens belong to submitted row objects, not editable fields; clones never inherit them.
async function beginShotSubmission(targets: ShotDraft[]): Promise<string[]> {
  targets.forEach(shot => submissionTokens.set(shot, crypto.randomUUID()))
  if (!persistShotsDraft()) throw new Error(t('shotProvenanceNotSaved'))
  await videoStore.confirmDrafts([VIDEO_SHOTS_DRAFT_KEY])
  if (!ownsVideoDraft(owner)) throw new Error(t('shotDraftWorkspaceChangedSubmit'))
  return targets.map(shot => submissionTokens.get(shot)!)
}
async function recoverShotSubmission(tokens: string[], batchId?: string) {
  if (!ownsVideoDraft(owner)) throw new Error(t('shotProvenanceWorkspaceChanged'))
  const positions = new Map(tokens.map((token, index) => [token, index]))
  const saved = videoStore.shotsDraft
  if (saved?.shots.some(shot => shot.submissionToken && positions.has(shot.submissionToken))) {
    const ok = videoStore.saveShotsDraft({ ...saved, updatedAt: Date.now(), shots: saved.shots.map(shot => {
      const shotIndex = shot.submissionToken ? positions.get(shot.submissionToken) : undefined
      if (shotIndex === undefined) return shot
      return batchId ? { ...shot, submission: { batchId, shotIndex } } : { ...shot, submissionToken: undefined }
    }) })
    if (!ok) throw new Error(t('shotProvenanceSaveFailed'))
    await videoStore.confirmDrafts([VIDEO_SHOTS_DRAFT_KEY])
  }
}
async function finishShotSubmission(targets: ShotDraft[]) {
  const tokens = targets.map(shot => submissionTokens.get(shot) || '')
  await recoverShotSubmission(tokens)
  targets.forEach(shot => submissionTokens.delete(shot))
  if (!disposed && !persistShotsDraft()) throw new Error(t('shotProvenanceUnsaved'))
}
// A reopened owner must adopt acceptance before its next autosave, even after edits/reorder.
watch(() => videoStore.shotsDraft, (saved, previous) => {
  if (!ownsVideoDraft(owner)) return
  const retained = new Set(saved?.shots.map(shot => shot.submissionToken))
  const removed = new Set(previous?.shots.map(shot => shot.submissionToken).filter(token => !retained.has(token)))
  const accepted = new Map(saved?.shots.filter(shot => shot.submissionToken && shot.submission)
    .map(shot => [shot.submissionToken, shot.submission]))
  shots.value.forEach(shot => {
    const token = submissionTokens.get(shot)
    if (token && removed.has(token)) submissionTokens.delete(shot)
    if (token && accepted.has(token)) deps.restoreShotSubmission(shot, accepted.get(token))
  })
}, { flush: 'sync' })
const releaseCloseGuard = registerVideoDraftCloseGuard(() => Boolean(shotsDraftTimer || saveFailed), persistShotsDraft)
const releaseMaintenance = registerMaintenanceParticipant(async () => {
  if (restoringDraft) throw new Error('DRAFT_RESTORING')
  if (shotsDraftTimer || saveFailed) persistShotsDraft()
  if (saveFailed) throw new Error('DRAFT_SAVE_FAILED')
  await videoStore.confirmDrafts([VIDEO_SHOTS_DRAFT_KEY])
})

watch(
  [shots, identityCard, aspectRatio, quality, steps, deps.nativeH3Steps, deps.h3LightVae, linkLastFrame, referenceCards],
  () => {
    window.clearTimeout(shotsDraftTimer)
    shotsDraftTimer = window.setTimeout(persistShotsDraft, 350)
  },
  { deep: true },
)

/** 先同步水合可编辑草稿；补读角色资料不覆盖身份描述，再重挂首帧。 */
async function restoreShotsDraft() {
  if (!ownsVideoDraft(owner)) {
    batchError.value = t('shotDraftWorkspaceChangedRestore')
    return
  }
  const draft = videoStore.shotsDraft
  scenarioImportReceipts = Array.isArray(draft?.scenarioImportReceipts)
    ? draft.scenarioImportReceipts.filter(id => typeof id === 'string' && id) : []
  if (!draft) return
  const revision = ++draftRevision
  framesPending = false
  restoringDraft = true
  try {
    if (draft.aspectRatio === 'landscape' || draft.aspectRatio === 'portrait' || draft.aspectRatio === 'square') aspectRatio.value = draft.aspectRatio
    if (draft.quality === 'fast' || draft.quality === 'standard' || draft.quality === 'fine') quality.value = draft.quality
    if (draft.steps === 4 || draft.steps === 8) steps.value = draft.steps
    deps.nativeH3Steps.value = draft.nativeH3Steps ?? 'auto'
    deps.h3LightVae.value = draft.h3LightVae !== false
    linkLastFrame.value = draft.linkLastFrame !== false
    identityCard.value = draft.identityCard
    referenceCards.value = draft.cards.length ? draft.cards.map(card => ({
      outfitProseOverride: typeof card.outfitProseOverride === 'string' ? card.outfitProseOverride.slice(0, 2000) : undefined,
      label: card.label,
      characterId: card.characterId || undefined,
      outfitId: card.outfitId || undefined,
      images: (card.referenceImages ?? []).map(image => ({
        id: crypto.randomUUID(), imageId: image.imageId, sourceName: image.name, name: '', url: '',
      })),
    })) : blankReferenceCards()
    for (const shot of shots.value) if (shot.imageUrl) URL.revokeObjectURL(shot.imageUrl)
    shots.value = draft.shots.map(shot => ({
      storyOrigin: readStoryOrigin(shot.storyOrigin),
      prompt: shot.prompt,
      dialogue: shot.dialogue,
      shotSize: (shot.shotSize || '') as ShotDraft['shotSize'],
      camera: (shot.camera || 'still') as ShotDraft['camera'],
      motion: (shot.motion || 'subtle') as ShotDraft['motion'],
      duration: ([3, 5, 10, 15].includes(shot.duration) ? shot.duration : 5) as ShotDraft['duration'],
      seedText: shot.seedText || '',
      imageName: '',
      imageUrl: '',
      cast: (shot.cast || '') as ShotDraft['cast'],
      firstFramePrompt: shot.firstFramePrompt,
      firstFrameRequest: shot.firstFrameRequest ? JSON.parse(JSON.stringify(shot.firstFrameRequest)) : undefined,
      imageId: shot.imageId || '',
      importSourceImageId: typeof shot.importSourceImageId === 'string' && shot.importSourceImageId
        ? shot.importSourceImageId : undefined,
      importSourceActId: typeof shot.importSourceActId === 'string' && shot.importSourceActId
        ? shot.importSourceActId : undefined,
    }))
    shots.value.forEach((shot, index) => {
      const saved = draft.shots[index]
      deps.restoreShotSubmission(shot, saved?.submission)
      if (typeof saved?.submissionToken === 'string' && saved.submissionToken) submissionTokens.set(shot, saved.submissionToken)
    })
  } finally {
    restoringDraft = false
  }
  // Restore committed originals, not runtime upload names (which expire).
  await Promise.all(referenceCards.value.map(async (card, index) => {
    if (card.characterId) await selectCardCharacter(card.characterId, index, card.outfitId || undefined, undefined, { preserveIdentity: true, preserveImages: true })
    if (!disposed && ownsVideoDraft(owner) && revision === draftRevision && referenceCards.value[index] === card && card.images.length) void deps.retryReferences(index)
  }))
  if (disposed || !ownsVideoDraft(owner) || revision !== draftRevision) return
  framesPending = true
  await resumeDraftFrames()
}

function resumeDraftFrames(): Promise<void> | undefined {
  if (disposed || !active || !ownsVideoDraft(owner) || !framesPending || frameRestore) return frameRestore ?? undefined
  let interrupted = false
  const revision = draftRevision
  frameRestore = (async () => {
    const outcome = await retryPendingFrames()
    interrupted = outcome === null || revision !== draftRevision
    if (disposed || !active || !ownsVideoDraft(owner) || interrupted || !outcome) return
    framesPending = false
    if (outcome.remaining) batchError.value = t('shotDraftFramesPending', { remaining: outcome.remaining })
  })().finally(() => {
    frameRestore = null
    // A newer draft or quick return may be waiting for the old read to release ownership.
    if (interrupted && active && !disposed && framesPending) return resumeDraftFrames()
  })
  return frameRestore
}

  onActivated(() => { active = true; void resumeDraftFrames() })
  onDeactivated(() => { active = false })
  onBeforeUnmount(() => {
    releaseCloseGuard()
    releaseMaintenance()
    window.clearTimeout(shotsDraftTimer)
    persistShotsDraft()
    disposed = true
  })
  return { restoreShotsDraft, persistShotsDraft, beginShotSubmission, finishShotSubmission, recoverShotSubmission }
}
