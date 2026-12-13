import { directModels } from '../../../types/direct-models.mts'
import type { EngineId } from '../../../types/engine-manifest.mts'
import type { VideoDefaults, VideoModelStatus, VideoMode } from '../../types/videoModels'
import { isRecord } from '../../utils/dataRecords.ts'

export const REFERENCE_VIDEO_MODEL = 'minimax-h3-ref2va'
export const WAN_A14B_VIDEO_MODEL = 'wan2.2-i2v-a14b-gguf'

const isText = (value: unknown): value is string => typeof value === 'string'
export function isVideoDuration(value: unknown): value is Exclude<VideoDefaults['duration'], 2> {
  return value === 3 || value === 5 || value === 10 || value === 15
}
export const isModelDuration = (value: unknown) => value === 2 || isVideoDuration(value)

// The wire format currently accepts just one non-turbo reference preset.
export function isReferenceSteps(value: unknown): value is 20 {
  return value === 20 && value === directModels[REFERENCE_VIDEO_MODEL].steps
}

const controls = {
  'minimax-h3': 'h3',
  [REFERENCE_VIDEO_MODEL]: 'reference',
  [WAN_A14B_VIDEO_MODEL]: 'wan',
} as const satisfies Partial<Record<EngineId, string>>

// Older runtimes omit these flags. A driving audio track is input, not generated sound.
export function videoPromptCapabilities(id: string, model: VideoModelStatus | null) {
  const spec = Object.hasOwn(directModels, id) ? directModels[id as keyof typeof directModels] : undefined
  const video: { audio?: boolean; negative?: boolean; drivingInput?: string } | undefined =
    spec && 'media' in spec && spec.media === 'video' ? spec : undefined
  const audio = model?.supportsGeneratedAudio ?? (video?.audio === true && video.drivingInput == null)
  return {
    audio,
    dialogueAndMusic: audio && id !== 'kandinsky-6-lite-distill',
    negative: model?.supportsNegative ?? video?.negative ?? true,
  }
}

function supportsControls(value: Record<string, unknown>, id: string) {
  const adapter = Object.hasOwn(controls, id) ? controls[id as keyof typeof controls] : undefined
  const steps = value.turboSteps
  return (steps === undefined || adapter !== undefined && Array.isArray(steps)
    && steps.every(step => step === 4 || step === 8 || step === 2 && adapter === 'h3' && value.h3Dwd === true)
    && new Set(steps).size === steps.length)
    && (value.h3LightVae === undefined || (adapter === 'h3' || adapter === 'reference') && typeof value.h3LightVae === 'boolean')
    && (value.h3StandardSteps === undefined || adapter === 'reference' && isReferenceSteps(value.h3StandardSteps))
    && (value.h3HdCanvases === undefined || adapter === 'reference' && isRecord(value.h3HdCanvases)
      && ['landscape', 'portrait', 'square'].every(key => {
        const size = (value.h3HdCanvases as Record<string, unknown>)[key]
        return Array.isArray(size) && size.length === 2 && size.every(n => Number.isSafeInteger(n) && n > 0)
      }))
    && (value.h3Dwd === undefined || adapter === 'h3' && typeof value.h3Dwd === 'boolean')
}

function isVideoModelStatus(value: unknown): value is VideoModelStatus {
  if (!isRecord(value)) return false
  return isText(value.id) && value.id.trim().length > 0 && isText(value.label) && isText(value.family) && isText(value.tier)
    && (value.engine === undefined || value.engine === 'sd-cpp')
    && isText(value.summary) && typeof value.executable === 'boolean' && typeof value.available === 'boolean'
    && isText(value.reason) && Array.isArray(value.modes)
    && value.modes.every((mode: unknown) => isText(mode) && ['text', 'image', 'first-last-frame', 'reference'].includes(mode))
    && (value.durations === undefined || Array.isArray(value.durations) && value.durations.length > 0 && value.durations.every(isModelDuration))
    && (value.qualities === undefined || Array.isArray(value.qualities) && value.qualities.length > 0 && value.qualities.every(id => ['fast', 'standard', 'fine'].includes(id)))
    && (value.supportsNegative === undefined || typeof value.supportsNegative === 'boolean')
    && (value.supportsGeneratedAudio === undefined || typeof value.supportsGeneratedAudio === 'boolean')
    && supportsControls(value, value.id)
    && (value.drivingInput === undefined || value.drivingInput === 'audio' || value.drivingInput === 'video')
    && (value.attentionModes === undefined || Array.isArray(value.attentionModes) && value.attentionModes.length > 0
      && value.attentionModes.every(mode => ['auto', 'sdpa', 'sage', 'flash2', 'h3-sol', 'h3-sla', 'h3-fused'].includes(mode)))
    && (value.canvases == null || isRecord(value.canvases) && Object.values(value.canvases).every(size =>
      Array.isArray(size) && size.length === 2 && size.every(n => Number.isSafeInteger(n) && n > 0)))
    && Array.isArray(value.requirements) && value.requirements.every(isText)
    && Array.isArray(value.missing) && value.missing.every(isText)
}

export function readVideoModels(rows: readonly unknown[]) {
  const models = rows.filter(isVideoModelStatus)
  return { models, incompatibleModelCount: rows.length - models.length }
}

export function bestVideoModel(models: readonly VideoModelStatus[], mode: VideoMode | 'shots', excludeId?: string) {
  const candidates = models.filter(model => model.executable && model.id !== excludeId
    && (mode === 'shots' ? model.id === 'minimax-h3' : model.modes.includes(mode)))
  return candidates.find(model => model.available && !model.drivingInput)
    ?? candidates.find(model => model.available)
    ?? candidates.find(model => !model.drivingInput)
    ?? candidates[0]
}
