import { kreaStyleSnapshot } from '@/utils/kreaStyleSelection'
import type {
  ArtworkSaveSnapshot,
  GeneratedArtworkInput,
  LegacyArtworkDefaults,
  SaveGeneratedArtworkDependencies,
  SaveGeneratedArtworkResult,
} from './artworkSaveInput'
import { parseOutfitOverride } from '@/utils/wardrobeFilter'
import { readStoryOrigin } from '@/utils/artworkNavigation'
import { DIRECTOR_CONTROL_KEYS, normalizeDirectorSources } from '@/utils/promptPrimitives'
import type { HistoryEntry } from '@/types/prompt'

const detached = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

function assembleRecord(
  entry: GeneratedArtworkInput,
  defaults: LegacyArtworkDefaults,
  imageId: string,
  measured: { width: number | null; height: number | null },
  now: number,
  id: number,
  normalizeStyles: (value: unknown) => string[],
): HistoryEntry {
  const currentSubject = defaults.subject
  const isPopular = currentSubject.kind === 'popular'
  const recordedLora = Boolean(entry.lora || entry.loraId || entry.loras?.length)
  return {
    id, timestamp: now, storyOrigin: readStoryOrigin(entry.storyOrigin),
    character: entry.character ?? defaults.character,
    scene: isPopular ? (currentSubject.blueprintId ?? null) : (entry.scene !== undefined ? entry.scene : defaults.scene),
    sceneTitle: entry.sceneTitle !== undefined ? entry.sceneTitle : defaults.sceneTitle,
    story: entry.story ?? defaults.story,
    visualDescription: entry.visualDescription ?? defaults.visualDescription,
    prompt: entry.prompt, negative: entry.negative ?? '', seed: entry.seed ?? defaults.seed,
    negativeCustom: entry.negativeCustom,
    emotion: [...(entry.emotion ?? defaults.emotion)],
    shot: entry.shot !== undefined ? entry.shot : defaults.shot,
    lighting: entry.lighting !== undefined ? entry.lighting : defaults.lighting,
    composition: entry.composition !== undefined ? entry.composition : defaults.composition,
    colorMood: entry.colorMood !== undefined ? entry.colorMood : defaults.colorMood,
    directorSources: entry.directorSources !== undefined ? normalizeDirectorSources(entry.directorSources)
      : DIRECTOR_CONTROL_KEYS.every(key => entry[key] === undefined) ? normalizeDirectorSources(defaults.directorSources) : undefined,
    manual_tags: [...(entry.manual_tags ?? defaults.manual_tags)],
    lora: (entry.lora !== undefined ? entry.lora : isPopular ? entry.loraId : defaults.lora) || null,
    cfg: entry.cfg ?? defaults.cfg, steps: entry.steps ?? defaults.steps,
    sampler: entry.sampler ?? defaults.sampler, scheduler: entry.scheduler ?? defaults.scheduler,
    checkpoint: entry.model ?? defaults.model, size: entry.size ?? defaults.size,
    engine: entry.engine ?? 'sd', profile: entry.profile ?? '', model: entry.model ?? defaults.model,
    provider: entry.provider,
    loraId: entry.loraId ?? null, loraStrength: entry.loraStrength ?? null,
    loras: Object.freeze((entry.loras ?? []).map(lora => Object.freeze({ id: lora.id, strength: lora.strength }))),
    hiresFix: entry.hiresFix ?? defaults.hiresFix, hiresScale: entry.hiresScale ?? defaults.hiresScale,
    hiresUpscaler: entry.hiresUpscaler ?? defaults.hiresUpscaler, hiresSteps: entry.hiresSteps ?? defaults.hiresSteps,
    hiresDenoise: entry.hiresDenoise ?? defaults.hiresDenoise, faceDetailer: entry.faceDetailer ?? defaults.faceDetailer,
    sketchControl: entry.sketchControl ? { ...entry.sketchControl } : undefined,
    sketchControlModel: entry.sketchControlModel ? { ...entry.sketchControlModel } : undefined,
    regions: entry.regions?.map(region => ({ ...region })),
    width: measured.width, height: measured.height,
    rating: {}, favorite: false, notes: '', image_id: imageId, image_url: '',
    version: 1, parent_id: entry.parentId ?? null, project: entry.project ?? defaults.project,
    subject: isPopular ? 'popular' : 'studio',
    characterId: isPopular ? currentSubject.characterId : entry.leadCast?.source === 'custom' ? entry.leadCast.characterId : entry.coStars?.length ? entry.characterId ?? entry.character : undefined,
    coStars: entry.coStars, castFormation: entry.castFormation, castInteraction: entry.castInteraction, leadCast: entry.leadCast, leadPosition: entry.leadPosition, coStarIds: entry.coStarIds,
    referenceInput: entry.referenceInput,
    outfitId: isPopular ? currentSubject.outfitId : undefined,
    outfitExplicit: isPopular ? entry.outfitExplicit ?? currentSubject.outfitExplicit : undefined,
    outfitOverride: isPopular || entry.coStars?.length ? parseOutfitOverride(entry.outfitOverride) : undefined,
    blueprintId: isPopular ? currentSubject.blueprintId : undefined,
    noLora: entry.noLora ?? (isPopular && !recordedLora), ...kreaStyleSnapshot(entry),
    ...(entry.kreaStyleRecipeId !== undefined ? { kreaStyleRecipeId: entry.kreaStyleRecipeId } : {}),
    artistStyleIds: normalizeStyles(entry.artistStyleIds ?? defaults.artistStyleIds),
  }
}

/** Direct single-pass artwork persistence: store image -> append record -> clean up image on failure. */
export function saveArtworkSnapshot(
  snapshot: ArtworkSaveSnapshot,
  deps: SaveGeneratedArtworkDependencies,
): Promise<SaveGeneratedArtworkResult> {
  const { entry, defaults } = snapshot
  return deps.withStaging(async () => {
    let imageId = ''
    let operationId = ''
    try {
      imageId = await deps.putImage(entry.blob)
      void deps.cacheThumbnail(imageId, entry.blob).catch(() => {})
      const measured = await deps.measureBlob(entry.blob)
      const now = deps.now()
      const id = deps.nextId(now)
      const assembled = assembleRecord(entry, defaults, imageId, measured, now, id, deps.normalizeArtistStyleIds)
      operationId = `artwork:${String(id)}`
      if (entry.beforeAppend) {
        await entry.beforeAppend({ operationId, entry: detached(assembled) })
      }
      await deps.appendArtwork(detached(assembled))
      return { ok: true, entry: detached(assembled) }
    } catch (error) {
      if (!imageId) {
        return { ok: false, error, operationId, cleanup: { status: 'not-needed' as const } }
      }
      try {
        await deps.deleteImage(imageId)
        return { ok: false, error, operationId, cleanup: { status: 'completed' as const, imageId } }
      } catch (cleanupError) {
        console.warn('[artwork] owned image cleanup failed', { operationId, imageId })
        return { ok: false, error, operationId, cleanup: { status: 'failed' as const, imageId, error: cleanupError } }
      }
    }
  })
}
