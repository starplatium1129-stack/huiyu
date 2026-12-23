import { prepareGeneratedArtwork, type ArtworkSaveSnapshot, type GeneratedArtworkInput, type LegacyArtworkDefaults } from '@/application/artwork/artworkSaveInput'
import { saveArtworkSnapshot } from '@/application/artwork/saveGeneratedArtwork'
import { taskResultHistory } from '@/application/artwork/taskResultHistory'
import { archiveTaskResult } from '@/composables/tasks/taskArtwork'
import { normalizeArtistStyleIds } from '@/config/artistStyles'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { usePromptHistoryStore } from '@/stores/promptHistoryStore'
import type { HistoryEntry } from '@/types/prompt'
import { measureImageBlob } from '@/utils/imageThumb'
import { storeToRefs } from 'pinia'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

function artworkOwner(repository: ArtworkRepository, expectedAuthority?: string) {
  const authority = () => {
    const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
    return JSON.stringify([workspace?.workspaceId, workspace?.principalId])
  }
  const expected = expectedAuthority ?? authority()
  const current = () => repository === artworkRepository && authority() === expected
  const check = () => { if (!current()) throw new Error(tComposablesPrompt('pahRepoChanged')) }
  return { current, check }
}

/** Runtime outputs already own their bytes and frozen generation metadata. */
export async function persistTaskArtwork(taskId: string, index: number, historyStore: ReturnType<typeof usePromptHistoryStore>,
  repository: ArtworkRepository, expectedAuthority?: string) {
  const { current, check } = artworkOwner(repository, expectedAuthority)
  check()
  const entry = await archiveTaskResult(taskId, index, repository)
  if (current()) historyStore.rememberArtwork(entry)
  return taskResultHistory(entry)
}

async function persistPromptArtwork(snapshot: ArtworkSaveSnapshot, historyStore: ReturnType<typeof usePromptHistoryStore>,
  repository: ArtworkRepository = artworkRepository, expectedAuthority?: string) {
  if (snapshot.entry.taskId) {
    return persistTaskArtwork(snapshot.entry.taskId, snapshot.entry.resultIndex ?? 0, historyStore, repository, expectedAuthority)
  }
  const { current, check } = artworkOwner(repository, expectedAuthority)
  check()
  const result = await saveArtworkSnapshot(snapshot, {
    withStaging: work => repository.withStaging(async () => {
      check()
      const saved = await work()
      if (saved.ok) { if (current()) historyStore.rememberArtwork(saved.entry) }
      else console.warn('commitHistoryEntry failed', { error: saved.error, operationId: saved.operationId, cleanup: saved.cleanup })
      return saved
    }),
    putImage: blob => { check(); return repository.putImage(blob) }, deleteImage: id => { check(); return repository.deleteImage(id) },
    cacheThumbnail: async (id, blob) => { check(); return repository.cacheThumbnail(id, blob) }, measureBlob: measureImageBlob,
    now: () => Date.now(), nextId: historyStore.historyIdSeq,
    readArtwork: id => { check(); return repository.readArtwork(id) },
    normalizeArtistStyleIds, appendArtwork: entry => { check(); return repository.appendArtwork(entry) },
  })
  if (!result.ok && ['commit-unknown', 'identity-pending', 'upload-pending'].includes(result.cleanup.status)) {
    try {
      const { useToast } = await import('@/composables/useToast')
      useToast().show(result.cleanup.status === 'identity-pending'
        ? result.error instanceof Error ? result.error.message : tComposablesPrompt('pahIdentityUnsettled')
        : result.cleanup.status === 'upload-pending'
        ? tComposablesPrompt('pahUploadUnconfirmed')
        : tComposablesPrompt('pahSaveUnconfirmed'), 'warning')
    } catch { /* Optional feedback cannot change the persistence outcome. */ }
  }
  return result.ok ? result.entry : null
}

/** Storage adapter: the use case owns saving, historyStore owns publication. */
export function usePromptArtworkHistory(resolveLegacyArtworkDefaults: (entry: GeneratedArtworkInput) => LegacyArtworkDefaults) {
  const historyStore = usePromptHistoryStore()
  const { history, historyLoading, historyError } = storeToRefs(historyStore)
  const owners = new WeakMap<ArtworkSaveSnapshot, { repository: ArtworkRepository; authority: string }>()
  async function commitHistoryEntry(entry: GeneratedArtworkInput, repository: ArtworkRepository = artworkRepository): Promise<HistoryEntry | null> {
    const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
    const authority = JSON.stringify([workspace?.workspaceId, workspace?.principalId])
    const snapshot = prepareGeneratedArtwork(entry, resolveLegacyArtworkDefaults)
    const owner = owners.get(snapshot) ?? { repository, authority }
    owners.set(snapshot, owner)
    return persistPromptArtwork(snapshot, historyStore, owner.repository, owner.authority)
  }

  async function removeHistoryEntry(id: string | number) {
    await historyStore.removeHistoryEntry(id)
  }

  /** 撤销软删（2026-08-30 UX 审计 P0-8）：整条恢复并重载列表。 */
  async function restoreHistoryEntry(id: string | number): Promise<boolean> {
    return await historyStore.restoreHistoryEntry(id)
  }

  async function loadHistory() {
    await historyStore.loadHistory()
  }

  return { history, historyLoading, historyError, readHistoryEntry: historyStore.readHistoryEntry, commitHistoryEntry, removeHistoryEntry, restoreHistoryEntry, loadHistory }
}
