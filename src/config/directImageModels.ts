export const qwenModels = [
  { value: 'qwen-image-2.1-turbo', label: 'Qwen-Image 2.1 Turbo · 8 步', fixedSampling: true },
  { value: 'qwen-image-2.1', label: 'Qwen-Image 2.1 · 40 步', fixedSampling: false },
  { value: 'qwen-image-2.1-manga-int8', label: 'QWEN-Manga · Turbo INT8 · 8 步', fixedSampling: true },
] as const

export const qwenFixedSampling = (id: string) => qwenModels.some(model => model.value === id && model.fixedSampling)

export const MOSS_MODEL_ID = 'moss-miaomiao-base-v1.1'
export type MossSampler = 'euler' | 'res-multistep' | 'er-sde'
export const isMossSampler = (value: unknown): value is MossSampler =>
  value === 'euler' || value === 'res-multistep' || value === 'er-sde'
export const MOSS_SAMPLING = {
  euler: { steps: 50, cfg: 3.5 },
  'res-multistep': { steps: 20, cfg: 3.5 },
  'er-sde': { steps: 25, cfg: 2.5 },
} as const
export function mossSamplingDefaults(modelId: string, sampler: MossSampler) {
  if (sampler === 'euler' && modelId.startsWith('moss-miaomiao-realskin-')) return { steps: 50, cfg: 3 }
  return MOSS_SAMPLING[sampler]
}
export function mossDefaultFlexWindow(sampler: MossSampler) {
  return sampler === 'res-multistep' ? 0.7 : MOSS_DEFAULT_FLEX_WINDOW
}
export type MossAcceleration = 'off' | 'spectrum' | 'spectrum-adaptive'
export const MOSS_DEFAULT_ACCELERATION = 'spectrum'
export const MOSS_DEFAULT_FLEX_WINDOW = 0.5
export const isMossAcceleration = (value: unknown): value is MossAcceleration =>
  value === 'off' || value === 'spectrum' || value === 'spectrum-adaptive'
const mossV11License = 'https://civitai.com/models/3015023?modelVersionId=3434952'
const mossV10License = 'https://civitai.com/models/3015023?modelVersionId=3422319'
const mossRealSkinLicense = 'https://civitai.com/models/2026594?modelVersionId=3433017'
export const mossModels = [
  { value: MOSS_MODEL_ID, label: 'MiaoMiao Harem MOSS · BASE v1.1', licenseUrl: mossV11License },
  { value: 'moss-miaomiao-base-v1.0', label: 'MiaoMiao Harem MOSS · BASE v1.0', licenseUrl: mossV10License },
  { value: 'moss-image-base-sdcpp', label: 'MOSS Image Base · 免 Python 原生',
    licenseUrl: 'https://huggingface.co/OpenMOSS-Team/MOSS-Image-Base/blob/85975793d8b3d432f1b6e27f352abaa4c2a4c0d3/LICENSE' },
  { value: 'moss-miaomiao-base-v1.1-sdcpp', label: 'MiaoMiao Harem MOSS · BASE v1.1 · 免 Python 原生', licenseUrl: mossV11License },
  { value: 'moss-miaomiao-realskin-v1.0-sdcpp', label: 'MiaoMiao RealSkin MOSS 1.0 · 免 Python 原生', licenseUrl: mossRealSkinLicense },
  { value: 'moss-miaomiao-base-v1.0-sdcpp', label: 'MiaoMiao Harem MOSS · BASE v1.0 · 免 Python 原生', licenseUrl: mossV10License },
] as const

export const validMossSpectrumFlexWindow = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 2

export interface DirectImageModelStatus {
  id: string; available: boolean; unavailableReason: string | null; licenseUrl: string
  zeroPython?: boolean
  mossSpectrum?: boolean; mossAdaptiveSpectrum?: boolean; mossErSde?: boolean; mossFlexWindow?: boolean; mossRemacri?: boolean; mossFp8?: boolean; mossCompile?: boolean
  mossFp16Ready?: boolean; mossInt8Ready?: boolean; mossTextInt8Ready?: boolean; mossTextBf16Ready?: boolean
}
