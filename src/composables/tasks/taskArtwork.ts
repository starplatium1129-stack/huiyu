import type { ArtworkRecord } from '@/types/artwork'
import { artworkRepository, type ArtworkRepository } from '@/storage/artworkRepository'
import { saveTaskResult } from '@/application/artwork/saveTaskResult'
import { fetchRuntimeResult, getRuntimeTask, markRuntimeTask, runtimeResultPath } from '@/api/runtimeTasks'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'

export async function archiveTaskResult(taskId: string, index = 0, repository: ArtworkRepository = artworkRepository, signal?: AbortSignal) {
  const expected = imageMediaSession(), controller = new AbortController()
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const checkOwner = () => {
    if (repository !== artworkRepository || imageMediaSession() !== expected)
      controller.abort(new Error('作品库或任务会话已变化，请回到原工作区核对入册'))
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
    if (repository !== artworkRepository || authority !== imageMediaSession()) throw new Error('作品库连接已变化，请回到原工作区保存；也可导出 PNG')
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
        if ((!imageId || previous.image_id !== imageId) && !(identity && identity === previousIdentity)) throw new Error('作品编号已占用，请核对作品册')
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
