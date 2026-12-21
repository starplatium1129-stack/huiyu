import type { ArtworkRecord } from '@/types/artwork'
import type { GalleryCursor } from '@/application/artwork/galleryQuery'
import type { ArtworkRepository } from '@/storage/artworkRepository'
import { fetchImageTaskResult, type ImageTask } from '@/api/runtimeTasks'
import { archiveTaskResult, blobArtworkResult } from '@/composables/tasks/taskArtwork'
import { imageTaskArtworkId } from '@/composables/tasks/useImageTaskSession'
import { isRecord } from '@/utils/dataRecords'
import { withinImageDecodeBudget } from '@/utils/imageThumb'
import { REFERENCE_TAG, referenceIdentity } from './videoReferenceRecipe'
import { videoWorkspaceLogicText as t } from '@/i18n/videoWorkspaceLogic'

export function referenceEntry(record: ArtworkRecord) {
  const marker = referenceIdentity(record)
  if (!marker || !record.image_id) return null
  return { id: record.id, key: marker.key, imageId: record.image_id, name: marker.label,
    timestamp: Number(record.timestamp), matchesProvider: record.provider === marker.provider }
}
export type ReferenceEntry = NonNullable<ReturnType<typeof referenceEntry>>

export async function readReferences(repository: ArtworkRepository, signal: AbortSignal) {
  const references: ReferenceEntry[] = []
  function collect(items: ArtworkRecord[]) {
    for (const record of items) {
      const entry = referenceEntry(record)
      if (entry) references.push(entry)
    }
  }
  if (repository.readGalleryPage) {
    let cursor: GalleryCursor | null = null, restarted = false
    do {
      try {
        const page = await repository.readGalleryPage({ tag: REFERENCE_TAG }, cursor, signal, 80)
        signal.throwIfAborted()
        collect(page.items)
        cursor = page.nextCursor
        if (!cursor) break
      } catch (error) {
        // Never combine two gallery revisions. Restart once, then offer an explicit refresh.
        if (!cursor || restarted || signal.aborted || !(isRecord(error) && error.code === 'GALLERY_CHANGED'
          || error instanceof Error && error.message.includes('作品库在翻页期间发生变更'))) throw error
        references.length = 0; cursor = null; restarted = true
      }
    } while (true)
  } else collect(await repository.readHistory(signal))
  return references.sort((a, b) => b.timestamp - a.timestamp)
}

async function decode(blob: Blob) {
  if (!await withinImageDecodeBudget(blob)) throw new Error(t('refIncompleteOrTooLarge'))
  try {
    const bitmap = await createImageBitmap(blob)
    const { width, height } = bitmap
    bitmap.close()
    return { width, height }
  } catch { throw new Error(t('refDecodeFailed')) }
}

export async function checkReference(entry: ReferenceEntry, repository: ArtworkRepository, signal: AbortSignal, validated?: Blob) {
  const record = await repository.readArtwork(entry.id, signal)
  if (!record || record.image_id !== entry.imageId || referenceIdentity(record)?.key !== entry.key)
    throw new Error(t('refChangedOrRemoved'))
  if (validated) return validated
  const blob = await repository.getImage(entry.imageId, signal)
  if (!blob?.size) throw new Error(t('refReadFailed'))
  await decode(blob)
  return blob
}

export async function saveReference(task: ImageTask, context: Record<string, unknown>, repository: ArtworkRepository,
  signal: AbortSignal, check: () => void) {
  if (task.runtimeTask) return { record: await archiveTaskResult(task.taskId, 0, repository, signal) }
  const id = imageTaskArtworkId(task)
  const existing = await repository.readArtwork(id, signal)
  check()
  if (existing) {
    if (!isRecord(existing.postprocess) || existing.postprocess.directJobId !== task.taskId) throw new Error(t('artworkIdTaken'))
    return { record: existing }
  }
  const blob = await fetchImageTaskResult(task, signal)
  check()
  const { width, height } = await decode(blob)
  check()
  const { prompt, negative, seed, modelId, loraId, loraStrength, steps, cfg, sampler, scheduler } = task.input
  const record: ArtworkRecord = {
    ...isRecord(context.history) ? context.history : {}, id, timestamp: task.createdAt,
    postprocess: { directJobId: task.taskId }, favorite: false, version: 1, image_url: '',
    engine: 'anima', provider: task.provider, checkpoint: String(modelId), model: modelId,
    character: String(context.characterId || context.char), characterId: typeof context.characterId === 'string' ? context.characterId : undefined,
    subject: context.characterId ? 'popular' : 'studio', outfitId: String(context.outfitId),
    prompt: String(prompt), negative, loraId, loraStrength, steps, cfg, sampler: typeof sampler === 'string' ? sampler : undefined, scheduler,
    seed: typeof seed === 'number' ? seed : undefined, size: width + 'x' + height, width, height,
  }
  return { record: await blobArtworkResult(blob, record, check).save(), validated: blob }
}
