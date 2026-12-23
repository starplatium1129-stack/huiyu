import type { VideoCtxPayload, VideoDraftPayload, StagedScenarioAct, ShotsDraftPayload, ShotsDraftShot } from '@/types/videoDraft'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { readFirstFrameRequest, validVideoDriverName } from '@/application/studio/videoInputs'
import type { FirstFrameRequest, VideoDriver } from '@/types/generation'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import { videoPromptDraftModes, videoVisualSlots, type VideoPromptDrafts, type VideoPromptRecipe } from '../../types/videoPrompt'

type RecordValue = Record<string, unknown>
function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(tStorageRuntime('vdInvalidRecord'))
  return value as RecordValue
}
function text(value: unknown, fallback = ''): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new Error(tStorageRuntime('vdInvalidText'))
  return value
}
function number(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(tStorageRuntime('vdInvalidTime'))
  return value
}
function choice<T extends string | number>(value: unknown, values: readonly T[], fallback: T): T {
  if (value === undefined) return fallback
  if (!values.includes(value as T)) throw new Error(tStorageRuntime('vdUnknownOption'))
  return value as T
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error(tStorageRuntime('vdInvalidList'))
  return value
}
function origin(value: unknown) {
  if (value !== undefined) {
    const v = object(value)
    for (const [key, limit] of [['outfitId', 200], ['outfitProse', 2000]] as const) {
      if (v[key] !== undefined && (typeof v[key] !== 'string' || v[key].length > limit)) throw new Error(tStorageRuntime('vdInvalidCostumeSource'))
    }
  }
  const result = readStoryOrigin(value)
  if (value !== undefined && !result) throw new Error(tStorageRuntime('vdInvalidScriptSource'))
  return result
}
function identity(value: unknown): string {
  const id = text(value)
  if (!id) throw new Error(tStorageRuntime('vdMissingId'))
  return id
}
const nullableText = (value: unknown) => value == null ? null : text(value)
const cameras = ['still', 'push', 'pull', 'pan', 'orbit'] as const
const motions = ['subtle', 'natural', 'expressive'] as const
const durations = [3, 5, 10, 15] as const
function dimensions(v: RecordValue) {
  return { aspectRatio: choice(v.aspectRatio, ['landscape', 'portrait', 'square', 'original'], 'landscape'),
    quality: choice(v.quality, ['fast', 'standard', 'fine'], 'standard'), steps: choice(v.steps, [4, 8], 8),
    updatedAt: number(v.updatedAt, 0) }
}
function referenceImages(value: unknown, limit: number) {
  const images = list(value)
  if (images.length > limit) throw new Error(tStorageRuntime('vdTooManyRefs'))
  return images.map(value => {
    const image = object(value)
    return { imageId: identity(image.imageId), name: text(image.name) }
  })
}
function promptRecipes(value: unknown): VideoPromptDrafts {
  const stored = object(value)
  const drafts: VideoPromptDrafts = {}
  for (const mode of videoPromptDraftModes) {
    if (stored[mode] === undefined) continue
    const source = object(stored[mode])
    const recipe: VideoPromptRecipe = {}
    for (const slot of videoVisualSlots) {
      if (source[slot] !== undefined) recipe[slot] = identity(source[slot])
    }
    if (source.audio !== undefined) {
      const audio = object(source.audio)
      const dialogue = text(audio.dialogue)
      if (dialogue.length > 300) throw new Error(tStorageRuntime('vdDialogueTooLong'))
      const language = choice(audio.language, ['', 'en', 'zh', 'ja'], '')
      recipe.audio = {
        ...(audio.sound === undefined ? {} : { sound: identity(audio.sound) }),
        ...(audio.music === undefined ? {} : { music: identity(audio.music) }),
        ...(dialogue ? { dialogue } : {}),
        ...(language ? { language } : {}),
      }
    }
    drafts[mode] = recipe
  }
  return drafts
}
function shot(value: unknown): ShotsDraftShot {
  const v = object(value)
  const submission = v.submission === undefined ? undefined : object(v.submission)
  if (submission && (!text(submission.batchId) || !Number.isSafeInteger(submission.shotIndex) || Number(submission.shotIndex) < 0)) throw new Error(tStorageRuntime('vdInvalidShotId'))
  return {
    prompt: text(v.prompt), dialogue: text(v.dialogue), shotSize: choice(v.shotSize, ['', 'wide', 'medium', 'closeup'], ''),
    camera: choice(v.camera, cameras, 'still'), motion: choice(v.motion, motions, 'subtle'),
    duration: choice(v.duration, durations, 5), seedText: text(v.seedText), cast: text(v.cast), imageId: text(v.imageId),
    storyOrigin: origin(v.storyOrigin),
    ...(v.firstFramePrompt === undefined ? {} : { firstFramePrompt: text(v.firstFramePrompt) }),
    ...(v.firstFrameRequest === undefined ? {} : { firstFrameRequest: readFirstFrameRequest(v.firstFrameRequest as FirstFrameRequest) }),
    ...(submission ? { submission: { batchId: text(submission.batchId), shotIndex: Number(submission.shotIndex) } } : {}),
    ...Object.fromEntries(['submissionToken', 'importSourceImageId', 'importSourceActId'].flatMap(key => v[key] === undefined ? [] : [[key, identity(v[key])]])),
  }
}
export const videoDraftCodec = {
  context(value: unknown): VideoCtxPayload {
    const v = object(value), imageId = text(v.imageId)
    if (!imageId) throw new Error(tStorageRuntime('vdMissingImageId'))
    return { imageId, prompt: text(v.prompt), story: text(v.story), characterId: text(v.characterId),
      blueprintId: nullableText(v.blueprintId), outfitId: nullableText(v.outfitId), sceneId: nullableText(v.sceneId), storyOrigin: origin(v.storyOrigin) }
  },
  contexts(value: unknown): VideoCtxPayload[] { return list(value).map(videoDraftCodec.context) },
  acts(value: unknown): StagedScenarioAct[] {
    return list(value).map(value => {
      const v = object(value)
      if (!text(v.characterId)) throw new Error(tStorageRuntime('vdMissingCharacterId'))
      return { prompt: text(v.prompt), characterId: text(v.characterId), dialogue: text(v.dialogue),
        shotSize: choice(v.shotSize, ['wide', 'medium', 'closeup'], 'medium'),
        camera: choice(v.camera, cameras, 'still'), motion: choice(v.motion, motions, 'subtle'),
        duration: choice(v.duration, durations, 3), storyOrigin: origin(v.storyOrigin),
        ...(v.importId === undefined ? {} : { importId: identity(v.importId) }) }
    })
  },
  video(value: unknown): VideoDraftPayload {
    const v = object(value)
    if (typeof v.mode !== 'string' || typeof v.prompt !== 'string') throw new Error(tStorageRuntime('vdMissingModeOrPrompt'))
    let driver: VideoDriver | undefined
    if (v.driver !== undefined) {
      const source = object(v.driver)
      if ((source.kind !== 'audio' && source.kind !== 'video') || !validVideoDriverName(source.kind, text(source.name))) {
        throw new Error(tStorageRuntime('vdInvalidDriverRef'))
      }
      driver = { kind: source.kind, name: text(source.name), label: text(source.label) }
    }
    return { ...dimensions(v), mode: choice(v.mode, ['text', 'image', 'first-last-frame', 'reference', 'shots'], 'text'),
      wanResolution: choice(v.wanResolution, [480, 720] as const, 480),
      prompt: text(v.prompt), negative: text(v.negative), modelId: text(v.modelId),
      ...(v.promptRecipes === undefined ? {} : { promptRecipes: promptRecipes(v.promptRecipes) }),
      nativeH3Steps: choice(v.nativeH3Steps, ['auto', 2, 4, 8, 20] as const, 'auto'),
      videoAttention: choice(v.videoAttention, ['auto', 'sdpa', 'sage', 'flash2', 'h3-sol', 'h3-sla', 'h3-fused'] as const, 'auto'),
      h3LightVae: v.h3LightVae !== false,
      ...(driver ? { driver } : {}),
      camera: choice(v.camera, cameras, 'still'), motion: choice(v.motion, motions, 'subtle'),
      duration: choice(v.duration, [2, ...durations], 5), seedText: text(v.seedText), videoImageId: text(v.videoImageId), lastFrameImageId: text(v.lastFrameImageId),
      ...(v.referenceImages === undefined ? {} : { referenceImages: list(v.referenceImages).slice(0, 9).map(value => {
        const image = object(value)
        return { imageId: identity(image.imageId), name: text(image.name) }
      }) }),
      ...(v.importSourceImageId === undefined ? {} : { importSourceImageId: identity(v.importSourceImageId) }) }
  },
  shots(value: unknown): ShotsDraftPayload {
    const v = object(value)
    if (v.linkLastFrame !== undefined && typeof v.linkLastFrame !== 'boolean') throw new Error(tStorageRuntime('vdInvalidLinkOption'))
    return { ...dimensions(v), linkLastFrame: v.linkLastFrame !== false, identityCard: text(v.identityCard),
      nativeH3Steps: choice(v.nativeH3Steps, ['auto', 2, 4, 8] as const, 'auto'),
      h3LightVae: v.h3LightVae !== false,
      cards: list(v.cards).map(value => { const card = object(value); return { label: text(card.label), characterId: text(card.characterId), outfitId: text(card.outfitId),
        ...(card.outfitProseOverride === undefined ? {} : { outfitProseOverride: text(card.outfitProseOverride) }),
        ...(card.referenceImages === undefined ? {} : { referenceImages: referenceImages(card.referenceImages, 4) }) } }),
      shots: list(v.shots).map(shot),
      ...(v.scenarioImportReceipts === undefined ? {} : { scenarioImportReceipts: list(v.scenarioImportReceipts).map(identity) }) }
  },
}
/** Keep media-reference fields at the root for backup/cleanup readers. */
export function decodeVideoDraft<T>(raw: string, decode: (value: unknown) => T): T {
  const value: unknown = JSON.parse(raw)
  if (value && typeof value === 'object' && !Array.isArray(value) && '_videoDraftVersion' in value) {
    if (value._videoDraftVersion !== 1) throw new Error(tStorageRuntime('vdNewerVersion'))
  }
  return decode(value)
}
