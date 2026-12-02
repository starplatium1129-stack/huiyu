import { kreaStyleSnapshot } from '@/utils/kreaStyleSelection'
import type { ArtworkRecord } from '@/types/artwork'
import { parseOutfitOverride } from './wardrobeContent'
import { parseReferenceInput, readPromptCastSnapshot } from './promptBuilderPersistence'
import { normalizeDirectorSources } from './promptPrimitives'
import { readStoryOrigin } from '@/utils/artworkNavigation'

/** Read-only projection for recipe restoration. Never fills or rewrites the stored record. */
export function parseHistoryRecipe(record: ArtworkRecord) {
  const notes: string[] = []
  if (record.sketchControl || Array.isArray(record.regions) && record.regions.length) notes.push('原作使用了构图控制；已恢复基础配方，请在图像工具中重新导入草图、设置区域后生成')
  const text = (key: string) => {
    const value = record[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string') return value
    notes.push(`${key} 格式无效，未恢复`)
    return undefined
  }
  const number = (key: string) => {
    const value = record[key]
    if (value === undefined || value === null || value === '') return undefined
    const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
    if (Number.isFinite(parsed)) return parsed
    notes.push(`${key} 格式无效，未恢复`)
    return undefined
  }
  const boolean = (key: string) => {
    const value = record[key]
    if (value === undefined || value === null) return undefined
    if (typeof value === 'boolean') return value
    notes.push(`${key} 格式无效，未恢复`)
    return undefined
  }
  const strings = (key: string): string[] | undefined => {
    const value = record[key]
    if (value === undefined || value === null) return undefined
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) return [...value]
    notes.push(`${key} 格式无效，未恢复`)
    return undefined
  }
  const nullableText = (key: string) => record[key] === null ? null : text(key)
  const engine = record.engine
  if (engine !== undefined && engine !== 'sd' && engine !== 'anima' && engine !== 'krea2' && engine !== 'moss-image') {
    return { ok: false as const, error: `未知引擎 ${String(engine)}，当前草稿已保留` }
  }
  if (record.seed === undefined || record.seed === null) notes.push('未记录种子，无法精确复现')
  if (!record.prompt) notes.push('未记录完整提示词，无法精确复现')
  const recipe = {
    ...readPromptCastSnapshot(record),
    referenceInput: record.referenceInput === undefined ? undefined : parseReferenceInput(record.referenceInput),
    ...(engine === 'moss-image' ? { mossLayout: text('mossLayout'), mossSampler: text('mossSampler') } : {}),
    storyOrigin: readStoryOrigin(record.storyOrigin),
    id: record.id, engine,
    subject: text('subject'), character: text('character'), characterId: text('characterId'),
    outfitId: text('outfitId'), blueprintId: nullableText('blueprintId'), noLora: boolean('noLora'),
    outfitExplicit: boolean('outfitExplicit'),
    outfitOverride: record.outfitOverride === undefined ? undefined : parseOutfitOverride(record.outfitOverride),
    model: text('model'), checkpoint: text('checkpoint'), ...('styleLoraId' in record || 'styleLoras' in record ? kreaStyleSnapshot(record) : {}),
    kreaStyleRecipeId: text('kreaStyleRecipeId'),
    loraId: text('loraId'), loraStrength: number('loraStrength'),
    size: text('size'), seed: number('seed'), steps: number('steps'), cfg: number('cfg'),
    sampler: text('sampler'), scheduler: text('scheduler'), negative: text('negative'),
    negativeCustom: text('negativeCustom'),
    hiresFix: boolean('hiresFix'), hiresScale: number('hiresScale'), hiresDenoise: number('hiresDenoise'),
    hiresUpscaler: text('hiresUpscaler'), hiresSteps: number('hiresSteps'), hiresCfg: number('hiresCfg'), faceDetailer: boolean('faceDetailer'),
    scene: nullableText('scene'), sceneTitle: text('sceneTitle'), story: text('story'), visualDescription: text('visualDescription'),
    emotion: strings('emotion'), manual_tags: strings('manual_tags'), artistStyleIds: strings('artistStyleIds'),
    shot: nullableText('shot'), lighting: nullableText('lighting'), composition: nullableText('composition'), colorMood: nullableText('colorMood'), project: text('project'),
    directorSources: normalizeDirectorSources(record.directorSources),
  }
  return { ok: true as const, recipe, notes }
}
