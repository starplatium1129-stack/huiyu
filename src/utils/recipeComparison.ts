import type { ArtworkRecord } from '@/types/artwork'
import { kreaStyleSnapshot, readKreaStyles, describeKreaStyles } from './kreaStyleSelection'
import { KREA_STYLE_RECIPES, findStyleRecipe } from '@/config/kreaStyleRecipes'
import type { KreaStyleLoraSelection } from '@/types/generation'
import { tUtilsDrawing, type UtilsDrawingMessageKey } from '../i18n/utilsDrawing.ts'

type ScalarFields = Partial<Record<'engine' | 'model' | 'seed' | 'size' | 'steps' | 'cfg' | 'sampler' | 'scheduler' | 'lora' | 'styleLoraId' | 'kreaStyleRecipeId' | 'hiresFix' | 'hiresScale' | 'hiresDenoise' | 'faceDetailer' | 'prompt' | 'negative', string | number | boolean | null>>
export type RecipeSnapshot = ScalarFields & { styleLoraStrength?: number; styleLoras?: readonly KreaStyleLoraSelection[] }
export interface RecipeRestoreReport { title: string; notes: string[]; original?: RecipeSnapshot }
const fields: Array<[keyof ScalarFields, UtilsDrawingMessageKey | null, string?]> = [
  ['engine', 'cmpEngine'], ['model', 'cmpModel'], ['seed', 'cmpSeed'], ['size', 'cmpSize'], ['steps', 'cmpSteps'], ['cfg', null, 'CFG'],
  ['sampler', 'cmpSampler'], ['scheduler', 'cmpScheduler'], ['lora', 'cmpLora'], ['styleLoraId', 'cmpStyleLora'], ['kreaStyleRecipeId', 'cmpStyleRecipe'],
  ['hiresFix', 'cmpHiresFix'], ['hiresScale', 'cmpHiresScale'], ['hiresDenoise', 'cmpHiresDenoise'], ['faceDetailer', 'cmpFaceDetailer'],
  ['prompt', 'cmpPrompt'], ['negative', 'cmpNegative'],
]
/** Keep generation facts only; image data, current defaults and editable records never enter the report. */
export function snapshotHistoricalRecipe(record: ArtworkRecord): RecipeSnapshot {
  const snapshot: RecipeSnapshot = {}
  for (const [key] of fields) {
    const value = record[key]
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || value === null) snapshot[key] = value
  }
  if ('styleLoras' in record || 'styleLoraId' in record) Object.assign(snapshot, kreaStyleSnapshot(record))
  if (!snapshot.model && typeof record.checkpoint === 'string') snapshot.model = record.checkpoint
  if (typeof snapshot.size === 'string') snapshot.size = snapshot.size.replace('×', 'x')
  if (record.engine !== 'sd' && typeof record.loraId === 'string' && record.loraId) {
    snapshot.lora = `${record.loraId}${typeof record.loraStrength === 'number' ? `:${record.loraStrength}` : ''}`
  }
  if (record.engine === 'sd' && Array.isArray(record.loras)) {
    const loras = record.loras.filter((item): item is { id: string; strength: number } => Boolean(item) && typeof item === 'object'
      && typeof (item as Record<string, unknown>).id === 'string' && typeof (item as Record<string, unknown>).strength === 'number'
      && Number.isFinite((item as Record<string, unknown>).strength))
    if (loras.length === record.loras.length) snapshot.lora = loras.length ? loras.map(item => `${item.id}:${item.strength}`).join(', ') : null
  }
  return snapshot
}
function valueText(key: keyof ScalarFields, source: RecipeSnapshot | null, historical: boolean): string {
  const value = source?.[key]
  if (value === undefined) return historical ? tUtilsDrawing('cmpUnrecorded') : tUtilsDrawing('cmpNotReady')
  if (key === 'kreaStyleRecipeId') return findStyleRecipe(KREA_STYLE_RECIPES, String(value))?.name ?? (value || tUtilsDrawing('cmpFollowScene')).toString()
  if (value === null || value === '') return key === 'negative' ? tUtilsDrawing('cmpEmpty') : tUtilsDrawing('cmpNone')
  if (typeof value === 'boolean') return value ? tUtilsDrawing('cmpOn') : tUtilsDrawing('cmpOff')
  if (key === 'seed' && Number(value) < 0) return tUtilsDrawing('cmpRandom')
  if (key === 'styleLoraId') return describeKreaStyles(readKreaStyles(source)) || tUtilsDrawing('cmpNone')
  return String(value)
}
export function compareRecipes(original: RecipeSnapshot, current: RecipeSnapshot | null) {
  return fields.map(([key, labelKey, literalLabel]) => {
    const label = labelKey ? tUtilsDrawing(labelKey) : (literalLabel ?? key)
    const before = original[key], after = current?.[key]
    const numeric = ['seed', 'steps', 'cfg', 'hiresScale', 'hiresDenoise'].includes(key)
    const equal = key === 'styleLoraId'
      ? JSON.stringify(readKreaStyles(original)) === JSON.stringify(readKreaStyles(current))
      : before === after || numeric && before != null && after != null && before !== '' && after !== '' && Number(before) === Number(after)
    const status: 'missing' | 'unavailable' | 'same' | 'changed' = before === undefined ? 'missing' : after === undefined ? 'unavailable' : equal ? 'same' : 'changed'
    return { key, label, before: valueText(key, original, true), after: valueText(key, current, false), status }
  })
}
