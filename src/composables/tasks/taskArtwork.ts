import type { ArtworkRecord } from '@/types/artwork'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { saveTaskResult } from '@/application/artwork/saveTaskResult'
import { fetchRuntimeResult, getRuntimeTask, markRuntimeTask, runtimeResultPath } from '@/api/runtimeTasks'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { tComposablesMedia } from '@/i18n/composablesMedia'

export async function archiveTaskResult(taskId: string, index = 0, repository: ArtworkRepository = artworkRepository, signal?: AbortSignal) {
  const expected = imageMediaSession(), controller = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const checkOwner = () => {
    if (repository !== artworkRepository || imageMediaSession() !== expected)
      controller.abort(new Error(tComposablesMedia('taskSessionChangedArchive')))
  }
  const stopRuntime = onRuntimeChange(checkOwner)
  const check = () => {
    checkOwner()
    requestSignal.throwIfAborted()
  }
  try {
    check()
    const task = await getRuntimeTask(taskId, requestSignal)
    check()
    const copyResult = repository.getWorkspaceMediaReference ? undefined
      : () => fetchRuntimeResult(runtimeResultPath(task, index), requestSignal, task)
    const saved = await saveTaskResult(task, index, { repository, copyResult, assertCurrent: check, markSaved: id => markRuntimeTask(id, 'saved') })
    check()
    return saved
  } finally { stopRuntime() }
}

/** The same repository staging and retry ownership serves imported and generated images. */
export function blobArtworkResult(blob: Blob, record: ArtworkRecord, checkInput: () => void) {
  const repository = artworkRepository, authority = imageMediaSession()
  let imageId = '', saving: Promise<ArtworkRecord> | null = null
  const check = () => {
    checkInput()
    if (repository !== artworkRepository || authority !== imageMediaSession()) throw new Error(tComposablesMedia('taskLibraryChangedSave'))
  }
  async function save(): Promise<ArtworkRecord> {
    if (saving) return saving
    check()
    saving = repository.withStaging(async () => {
      check()
      const previous = await repository.readArtwork(record.id)
      check()
      if (previous) {
        const identity = (record.postprocess as Record<string, unknown> | undefined)?.directJobId
        const previousIdentity = (previous.postprocess as Record<string, unknown> | undefined)?.directJobId
        if ((!imageId || previous.image_id !== imageId) && !(identity && identity === previousIdentity)) throw new Error(tComposablesMedia('taskIdOccupied'))
        return structuredClone(previous)
      }
      if (!imageId) { imageId = await repository.putImage(blob); check() }
      const saved = structuredClone({ ...record, image_id: imageId })
      // Do not remove uploaded bytes on an unknown commit; retries reuse this alias.
      try { await repository.appendArtwork(saved) }
      catch (error) {
        check()
        const found = await repository.readArtwork(record.id)
        if (found?.image_id !== imageId) throw error
      }
      check()
      void repository.cacheThumbnail(imageId, blob).catch(() => {})
      return structuredClone(saved)
    }).finally(() => { saving = null })
    return saving
  }
  return { blob, save }
}
