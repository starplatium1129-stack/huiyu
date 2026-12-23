import type { TaskRecord } from '../../../types/tasks'
import type { ArtworkRecord } from '@/types/artwork'
import { taskArtworkId } from './taskResultIdentity'
import { mossArtworkMetadata, mossArtworkRecipe } from './mossArtworkMetadata'
import { mossModels, qwenModels } from '@/config/directImageModels'
import { tAppArtwork } from '@/i18n/appArtwork'

export function qwenTaskArtwork(task: TaskRecord, index: number): ArtworkRecord {
  const output = task.resultRefs.find(value => value.index === index)
  const input = { ...task.input, ...task.metadata }
  const moss = task.kind === 'moss'
  if ((!moss && task.kind !== 'qwen') || task.provider !== 'native' || task.resultState !== 'available' || output?.mime !== 'image/png'
    || input.family !== (moss ? 'moss-image' : 'qwen-image')
    || !(moss ? mossModels.some(model => model.value === input.modelId) : qwenModels.some(model => model.value === String(input.modelId)))) throw new Error(tAppArtwork('qwenResultIncomplete'))
  const context = task.metadata.context as Record<string, unknown> | undefined
  const parent = context?.parentId
  if (parent !== undefined && parent !== null && !(typeof parent === 'string' && parent.length > 0 && parent.length <= 240
    || typeof parent === 'number' && Number.isSafeInteger(parent) && parent >= 0)) throw new Error(tAppArtwork('qwenParentInvalid'))
  const record: ArtworkRecord = {
    id: taskArtworkId(task.taskId, index), timestamp: task.createdAt, engine: moss ? 'moss-image' : 'qwen-image', provider: 'native',
    taskId: task.taskId, outputIndex: index, image_id: output.alias, image_url: '',
    sceneTitle: moss ? 'MiaoMiao MOSS 图像创作' : Array.isArray(input.referenceImages) && input.referenceImages.length ? 'Qwen 多图编辑' : input.initImage ? 'Qwen 指令编辑' : 'Qwen 图像创作', checkpoint: String(input.modelId), // i18n-ignore: persisted artwork default title
    parent_id: parent ?? null, favorite: false, rating: {}, version: 1, validation: '处理完成', // i18n-ignore: persisted artwork validation status
  }
  for (const key of ['prompt', 'negative', 'sampler', 'scheduler']) if (typeof input[key] === 'string') record[key] = input[key]
  for (const key of ['seed', 'steps', 'cfg', 'width', 'height']) if (typeof input[key] === 'number' && Number.isFinite(input[key])) record[key] = input[key]
  for (const key of ['character', 'characterId', 'outfitId', 'blueprintId', 'story', 'visualDescription']) {
    const value = context?.[key]
    if (typeof value === 'string' && value.length <= 12000) record[key] = value
  }
  if (typeof context?.sceneTitle === 'string' && context.sceneTitle.trim() && context.sceneTitle.length <= 500) record.sceneTitle = context.sceneTitle
  if (moss) Object.assign(record, mossArtworkRecipe(context), mossArtworkMetadata(input, record.sceneTitle!))
  if (record.width && record.height) record.size = `${record.width}x${record.height}`
  return record
}
