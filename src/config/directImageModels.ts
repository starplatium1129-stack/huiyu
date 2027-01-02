import { directModels as models } from '../../types/direct-models.mts'
import { engineParameters } from '../../types/engine-manifest.mts'
import { tConfigCatalog } from '../i18n/configCatalog.ts'

export const directLimits = engineParameters.nativeImage
export function validDirectSize(value: unknown, spec: { alignment: number; maxSize: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 512 &&
    value <= spec.maxSize && value % spec.alignment === 0
}
export function validDirectSteps(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= directLimits.steps.min && value <= directLimits.steps.max
}
export function validDirectCfg(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= directLimits.cfg.min && value <= directLimits.cfg.max
}

function qwenOption<T extends keyof typeof models & `qwen-${string}`>(value: T, label: string) {
  const spec = models[value]
  return { value, label: tConfigCatalog('directModelStepsLabel', { label, steps: spec.steps }), fixedSampling: spec.distilled, spec }
}
export const qwenModels = [
  qwenOption('qwen-image-2.1-turbo', 'Qwen-Image 2.1 Turbo'),
  qwenOption('qwen-image-2.1', 'Qwen-Image 2.1'),
  qwenOption('qwen-image-2.1-manga-int8', 'QWEN-Manga · Turbo INT8'),
] as const
export const qwenStandardSteps = models['qwen-image-2.1'].steps
export function qwenSteps(id: string) {
  return qwenModels.find(model => model.value === id)?.spec.steps ?? qwenStandardSteps
}

export const qwenFixedSampling = (id: string) => qwenModels.some(model => model.value === id && model.fixedSampling)

export const MOSS_MODEL_ID = 'moss-miaomiao-base-v1.1-sdcpp'
export type MossSampler = 'euler' | 'er-sde'
export const isMossSampler = (value: unknown): value is MossSampler =>
  value === 'euler' || value === 'er-sde'
const sampling = ({ steps, cfg }: { steps: number; cfg: number }) => ({ steps, cfg })
export const MOSS_SAMPLING = {
  euler: sampling(models[MOSS_MODEL_ID]),
  'er-sde': sampling(models[MOSS_MODEL_ID].mossPreview),
}
export function mossSamplingDefaults(modelId: string, sampler: MossSampler) {
  const model = mossModels.find(entry => entry.value === modelId)?.spec
  if (!model) return MOSS_SAMPLING[sampler]
  return sampling(sampler === 'euler' ? model : model.mossPreview)
}
export type MossAcceleration = 'off' | 'spectrum' | 'spectrum-adaptive'
export const MOSS_DEFAULT_ACCELERATION = 'spectrum'
export const MOSS_DEFAULT_FLEX_WINDOW = 0
export const isMossAcceleration = (value: unknown): value is MossAcceleration =>
  value === 'off' || value === 'spectrum' || value === 'spectrum-adaptive'
export type MossMemoryMode = 'auto' | 'max' | 'eco'
export const isMossMemoryMode = (value: unknown): value is MossMemoryMode =>
  value === 'auto' || value === 'max' || value === 'eco'
export type MossMemoryTierId = 'resident' | 'staged' | 'compact' | 'disk'
export interface MossTierSnapshot {
  tier: MossMemoryTierId
  budgetGiB: number
  adaKernels: boolean
}
export interface MossRuntimeStatus {
  totalVramMiB: number | null
  freeVramMiB: number | null
  effectiveFreeVramMiB?: number | null
  gpuBusy?: boolean
  mossWarm?: boolean
  memoryPolicy: string
  voiceActive: boolean
  tiers: Record<MossMemoryMode, MossTierSnapshot>
  mediumTiers?: Record<MossMemoryMode, MossTierSnapshot> | null
  largeTiers: Record<MossMemoryMode, MossTierSnapshot>
  activeTier?: MossTierSnapshot | null
}
function mossOption<T extends keyof typeof models & `moss-${string}`>(value: T) {
  const spec = models[value]
  return { value, label: spec.label, licenseUrl: spec.licenseUrl, spec }
}
export const mossModels = [
  mossOption('moss-image-base-sdcpp'),
  mossOption('moss-miaomiao-base-v1.1-sdcpp'),
  mossOption('moss-miaomiao-realskin-v1.0-sdcpp'),
  mossOption('moss-miaomiao-base-v1.0-sdcpp'),
] as const

export const validMossSpectrumFlexWindow = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2

export interface DirectImageModelStatus {
  id: string; available: boolean; unavailableReason: string | null; licenseUrl: string
  zeroPython?: boolean
  mossSpectrum?: boolean; mossAdaptiveSpectrum?: boolean; mossErSde?: boolean; mossFlexWindow?: boolean; mossRemacri?: boolean; mossUpscalers?: string[]; mossFp8?: boolean; mossCompile?: boolean
  mossFp16Ready?: boolean; mossInt8Ready?: boolean; mossTextInt8Ready?: boolean; mossTextBf16Ready?: boolean
}
