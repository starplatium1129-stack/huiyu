import { readStoryOrigin } from '@/utils/artworkNavigation'
import type { StoryOrigin, SceneBlueprint, Scene } from '@/types/scene'
import { normalizeDirectorSources } from '@/utils/promptPrimitives'
import type {
  DirectorControlSources, DirectorControlValues, CharKey, Selections, CastFormation, CastMember,
  DraftReferenceInput, DraftOutfitOverride,
} from '@/types/prompt'
import { readPromptDraft, writePromptDraft } from '../../platform/web/promptDraft.ts'
import type { ProfileWriteReceipt } from '@/platform/web/profileWriteReceipt'
import { onScopeDispose, ref, watch, type Ref, type ComputedRef } from 'vue'
import {
  cloneReferenceInput, readPromptCastSnapshot, type DraftRandomVariation,
  type PromptBuilderDraft, type SDParams,
} from '@/utils/promptBuilderPersistence'
import { parseOutfitOverride } from '@/utils/wardrobeContent'
import { tempResultOwner, sameTempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { storageWriteMessage } from '@/utils/storageKeys'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import type { DrawSubject } from '@/utils/popularContent'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

export interface PromptDraftState {
  storyOrigin: Ref<StoryOrigin | undefined>
  subject: Ref<DrawSubject>
  story: Ref<string>
  visualDescription: Ref<string>
  char: Ref<CharKey>
  sceneId: Ref<string | null>
  activeScene: ComputedRef<Scene | null>
  selections: Selections
  colorMood: Ref<string | null>
  directorSources: Ref<DirectorControlSources>
  inheritedDirectorValues: ComputedRef<DirectorControlValues>
  sceneBlueprints: ComputedRef<SceneBlueprint[]>
  loadPopularCharacter: (id: string) => Promise<void>
  loadPopularCatalog: () => Promise<void>
  manualTags: Ref<Set<string>>
  outfitOverride: Ref<DraftOutfitOverride | null>
  referenceInput: Ref<DraftReferenceInput | null>
  coStars: Ref<CastMember[]>
  castFormation: Ref<CastFormation | undefined>
  castInteraction: Ref<string>
  leadCast: Ref<CastMember | null>
  leadPosition: Ref<number>
  randomVariation: Ref<DraftRandomVariation | null>
  artistStyleIds: Ref<string[]>
  sceneBaseStory: Ref<string>
  directorMode: Ref<'basic' | 'pro'>
  sdParams: SDParams
  sdParamsTouched: Ref<Set<keyof SDParams>>
  projectId: Ref<string>
  scenes: ComputedRef<Scene[]>
  lastRecommendedSize: Ref<string>
  dataReady: Ref<boolean>
  flash: (message: string) => void
}

/** Owns the draft persistence timer; never owns generation or artwork storage. */
export function usePromptDraft(state: PromptDraftState) {
  const { subject, story, visualDescription, char, sceneId, activeScene, selections, colorMood, manualTags, outfitOverride, referenceInput, randomVariation, artistStyleIds, sceneBaseStory, directorMode, sdParams, sdParamsTouched, projectId, dataReady, flash } = state
  // ── Draft persistence ────────────────────────────────────────────────────
  let draftTimer: ReturnType<typeof setTimeout> | null = null
  let restoreRevision = 0, disposed = false
  let restoreFailed = false
  let editRevision = 0
  let draftOwner: TempResultOwner | undefined
  let latestWrite: { revision: number; receipt: ProfileWriteReceipt } | undefined
  const restoreParticipants = new Set<() => void>()
  const draftSaveState = ref<'idle' | 'pending' | 'saved' | 'failed'>('idle')
  const draftSaveError = ref('')
  function failed(error: unknown) {
    draftSaveState.value = 'failed'; draftSaveError.value = storageWriteMessage(error, tComposablesPrompt('pdDraftLabel'))
    if (!disposed) flash(draftSaveError.value)
  }
  function persistDraft(): Promise<void> {
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = null
    try {
      if (restoreFailed) throw new Error(tComposablesPrompt('pdOrigNotRestored'))
      draftOwner ??= tempResultOwner()
      if (!sameTempResultOwner(draftOwner)) throw new Error(tComposablesPrompt('pdSourceChanged'))
      // A failed/unknown write keeps its original operation. New edits alone
      // admit a successor; an older acknowledgement cannot mark them saved.
      if (!latestWrite || latestWrite.revision !== editRevision) {
        latestWrite = { revision: editRevision, receipt: writePromptDraft(snapshotDraft()) }
      }
      const write = latestWrite, owner = draftOwner
      const current = () => !disposed && latestWrite === write && editRevision === write.revision && !draftTimer && sameTempResultOwner(owner)
      draftSaveState.value = write.receipt.state === 'confirmed' ? 'saved' : 'pending'
      draftSaveError.value = ''
      return write.receipt.confirm().then(() => {
        if (current()) { draftSaveState.value = 'saved'; draftSaveError.value = '' }
      }, error => { if (current()) failed(error); throw error })
    } catch (error) {
      failed(error)
      return Promise.reject(error)
    }
  }
  const releaseMaintenance = registerMaintenanceParticipant(() => {
    if (draftTimer || draftSaveState.value === 'failed' || draftSaveState.value === 'pending') return persistDraft()
  })
  async function retryDraftSave() {
    if (!dataReady.value) return false
    if (restoreFailed) { editRevision++; latestWrite = undefined }
    restoreFailed = false
    try { await persistDraft(); return true } catch { return false }
  }
  function beforeUnload(event: BeforeUnloadEvent) {
    if (!draftTimer && draftSaveState.value !== 'failed' && draftSaveState.value !== 'pending') return
    // Admit the debounce before the global outbox guard. Native storage can
    // finish synchronously; a desktop receipt must settle before closing.
    if (!restoreFailed) void persistDraft().catch(() => {})
    if (restoreFailed || draftSaveState.value !== 'saved') { event.preventDefault(); event.returnValue = '' }
  }
  window.addEventListener('beforeunload', beforeUnload)
  function refreshConfirmedDraft() {
    if (!restoreFailed && !draftTimer && latestWrite?.revision === editRevision && latestWrite.receipt.state === 'confirmed')
      void persistDraft().catch(() => {})
  }
  window.addEventListener('huiyu:profile-sync-complete', refreshConfirmedDraft)

  function snapshotDraft(): PromptBuilderDraft {
    const subjectSnapshot = subject.value.kind === 'popular'
      ? {
          subject: 'popular' as const,
          characterId: subject.value.characterId,
          outfitId: subject.value.outfitId,
          outfitExplicit: subject.value.outfitExplicit,
          blueprintId: subject.value.blueprintId,
          noLora: true,
        }
      : { subject: 'studio' as const, noLora: char.value === 'none' }
    return {
      updatedAt: Date.now(),
      randomVariation: randomVariation.value ? JSON.parse(JSON.stringify(randomVariation.value)) : null,
      sceneStyleBaseline: { ...state.inheritedDirectorValues.value },
      directorSources: normalizeDirectorSources(state.directorSources.value),
      story: story.value,
      storyOrigin: readStoryOrigin(state.storyOrigin.value),
      visualDescription: visualDescription.value,
      char: char.value,
      sceneId: sceneId.value,
      sceneTitle: activeScene.value?.title ?? null,
      selections: { emotion: [...selections.emotion], shot: selections.shot, lighting: selections.lighting, composition: selections.composition },
      colorMood: colorMood.value,
      manualTags: [...manualTags.value],
      outfitOverride: parseOutfitOverride(outfitOverride.value),
      referenceInput: cloneReferenceInput(referenceInput.value),
      artistStyleIds: [...artistStyleIds.value],
      sceneBaseStory: sceneBaseStory.value,
      directorMode: directorMode.value,
      sdParams: { ...sdParams },
      // 2026-08-16 审计：把用户已确认的参数键一并入草稿，恢复后不被 profile 覆盖。
      sdParamsTouched: [...sdParamsTouched.value],
      projectId: projectId.value,
      ...subjectSnapshot,
      ...readPromptCastSnapshot({
        coStars: state.coStars.value,
        castFormation: state.castFormation.value,
        castInteraction: state.castInteraction.value,
        leadCast: state.leadCast.value,
        leadPosition: state.leadPosition.value,
      }),
    }
  }

  function saveDraft() {
    if (!dataReady.value || restoreFailed) return
    editRevision++
    try { draftOwner ??= tempResultOwner() } catch (error) { failed(error); return }
    if (draftSaveState.value !== 'failed') draftSaveState.value = 'pending'
    if (draftTimer) clearTimeout(draftTimer)
    draftTimer = setTimeout(() => { void persistDraft().catch(() => {}) }, 280)
  }

  async function restoreDraft(isCurrent = () => true): Promise<boolean> {
    const revision = ++restoreRevision
    let release: (() => void) | undefined
    let raw: string | null = null
    try {
      if (disposed || !isCurrent()) return false
      const owner = tempResultOwner()
      if (draftOwner && !sameTempResultOwner(draftOwner) && (draftTimer || draftSaveState.value === 'pending' || draftSaveState.value === 'failed')) return false
      raw = readPromptDraft()
      if (!raw) { draftOwner = owner; restoreFailed = false; return false }
      const fingerprint = () => {
        const { updatedAt: _updatedAt, ...draft } = snapshotDraft()
        return JSON.stringify({ ...draft, lastRecommendedSize: state.lastRecommendedSize.value })
      }
      // Freeze the pointer and editable inputs before loading the recovery action.
      const before = fingerprint()
      release = registerMaintenanceParticipant(() => { throw new Error('DRAFT_RESTORE_BUSY') })
      restoreParticipants.add(release)
      const { parsePromptBuilderDraft, restorePromptDraft } = await import('./promptBlueprintActions')
      const draft = parsePromptBuilderDraft(JSON.parse(raw))
      // Load the character and scene baseline before restoring a saved popular draft.
      if (draft?.subject === 'popular' && draft.characterId) {
        if (draft.blueprintId) await state.loadPopularCharacter(draft.characterId)
        else await state.loadPopularCatalog()
      } else if (draft?.coStars?.some(member => member.source === 'popular')) {
        await state.loadPopularCatalog()
      }
      if (disposed || revision !== restoreRevision || !isCurrent() || !sameTempResultOwner(owner)
        || readPromptDraft() !== raw || fingerprint() !== before) return false
      const restored = restorePromptDraft(state, raw)
      if (!restored) throw new Error(tComposablesPrompt('pdCorruptStructure'))
      draftOwner = owner; editRevision++; latestWrite = undefined
      restoreFailed = false; draftSaveState.value = 'idle'; draftSaveError.value = ''
      return true
    } catch {
      if (raw && !disposed && revision === restoreRevision && isCurrent()) {
        restoreFailed = true; draftSaveState.value = 'failed'
        draftSaveError.value = tComposablesPrompt('pdRestoreFailedKeepOrig')
      }
      return false
    }
    finally { if (release) { release(); restoreParticipants.delete(release) } }
  }

  // Clearing or editing only the reference outfit does not touch manualTags.
  watch([outfitOverride, referenceInput, randomVariation, state.directorSources, state.storyOrigin,
    state.coStars, state.castFormation, state.castInteraction, state.leadCast, state.leadPosition], saveDraft, { deep: true })

  onScopeDispose(() => {
    if (draftTimer) void persistDraft().catch(() => {})
    disposed = true; restoreRevision++; releaseMaintenance()
    for (const release of restoreParticipants) release()
    restoreParticipants.clear()
    if (draftTimer) clearTimeout(draftTimer)
    window.removeEventListener('beforeunload', beforeUnload)
    window.removeEventListener('huiyu:profile-sync-complete', refreshConfirmedDraft)
  })
  return { snapshotDraft, saveDraft, persistDraft, restoreDraft, draftSaveState, draftSaveError, retryDraftSave }
}
