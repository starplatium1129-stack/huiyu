import type { Scene } from '../types/scene'
import type { SceneBlueprint } from '../types/sceneBlueprint'
import type { DraftRandomVariation, PromptBuilderDraft } from './promptBuilderPersistence'
import { sceneShot, sceneLighting, sceneComposition, sceneColorMood } from './sceneInference.ts'
import { SHOT } from '../config/promptConstants.ts'
import { hasCameraPhrase, renderCameraProse } from './promptCamera.ts'
import { inferBlueprintLighting, renderLightingProse } from './promptLighting.ts'

export const hasVariableCamera = hasCameraPhrase

/** Re-evaluate against current controls, including manual edits after a roll. */
export function renderRandomVariationProse(prose: string, shot: string | null, lighting: string | null, sourceLighting: string | null): string {
  const shotText = SHOT.find(option => option.id === shot)?.prompt
  const result = shotText ? renderCameraProse(prose, [shotText]) : prose
  return renderLightingProse(result, sourceLighting, lighting)
}
import { DIRECTOR_CONTROL_KEYS, isManualDirectorValue } from './promptDirector.ts'
import type { DirectorControlSources } from '../types/promptDirector.ts'
import { inferBlueprintDecisions } from './popularBlueprintDecisions.ts'
import { wardrobeTokens } from './wardrobeContent.ts'
import { normalizeKey, tokenize } from './promptPrimitives.ts'
import { randomSceneWardrobe } from './randomSceneVariation.ts'

type Context = { char: string; sceneId: string | null; subject: unknown }
type Controls = { selections: { shot: string | null; lighting: string | null; emotion?: string[] }; directorSources?: DirectorControlSources; visualDescription: string }
type Source = {
  id: string; char?: string; characterId?: string; prompt?: string; promptTokens?: string[];
  animaCaption?: string; promptProse?: string; tags?: string[]; sceneTags?: string[];
  time?: string; timeOfDay?: string; lighting?: string; camera?: string; location?: string; action?: unknown
  weather?: string; negative?: string; negativeTokens?: string[]; nsfwTokens?: string[]; nsfwProse?: string
}

export const randomVariationContext = (value: Context): string => JSON.stringify([value.char, value.sceneId, value.subject])
export function randomVariationSource(value: Source | null, legacy = false): string {
  if (!value) return ''
  return JSON.stringify([value.id, value.char, value.characterId, value.promptTokens?.join(', ') ?? value.prompt ?? '',
    value.promptProse ?? value.animaCaption ?? '', value.sceneTags ?? value.tags ?? [],
    value.timeOfDay ?? value.time ?? '', value.lighting, value.camera, value.location, value.action,
    ...(value.promptProse === undefined || value.animaCaption === undefined ? [] : [value.animaCaption]),
    ...(legacy ? [] : [value.weather, value.negativeTokens ?? value.negative, value.nsfwTokens, value.nsfwProse])])
}
export function activeRandomVariation(variation: DraftRandomVariation | null, context: Context, source: Source | null) {
  if (!variation || variation.context !== randomVariationContext(context)) return null
  return variation.source === randomVariationSource(source) || variation.source === randomVariationSource(source, true) ? variation : null
}

export function withoutRandomOutfit(variation: DraftRandomVariation, source: Source | null,
  catalog: ReadonlyArray<{ en: string; cat: string }>): DraftRandomVariation {
  if (!variation.outfit.length) return variation
  // The overlay originally removed the scene's clothing and rewrote its caption.
  // Restore those inputs so a replacement, and later clearing it, use the authored wardrobe.
  const isWardrobe = randomSceneWardrobe(catalog)
  const restore = (authored: string[], retained: string[]) => {
    const keys = new Set(retained.map(normalizeKey))
    return authored.filter(token => keys.has(normalizeKey(token)) || isWardrobe(token))
  }
  return { ...variation,
    prompt: restore(source?.promptTokens ?? tokenize(source?.prompt ?? ''), tokenize(variation.prompt)).join(', '),
    tags: restore(source?.sceneTags ?? source?.tags ?? [], variation.tags),
    prose: source?.promptTokens ? source.promptProse ?? '' : source?.animaCaption ?? '', outfit: [] }
}

// The compiler's existing ASCII gate remains authoritative for user descriptions.
const userDescription = (text: string) => /^[\x20-\x7e]+$/.test(text.trim()) ? text.trim() : ''
export function variedStudioScene(source: Scene, variation: DraftRandomVariation, controls: Controls): Scene {
  const shot = isManualDirectorValue(controls.directorSources, 'shot', controls.selections.shot, sceneShot(source)) ? controls.selections.shot : null
  const lighting = isManualDirectorValue(controls.directorSources, 'lighting', controls.selections.lighting, sceneLighting(source)) ? controls.selections.lighting : null
  const prose = userDescription(controls.visualDescription) || renderRandomVariationProse(variation.prose, shot, lighting, sceneLighting(source))
  return { ...source, prompt: [variation.prompt, ...wardrobeTokens(variation.outfit)].filter(Boolean).join(', '), tags: variation.tags,
    animaCaption: prose, promptProse: source.promptProse && source.promptProse !== source.animaCaption
      ? userDescription(controls.visualDescription) || renderRandomVariationProse(source.promptProse, shot, lighting, sceneLighting(source)) : prose,
    camera: shot ? '' : source.camera, lighting: source.lighting || sceneLighting(source) || '',
    emotion: controls.selections.emotion?.length ? '' : source.emotion }
}
export function variedPopularScene(source: SceneBlueprint, variation: DraftRandomVariation, controls: Controls): SceneBlueprint {
  const inherited = inferBlueprintDecisions(source)
  const shot = isManualDirectorValue(controls.directorSources, 'shot', controls.selections.shot, inherited.shot) ? controls.selections.shot : null
  const lighting = isManualDirectorValue(controls.directorSources, 'lighting', controls.selections.lighting, inherited.lighting) ? controls.selections.lighting : null
  const userVisual = userDescription(controls.visualDescription)
  const prose = userVisual ? '' : renderRandomVariationProse(variation.prose, shot, lighting, inherited.lighting)
  return { ...source, promptTokens: variation.prompt.split(',').map(token => token.trim()).filter(Boolean),
    promptProse: prose, animaCaption: !userVisual && source.animaCaption !== undefined && source.animaCaption !== source.promptProse
      ? renderRandomVariationProse(source.animaCaption, shot, lighting, inherited.lighting) : prose,
    sceneTags: variation.tags, camera: shot ? '' : source.camera,
    lighting: source.lighting || inferBlueprintLighting(source) || '', mood: controls.selections.emotion?.length ? '' : source.mood }
}

export function sceneStyleBaseline(scene: Scene) {
  return { shot: sceneShot(scene), lighting: sceneLighting(scene), composition: sceneComposition(scene), colorMood: sceneColorMood(scene) }
}
export function hasEditedSceneStyle(draft: PromptBuilderDraft): boolean {
  const values = { ...draft.selections, colorMood: draft.colorMood }
  return Boolean(draft.randomVariation || draft.selections?.emotion?.length)
    || DIRECTOR_CONTROL_KEYS.some(key => isManualDirectorValue(draft.directorSources, key, values[key], draft.sceneStyleBaseline?.[key]))
}
