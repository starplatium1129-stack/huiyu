import { kreaStylesFromState, kreaStyleState } from '@/utils/kreaStyleSelection'
import { KREA_STYLE_RECIPES } from '@/config/kreaStyleRecipes'
import type { AnimaGenerationState } from '@/types/anima'
import { saveSettingSlot } from './settingWrites'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { profileLocalStorage } from '@/platform/web/profileStorage'

// Registered model-draft prefix: shared by every desktop window and stored by the profile runtime.
const KEY = 'aics-model-draft-image-settings-v1'
const MAX_MODEL_MEMORIES = 40
const fields = ['modelId', 'loraId', 'characterLoraEnabled', 'loraStrength', 'styleLoraId', 'styleLoraStrength', 'secondaryStyleLoraId', 'secondaryStyleLoraStrength', 'kreaStyleRecipeId', 'width', 'height', 'steps', 'cfg', 'sampler', 'scheduler',
  'seed', 'hiresFix', 'hiresScale', 'hiresDenoise', 'hiresSteps', 'hiresCfg', 'hiresUpscaler', 'teaCache', 'teaCacheThresh'] as const
const modelMemoryFields = ['modelId', 'characterLoraEnabled', 'loraStrength', 'styleLoraId', 'styleLoraStrength', 'secondaryStyleLoraId', 'secondaryStyleLoraStrength', 'kreaStyleRecipeId', 'width', 'height', 'steps', 'cfg', 'sampler', 'scheduler',
  'hiresFix', 'hiresScale', 'hiresDenoise', 'hiresSteps', 'hiresCfg', 'hiresUpscaler', 'teaCache', 'teaCacheThresh'] as const
type DrawingSettings = Pick<AnimaGenerationState, typeof fields[number]>
export type DrawingModelMemory = Pick<AnimaGenerationState, typeof modelMemoryFields[number]> & { family: 'anima' | 'krea2' }

interface StoredDrawingSettings {
  anima?: DrawingSettings
  krea2?: DrawingSettings
  byModel?: Record<string, DrawingModelMemory>
}

function readAll(draft?: string): StoredDrawingSettings {
  try {
    const value: unknown = JSON.parse(draft ?? profileLocalStorage.getItem(KEY) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as StoredDrawingSettings : {}
  } catch { return {} }
}

function isValidDrawingRecord(family: 'anima' | 'krea2', value: Partial<DrawingSettings> | undefined, requireSeed: boolean): boolean {
  if (!value || typeof value.modelId !== 'string' || !value.modelId || typeof value.loraStrength !== 'number'
    || typeof value.styleLoraId !== 'string' || typeof value.sampler !== 'string' || typeof value.scheduler !== 'string'
    || ![value.width, value.height, value.steps].every(item => typeof item === 'number' && Number.isFinite(item) && item > 0)
    || typeof value.cfg !== 'number' || !Number.isFinite(value.cfg) || value.cfg < (family === 'krea2' ? 0 : 0.5)
    || !Number.isFinite(value.loraStrength) || value.loraStrength < 0
    || (value.loraId !== undefined && typeof value.loraId !== 'string')
    || (value.characterLoraEnabled !== undefined && typeof value.characterLoraEnabled !== 'boolean')
    || ![value.width, value.height, value.steps].every(Number.isInteger)
    || (requireSeed && !(value.seed === null || (typeof value.seed === 'number' && Number.isSafeInteger(value.seed) && value.seed >= 0)))
    || (value.hiresFix !== undefined && typeof value.hiresFix !== 'boolean')
    || (value.teaCache !== undefined && typeof value.teaCache !== 'boolean')
    || [value.hiresScale, value.hiresDenoise, value.hiresCfg, value.teaCacheThresh].some(item => item !== undefined && !Number.isFinite(item))
    || (value.hiresSteps !== undefined && (!Number.isInteger(value.hiresSteps) || value.hiresSteps < 1 || value.hiresSteps > 60))
    || (value.hiresCfg !== undefined && (value.hiresCfg < 0.5 || value.hiresCfg > 10))
    || (value.hiresUpscaler !== undefined && !['Auto', 'Latent', '2x-AnimeSharpV2_MoSR_Sharp', '4xNomos2_hq_mosr', 'kandinsky-imagesr-2b', 'seedvr2-3b-int8', 'seedvr2-7b-int8', 'Remacri', '4x-UltraSharp'].includes(value.hiresUpscaler))) return false
  return true
}

function normalizeStyleFields<T extends Pick<DrawingSettings, 'styleLoraId' | 'styleLoraStrength' | 'secondaryStyleLoraId' | 'secondaryStyleLoraStrength' | 'kreaStyleRecipeId'>>(
  family: 'anima' | 'krea2',
  saved: T,
): T {
  return {
    ...saved,
    ...kreaStyleState(family === 'krea2' ? kreaStylesFromState(saved) : []),
    kreaStyleRecipeId: family === 'krea2' && KREA_STYLE_RECIPES.some(item => item.id === saved.kreaStyleRecipeId) ? saved.kreaStyleRecipeId : '',
  }
}

export function extractModelMemory(state: Pick<AnimaGenerationState, 'family' | typeof modelMemoryFields[number]>): DrawingModelMemory | null {
  if (!state.modelId) return null
  const picked = Object.fromEntries(modelMemoryFields.filter(key => state[key] !== undefined).map(key => [key, state[key]])) as Omit<DrawingModelMemory, 'family'>
  if (!isValidDrawingRecord(state.family, picked, false)) return null
  return { ...normalizeStyleFields(state.family, picked), family: state.family }
}

/** Local persisted input is validated again before it can become a generation recipe. */
export function readDrawingSettings(family: 'anima' | 'krea2'): DrawingSettings | null {
  const value = readAll()[family]
  if (!isValidDrawingRecord(family, value, true)) return null
  const saved = Object.fromEntries(fields.filter(key => value![key] !== undefined).map(key => [key, value![key]])) as DrawingSettings
  return normalizeStyleFields(family, saved)
}

/** Read per-model drawing memory for the requested engine family; migrates legacy family-level entries seamlessly. */
export function readModelDrawingSettings(family: 'anima' | 'krea2', modelId: string): DrawingModelMemory | null {
  if (!modelId) return null
  const all = readAll()
  const byModel = all.byModel && typeof all.byModel === 'object' && !Array.isArray(all.byModel) ? all.byModel : null
  const candidate = byModel?.[modelId]
  if (candidate && candidate.family === family && isValidDrawingRecord(family, candidate, false)) {
    const saved = Object.fromEntries(modelMemoryFields.filter(key => candidate[key] !== undefined).map(key => [key, candidate[key]])) as Omit<DrawingModelMemory, 'family'>
    return { ...normalizeStyleFields(family, saved), family }
  }
  const legacy = all[family]
  if (legacy && legacy.modelId === modelId && isValidDrawingRecord(family, legacy, false)) {
    const saved = Object.fromEntries(modelMemoryFields.filter(key => legacy[key] !== undefined).map(key => [key, legacy[key]])) as Omit<DrawingModelMemory, 'family'>
    return { ...normalizeStyleFields(family, saved), family }
  }
  return null
}

export async function saveDrawingSettings(state: AnimaGenerationState): Promise<void> {
  if (!state.models.some(model => model.id === state.modelId && model.available !== false)) return
  const next = Object.fromEntries(fields.filter(key => state[key] !== undefined).map(key => [key, state[key]])) as DrawingSettings
  const modelMemory = extractModelMemory(state)
  const { family, modelId } = state
  const saved = await saveSettingSlot(KEY, modelId, stored => {
    const all = readAll(stored)
    const existingByModel = all.byModel && typeof all.byModel === 'object' && !Array.isArray(all.byModel) ? all.byModel : {}
    const familyUnchanged = JSON.stringify(all[family]) === JSON.stringify(next)
    const modelUnchanged = !modelMemory || JSON.stringify(existingByModel[modelId]) === JSON.stringify(modelMemory)
    if (familyUnchanged && modelUnchanged) return
    const nextByModel: Record<string, DrawingModelMemory> = { ...existingByModel }
    if (modelMemory) {
      delete nextByModel[modelId]
      nextByModel[modelId] = modelMemory
      const keys = Object.keys(nextByModel)
      while (keys.length > MAX_MODEL_MEMORIES) {
        const oldest = keys.shift()
        if (oldest) delete nextByModel[oldest]
      }
    }
    return JSON.stringify({ ...all, [family]: next, byModel: nextByModel })
  })
  if (!saved) throw new Error(tStorageRuntime('drawingSettingsUnsaved'))
}
