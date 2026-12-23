import type { ArtworkRepository } from './artworkRepository'
import type { TaskRecord } from '../../../types/tasks'
import type { ArtworkRecord } from '@/types/artwork'
import { runtimeTaskResultContext, runtimeTaskRecipe } from '@/utils/runtimeTaskResult'
import { mangaTaskArtwork } from './mangaTaskResult'
import { qwenTaskArtwork } from './qwenTaskResult'
import { taskArtworkId } from './taskResultIdentity'
import { parseReferenceInput, readArtworkCastSnapshot } from '@/utils/promptBuilderPersistence'
import { tAppArtwork } from '@/i18n/appArtwork'

/** Save an artwork reference, copying the result only for the legacy library. */
export async function saveTaskResult(task: TaskRecord, index: number, deps: {
  repository: ArtworkRepository; assertCurrent(): void; markSaved(id: string): Promise<unknown>; copyResult?: () => Promise<Blob>
}): Promise<ArtworkRecord> {
  const artworkRepository = deps.repository
  const check = deps.assertCurrent
  async function readArtwork(id: string) {
    check()
    const record = await artworkRepository.readArtwork(id)
    check()
    return record
  }
  check()
  const manga = task.kind === 'manga' || task.kind === 'lineart'
  if (manga && task.resultState !== 'available') throw new Error(tAppArtwork('saveMangaPending'))
  const output = task.resultRefs.find(value => value.index === index)
  if (!output?.mime.startsWith('image/')) throw new Error(tAppArtwork('saveImageRequired'))
  const nativeImage = task.kind === 'qwen' || task.kind === 'moss'
  const context = nativeImage ? {} : runtimeTaskResultContext(task) as Record<string, unknown>
  const history = context.history as Record<string, unknown>
  const cast = readArtworkCastSnapshot(history)
  const id = taskArtworkId(task.taskId, index)
  const matches = (record: ArtworkRecord) => deps.copyResult
    ? record.taskId === task.taskId && record.outputIndex === index && Boolean(record.image_id)
    : record.image_id === output.alias
  const existing = await readArtwork(id)
  if (existing && !matches(existing)) throw new Error(tAppArtwork('saveExistingMismatch'))
  let saved = existing
  if (!existing) {
    const input = task.input
    const recipe = nativeImage ? {} : runtimeTaskRecipe(task)
    const record: ArtworkRecord = nativeImage ? qwenTaskArtwork(task, index) : manga ? mangaTaskArtwork(task, index) : {
      sceneTitle: null, emotion: [], shot: null, lighting: null,
      composition: null, colorMood: null, manual_tags: [], lora: typeof input.loraId === 'string' ? input.loraId : null, notes: '',
      parent_id: context.parentId ?? null, project: '', image_url: '',
      ...history, ...recipe, id, timestamp: task.createdAt, image_id: output.alias,
      prompt: recipe.prompt ?? '', negative: recipe.negative ?? '',
      character: typeof context.characterId === 'string' && context.characterId.trim()
        ? context.characterId : String(context.char || input.character || history.character || ''),
      characterId: typeof context.characterId === 'string' && context.characterId ? context.characterId
        : cast.leadCast?.source === 'custom' ? cast.leadCast.characterId : cast.coStars?.length && typeof context.char === 'string' ? context.char : typeof context.characterId === 'string' ? context.characterId : undefined,
      ...cast,
      referenceInput: history.referenceInput === undefined ? undefined : parseReferenceInput(history.referenceInput),
      outfitId: typeof context.outfitId === 'string' ? context.outfitId : undefined,
      blueprintId: typeof context.blueprintId === 'string' ? context.blueprintId : undefined,
      scene: context.characterId ? typeof context.blueprintId === 'string' ? context.blueprintId : null : typeof context.sceneId === 'string' ? context.sceneId : null,
      story: String(context.story ?? history.story ?? ''), subject: context.characterId ? 'popular' : 'studio',
      noLora: typeof context.noLora === 'boolean' ? context.noLora : typeof history.noLora === 'boolean' ? history.noLora : undefined,
      favorite: false, rating: {}, version: 1, taskId: task.taskId, outputIndex: index,
    }
    // Persist the recorded subset. Required history-view defaults must not turn
    // absent model/Seed/size fields into invented generation facts in the library.
    const append = async () => {
      check()
      if (deps.copyResult) {
        const blob = await deps.copyResult()
        check()
        record.image_id = await artworkRepository.putImage(blob)
      }
      check()
      await artworkRepository.appendArtwork(record)
      check()
      return record
    }
    try { saved = deps.copyResult ? await artworkRepository.withStaging(append) : await append() }
    catch (error) {
      check()
      const confirmed = await readArtwork(id).catch(() => null)
      check()
      if (!confirmed || !matches(confirmed)) throw error
      saved = confirmed
    }
  }
  // A page and its line sidecar share delivery state, but have separate artwork
  // identities. Keep the inbox until every received image has been archived.
  const complete = !manga || (await Promise.all(task.resultRefs.map(async ref =>
    (await readArtwork(taskArtworkId(task.taskId, ref.index)))?.image_id === ref.alias))).every(Boolean)
  check()
  if (complete) await deps.markSaved(task.taskId)
  check()
  return saved!
}
