import {
  isMossAcceleration,
  mossModels,
  qwenModels,
  validMossSpectrumFlexWindow,
  type MossAcceleration,
  type MossSampler,
} from '@/config/directImageModels'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { saveSettingValue } from './settingWrites'

// Registered model-draft prefix: shared across desktop windows and profile backups.
const KEY = 'aics-model-draft-direct-presets-v1'
const MAX_SLOTS = 40

export interface DirectModelMemory {
  width: number
  height: number
  steps: number
  cfg: number
  mossAcceleration?: MossAcceleration
  mossSpectrumFlexWindow?: number
  mossWeightPrecision?: 'auto' | 'fp16' | 'int8'
  mossTextPrecision?: 'auto' | 'bf16' | 'fp8' | 'int8'
  mossCompile?: boolean
}

type StoredDirectMemory = Record<string, DirectModelMemory>

export function directModelSlot(mode: 'qwen' | 'moss', modelId: string, sampler: MossSampler = 'euler'): string {
  return mode === 'moss' ? `moss:${modelId}:${sampler}` : `qwen:${modelId}`
}

function readAll(): StoredDirectMemory {
  try {
    const raw: unknown = JSON.parse(profileLocalStorage.getItem(KEY) || '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as StoredDirectMemory : {}
  } catch {
    return {}
  }
}

function isValidDirectMemory(mode: 'qwen' | 'moss', modelId: string, value: unknown): value is DirectModelMemory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const allowedModels = mode === 'moss' ? mossModels : qwenModels
  if (!allowedModels.some(item => item.value === modelId)) return false
  const entry = value as Record<string, unknown>
  const alignment = mode === 'moss' ? 16 : 32
  const maxSize = mode === 'moss' ? 1536 : 2816
  if (![entry.width, entry.height].every(n => typeof n === 'number' && Number.isInteger(n) && n >= 512 && n <= maxSize && n % alignment === 0)) return false
  if (typeof entry.steps !== 'number' || !Number.isInteger(entry.steps) || entry.steps < 1 || entry.steps > 100) return false
  if (typeof entry.cfg !== 'number' || !Number.isFinite(entry.cfg) || entry.cfg < 0 || entry.cfg > 20) return false
  if (mode === 'moss') {
    if (entry.mossAcceleration !== undefined && !isMossAcceleration(entry.mossAcceleration)) return false
    if (entry.mossSpectrumFlexWindow !== undefined && !validMossSpectrumFlexWindow(entry.mossSpectrumFlexWindow)) return false
    if (entry.mossWeightPrecision !== undefined && !['auto', 'fp16', 'int8'].includes(String(entry.mossWeightPrecision))) return false
    if (entry.mossTextPrecision !== undefined && !['auto', 'bf16', 'fp8', 'int8'].includes(String(entry.mossTextPrecision))) return false
    if (entry.mossCompile !== undefined && typeof entry.mossCompile !== 'boolean') return false
  }
  return true
}

function normalizeDirectMemory(mode: 'qwen' | 'moss', value: DirectModelMemory): DirectModelMemory {
  const base: DirectModelMemory = {
    width: value.width,
    height: value.height,
    steps: value.steps,
    cfg: value.cfg,
  }
  if (mode !== 'moss') return base
  return {
    ...base,
    ...(value.mossAcceleration !== undefined ? { mossAcceleration: value.mossAcceleration } : {}),
    ...(value.mossSpectrumFlexWindow !== undefined ? { mossSpectrumFlexWindow: value.mossSpectrumFlexWindow } : {}),
    ...(value.mossWeightPrecision !== undefined ? { mossWeightPrecision: value.mossWeightPrecision } : {}),
    ...(value.mossTextPrecision !== undefined ? { mossTextPrecision: value.mossTextPrecision } : {}),
    ...(value.mossCompile !== undefined ? { mossCompile: value.mossCompile } : {}),
  }
}

export function readDirectModelMemory(
  mode: 'qwen' | 'moss',
  modelId: string,
  sampler: MossSampler = 'euler',
): DirectModelMemory | null {
  const slot = directModelSlot(mode, modelId, sampler)
  const entry = readAll()[slot]
  if (!isValidDirectMemory(mode, modelId, entry)) return null
  return normalizeDirectMemory(mode, entry)
}

export async function saveDirectModelMemory(
  mode: 'qwen' | 'moss',
  modelId: string,
  sampler: MossSampler,
  entry: DirectModelMemory,
): Promise<boolean> {
  if (!isValidDirectMemory(mode, modelId, entry)) return false
  const normalized = normalizeDirectMemory(mode, entry)
  const slot = directModelSlot(mode, modelId, sampler)
  const all = readAll()
  if (JSON.stringify(all[slot]) === JSON.stringify(normalized)) return true
  const next: StoredDirectMemory = { ...all }
  delete next[slot]
  next[slot] = normalized
  const keys = Object.keys(next)
  while (keys.length > MAX_SLOTS) {
    const oldest = keys.shift()
    if (oldest) delete next[oldest]
  }
  return saveSettingValue(KEY, JSON.stringify(next))
}
