import {
  isMossAcceleration, isMossMemoryMode, validDirectSize, validDirectSteps, validDirectCfg,
  mossModels,
  qwenModels,
  validMossSpectrumFlexWindow,
  type MossAcceleration,
  type MossMemoryMode,
  type MossSampler,
} from '@/config/directImageModels'
import { profileLocalStorage } from '@/platform/web/profileStorage'
import { saveSettingSlot } from './settingWrites'

// Registered model-draft prefix: shared across desktop windows and profile backups.
const KEY = 'aics-model-draft-direct-presets-v1'
const MAX_SLOTS = 40

export interface DirectModelMemory {
  width: number
  height: number
  steps: number
  cfg: number
  mossAcceleration?: MossAcceleration
  mossMemoryMode?: MossMemoryMode
  mossSpectrumFlexWindow?: number
  mossWeightPrecision?: 'auto' | 'fp16' | 'int8'
  mossTextPrecision?: 'auto' | 'bf16' | 'fp8' | 'int8'
  mossCompile?: boolean
}

type StoredDirectMemory = Record<string, DirectModelMemory>

export function directModelSlot(mode: 'qwen' | 'moss', modelId: string, sampler: MossSampler = 'euler'): string {
  return mode === 'moss' ? `moss:${modelId}:${sampler}` : `qwen:${modelId}`
}

function readAll(draft?: string): StoredDirectMemory {
  try {
    const raw: unknown = JSON.parse(draft ?? profileLocalStorage.getItem(KEY) ?? '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as StoredDirectMemory : {}
  } catch {
    return {}
  }
}

function isValidDirectMemory(mode: 'qwen' | 'moss', modelId: string, value: unknown): value is DirectModelMemory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const allowedModels = mode === 'moss' ? mossModels : qwenModels
  const spec = allowedModels.find(item => item.value === modelId)?.spec
  if (!spec) return false
  const entry = value as Record<string, unknown>
  if (!validDirectSize(entry.width, spec) || !validDirectSize(entry.height, spec)) return false
  if (!validDirectSteps(entry.steps) || !validDirectCfg(entry.cfg)) return false
  if (mode === 'moss') {
    if (entry.mossAcceleration !== undefined && !isMossAcceleration(entry.mossAcceleration)) return false
    if (entry.mossMemoryMode !== undefined && !isMossMemoryMode(entry.mossMemoryMode)) return false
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
    ...(value.mossMemoryMode !== undefined ? { mossMemoryMode: value.mossMemoryMode } : {}),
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
  return saveSettingSlot(KEY, slot, stored => {
    const all = readAll(stored)
    if (JSON.stringify(all[slot]) === JSON.stringify(normalized)) return
    const next: StoredDirectMemory = { ...all }
    delete next[slot]
    next[slot] = normalized
    const keys = Object.keys(next)
    while (keys.length > MAX_SLOTS) {
      const oldest = keys.shift()
      if (oldest) delete next[oldest]
    }
    return JSON.stringify(next)
  })
}
