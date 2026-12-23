import type { AnimaRequest } from '@/types/animaSubmission'
export type { AnimaRequest, AnimaSubmission } from '@/types/animaSubmission'
import { readKreaStyles, kreaStyleFields, kreaStyleSnapshot } from '@/utils/kreaStyleSelection'
import type { ApiClient } from '@/api/client'
import type {
  AnimaGenerationState, AnimaOption, AnimaSizeLimits, ComfyNodeReadiness, AnimaResult,
  AnimaResultContext, AnimaJobMetadata, AnimaPublicJob,
} from '@/types/anima'
import type { CharKey } from '@/stores/promptBuilderStore'
import { ANIMA_HIRES_PRESET } from '@/config/animaHires'
import { tComposablesGeneration } from '@/i18n/composablesGeneration'

export function metadataFromJob(job: AnimaPublicJob, request: AnimaRequest, family: 'anima' | 'krea2'): AnimaJobMetadata {
  const supplied = job.metadata
  if (supplied && supplied.id !== job.id) throw new Error(tComposablesGeneration('ascMetadataMismatch'))
  const metadata = supplied
    ? supplied
    : {
        engine: family,
        id: job.id,
        prompt: request.prompt,
        negative: request.negative,
        profileId: request.profileId,
        modelId: request.modelId,
        loraId: request.loraId,
        loraStrength: request.loraStrength,
        ...kreaStyleSnapshot(request),
        width: request.width,
        height: request.height,
        steps: request.steps,
        cfg: request.cfg,
        sampler: '',
        scheduler: '',
        seed: job.seed,
        character: request.character,
        preview: false,
        hiresFix: Boolean(request.hiresFix),
        hiresScale: request.hiresScale,
        hiresDenoise: request.hiresDenoise,
        hiresUpscaler: request.hiresUpscaler,
        hiresSteps: request.hiresSteps,
        hiresCfg: request.hiresCfg,
        sketchControl: request.sketchControl,
        regions: request.regions,
        createdAt: Date.now(),
        resultUrl: job.resultUrl,
      }
  const provider = job.provider === 'comfy' || job.provider === 'native' ? job.provider : undefined
  return Object.freeze({ ...JSON.parse(JSON.stringify(metadata)), provider, resultUrl: job.resultUrl || metadata.resultUrl || null }) as AnimaJobMetadata
}

export interface AnimaStatusResponse {
  capabilities?: { automaticMask?: boolean; automaticMaskStatus?: ComfyNodeReadiness }
  hires?: { superResModel?: string | null }
  provider?: 'comfy' | 'native'
  ok?: boolean
  online?: boolean
  managedStartAvailable?: boolean
  models?: AnimaOption[]
  loras?: AnimaOption[]
  styleLoras?: AnimaGenerationState['styleLoras']
  error?: string
}

export interface AnimaSessionOptions {
  getCharacter: () => CharKey
  isPopular: () => boolean
  getPopularCharacterId?: () => string | null
  getFamily: () => 'anima' | 'krea2'
  getRequest: () => AnimaRequest | null
  getSubmitContext?: () => AnimaResultContext | null
  onResult: (result: AnimaResult) => Promise<void>
  getRestoreOwner: () => ResultRestoreOwner
  restoreResult: (owner: ResultRestoreOwner) => Promise<boolean>
  activateResult: (family: 'anima' | 'krea2') => void
  flash: (message: string) => void
  preferredSize: () => string
  client?: ApiClient
}

/** A restore belongs to the visit captured before any acknowledgement or read. */
export interface ResultRestoreOwner {
  signal: AbortSignal
  current(): boolean
}

export const ANIMA_LORA_BY_CHARACTER = {
  nene: 'L_NENE_V21_ANIMA',
  natsume: 'L_NAT_V21_ANIMA',
} as const

export const ANIMA_CHARACTER_BY_CHARACTER = {
  nene: 'nene',
  natsume: 'natsume',
} as const

type InpaintCharacterMode = 'nene' | 'natsume' | 'none' | null

interface InpaintRequestBinding {
  character: string | null
  loraId: string | null
  modelId: string
  width: number
  height: number
}

export function resolveInpaintRequestBinding(
  models: AnimaOption[],
  currentModelId: string,
  character: InpaintCharacterMode,
  desiredSize: string,
): InpaintRequestBinding | null {
  const usesCharacterLora = character === 'nene' || character === 'natsume'
  const currentModel = models.find(model => model.id === currentModelId)
  const selectedModel = usesCharacterLora
    ? currentModel
    : currentModel?.capabilities?.noLora === true
      ? currentModel
      : models.find(model => model.capabilities?.noLora === true)
  if (!selectedModel || (!usesCharacterLora && selectedModel.capabilities?.noLora !== true)) return null

  const outputSize = closestSupportedSize(selectedModel, desiredSize)
  const [width, height] = outputSize.split('x').map(Number)
  return {
    character: usesCharacterLora ? character : null,
    loraId: usesCharacterLora ? ANIMA_LORA_BY_CHARACTER[character] : null,
    modelId: selectedModel.id,
    width,
    height,
  }
}

/** Request payloads are constrained to the server whitelist; empty fields are omitted. */
export function animaRequestPayload(
  request: AnimaRequest,
): Omit<AnimaRequest, 'profileId' | 'loraId' | 'loraStrength'> & Partial<Pick<AnimaRequest, 'loraId' | 'loraStrength'>> {
  return {
    prompt: request.prompt,
    negative: request.negative,
    modelId: request.modelId,
    ...(request.loraId ? { loraId: request.loraId, loraStrength: request.loraStrength } : {}),
    ...kreaStyleFields(readKreaStyles(request)),
    width: request.width,
    height: request.height,
    steps: request.steps,
    cfg: request.cfg,
    ...(request.sampler ? { sampler: request.sampler } : {}),
    ...(request.scheduler ? { scheduler: request.scheduler } : {}),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
    character: request.character,
    ...(request.hiresFix ? {
      hiresFix: true,
      ...(request.hiresOnly ? { hiresOnly: true } : {}),
      ...(request.hiresOnly && request.hiresUpscaler === '4x-UltraSharp' && request.ultraSharpClassic
        ? { ultraSharpClassic: true } : {}),
      hiresScale: request.hiresScale ?? ANIMA_HIRES_PRESET.hiresScale,
      hiresDenoise: request.hiresDenoise ?? ANIMA_HIRES_PRESET.hiresDenoise,
      hiresSteps: request.hiresSteps ?? ANIMA_HIRES_PRESET.hiresSteps,
      hiresCfg: request.hiresCfg ?? ANIMA_HIRES_PRESET.hiresCfg,
      ...(request.hiresUpscaler ? { hiresUpscaler: request.hiresUpscaler } : {}),
    } : {}),
    ...(request.teaCache !== undefined ? { teaCache: request.teaCache } : {}),
    ...(request.teaCacheThresh !== undefined ? { teaCacheThresh: request.teaCacheThresh } : {}),
    ...(request.initImage ? { initImage: request.initImage } : {}),
    ...(request.maskImage ? { maskImage: request.maskImage } : {}),
    ...(request.maskPrompt ? { maskPrompt: request.maskPrompt } : {}),
    ...(request.maskPrompt && request.maskThreshold !== undefined ? { maskThreshold: request.maskThreshold } : {}),
    ...(request.denoisingStrength !== undefined ? { denoisingStrength: request.denoisingStrength } : {}),
    ...(request.growMaskBy !== undefined ? { growMaskBy: request.growMaskBy } : {}),
    ...(request.sketchControl ? { sketchControl: structuredClone(request.sketchControl) } : {}),
    ...(request.regions?.length ? { regions: structuredClone(request.regions) } : {}),
  }
}

type DrawingSizeModel = { sizes?: readonly string[]; capabilities?: { customSize?: AnimaSizeLimits } }

export function validCustomSize(width: number, height: number, limits: AnimaSizeLimits): boolean {
  const { min, max, step, maxPixels } = limits
  return [width, height].every(side => Number.isInteger(side) && side >= min && side <= max && side % step === 0)
    && width * height <= maxPixels
}

export function supportsDrawingSize(model: DrawingSizeModel | undefined, size: string): boolean {
  if (model?.sizes?.includes(size)) return true
  const custom = model?.capabilities?.customSize
  if (!custom) return !model?.sizes?.length
  const [width, height] = size.split('x').map(Number)
  return validCustomSize(width, height, custom)
}

/** If a desired size is unsupported, converge to the closest preset aspect ratio. */
export function closestSupportedSize(
  model: DrawingSizeModel | undefined,
  desired: string,
): string {
  const sizes = model?.sizes || []
  if (!sizes.length || supportsDrawingSize(model, desired)) return desired
  const [desiredWidth, desiredHeight] = desired.split('x').map(Number)
  if (!desiredWidth || !desiredHeight) return sizes[0]
  const desiredRatio = desiredWidth / desiredHeight
  return sizes.toSorted((left, right) => {
    const [leftWidth, leftHeight] = left.split('x').map(Number)
    const [rightWidth, rightHeight] = right.split('x').map(Number)
    return Math.abs(leftWidth / leftHeight - desiredRatio) - Math.abs(rightWidth / rightHeight - desiredRatio)
  })[0]
}
