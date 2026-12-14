import { COMPOSITION, SHOT } from '../config/promptConstants.ts'
import { mutualGroupWithCategory } from './promptDiagnostics.ts'
import { isGarmentToken, isWardrobeContextTag, wardrobeTokens } from './wardrobeContent.ts'
import { isStableIdentityToken } from './interrogateReference.ts'
import type { DraftRandomVariation, PromptBuilderDraft } from './promptBuilderPersistence.ts'
import {
  lightingTokenId, hasCameraPhrase, renderCameraProse, inferBlueprintLighting,
  renderLightingProse,
} from './promptDirection.ts'
import { RANDOM_SETTINGS } from './randomSceneSettings.ts'
import type { Scene, SceneBlueprint } from '../types/scene'
import { sceneShot, sceneLighting, sceneComposition, sceneColorMood } from './sceneInference.ts'
import { DIRECTOR_CONTROL_KEYS, isManualDirectorValue, normalizeKey, tokenize } from './promptPrimitives.ts'
import type { DirectorControlSources } from '../types/prompt.ts'
import { inferBlueprintDecisions } from './popularScenePresentation.ts'

/** Authored rendering input, not search metadata or a character's recommended scene. */
export interface RandomSceneContext {
  source?: string
  prompt: string
  prose: string
  tags: string[]
  action: string
  time: string
  lighting: string | null
  shot: string | null
  rawLighting?: string
  camera?: string
  weather?: string
  otherProse?: string
  fixedTokens?: string[]
  composition?: string | null
  colorMood?: string | null
}

const key = (s: string) => normalizeKey(s).replace(/-/g, '_')
const motion = /(?:^|\b)(?:running|jogging|walking|swimming|cycling|dancing|jumping)(?:\b|$)|跑|行走|游泳|骑|跳舞|跳跃/i
const wardrobeClause = /\b(?:wearing|dressed in)\s+([^,;.]+)/gi
const garmentWords = (text: string) => (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(isGarmentToken)
const hasEmbeddedWardrobe = (text: string) => tokenize(text).some(token => !isGarmentToken(key(token))
  && /(?:^|_)(?:wearing|dressed|uniform|dress|shirt|skirt|coat)(?:_|$)/.test(key(token)))

/** Only independent wardrobe clauses are replaceable. Unknown prose is retained. */
export function canVarySceneOutfit(scene: RandomSceneContext): boolean {
  if (scene.otherProse || scene.fixedTokens?.length || scene.prompt.includes('\n') || hasEmbeddedWardrobe(scene.prompt)) return false
  if (/\b(?:nude|naked|topless|bottomless|unclothed|undressed)\b/i.test([scene.prompt, scene.prose].join(' ').replace(/_/g, ' '))) return false
  let unsafe = false
  const clothingWords = new Set(tokenize(scene.prompt).filter(token => isGarmentToken(key(token)))
    .flatMap(token => key(token).split('_')).concat(['a', 'an', 'the', 'her', 'and']))
  const rest = scene.prose.replace(wardrobeClause, (match, clause: string) => {
    if (!garmentWords(clause).length || (clause.toLowerCase().match(/[a-z]+/g) ?? []).some(word => !clothingWords.has(word))) {
      unsafe = true
      return match
    }
    return ''
  })
  return !unsafe && garmentWords(rest).length === 0
}

function sceneTimeBand(scene: RandomSceneContext): 'night' | 'day' | 'evening' | null {
  const text = `${scene.time} ${scene.tags.join(' ')} ${scene.prompt} ${scene.prose} ${scene.otherProse ?? ''}`.toLowerCase().replace(/_/g, ' ')
  if (/\b(?:night|midnight|moonlight)\b|夜|月光/.test(text)) return 'night'
  if (/\b(?:sunset|dusk|evening|golden hour)\b|黄昏|夕阳|傍晚|落日/.test(text)) return 'evening'
  if (/\b(?:morning|day|daytime|daylight|noon|afternoon)\b|白天|日间|清晨|上午|正午|午后/.test(text)) return 'day'
  return null
}

export function randomSceneLightOptions(scene: RandomSceneContext): string[] {
  if (scene.lighting) return [scene.lighting]
  // An unmapped emitter (e.g. a projector) is still an authored light.
  const text = [scene.prompt, scene.prose, scene.otherProse, scene.weather, ...scene.tags, ...(scene.fixedTokens ?? [])].join(' ').replace(/_/g, ' ').toLowerCase()
  const known = tokenize(scene.prompt).map(lightingTokenId).find(Boolean)
  if (known) return [known]
  if (scene.rawLighting || /light|lit\b|glow|\blamp|\bsun\b|\bneon\b|光|灯/.test(text)) return []
  const band = sceneTimeBand(scene)
  const facts = new Set([...tokenize(scene.prompt), ...scene.tags].map(key))
  const settings = RANDOM_SETTINGS.filter(setting => facts.has(setting.tags[0]))
  const indoor = facts.has('indoors') || /\b(?:room|interior)\b/.test(text)
    || settings.some(setting => ['window', 'lantern'].includes(setting.lighting) && !setting.tags.includes('lantern'))
  const cloudy = /rain|overcast|cloudy|snow|阴|雨|雪/.test(text)
  if (band === 'night') return indoor || cloudy ? ['lantern'] : ['moon']
  if (indoor || /window|窗/.test(text)) return ['window']
  if (cloudy) return ['overcast']
  if (band === 'evening') return ['golden']
  if (band === 'day' || /clear sky|sunny|晴/.test(text)) return ['back']
  return settings.length ? [...new Set(settings.map(setting => setting.lighting))] : ['back']
}

export function sceneAllowsAction(scene: RandomSceneContext, token: string): boolean {
  const authored = tokenize(scene.prompt).map(key)
  if (authored.includes(key(token))) return true
  // Explicit action/prose can encode occupied hands and props absent from tags.
  // Preserve these relationships rather than claiming to parse arbitrary prose.
  if (scene.action || scene.prose || scene.otherProse || scene.fixedTokens?.length || scene.prompt.includes('\n') || motion.test(scene.prompt)) return false
  const poses = authored.map(mutualGroupWithCategory).filter(hit => hit?.category === 'pose')
  const hit = mutualGroupWithCategory(token)
  if (poses.length) return hit?.category === 'pose' && poses.some(pose => pose?.group === hit.group)
  return true
}

const cameraKeys = new Set(SHOT.filter(option => !['turn', 'over'].includes(option.id)).map(option => key(option.prompt ?? '')))
const compositionKeys = new Set(COMPOSITION.map(option => key(option.prompt ?? '')))

export function randomSceneWardrobe(catalog: ReadonlyArray<{ en: string; cat: string }>) {
  const clothing = new Set(catalog.filter(tag => tag.cat === 'Clothing').flatMap(tag => tokenize(tag.en).map(key)))
  return (token: string): boolean => {
    const normalized = key(token)
    if (/^(?:holding|carrying)_/.test(normalized) || ['umbrella', 'blanket', 'pillow', 'whipped_cream'].includes(normalized)) return false
    return !isWardrobeContextTag(normalized) && !isStableIdentityToken(normalized)
      && (isGarmentToken(normalized) || clothing.has(normalized) || mutualGroupWithCategory(normalized)?.category === 'outfit')
  }
}

/** Remove known replaceable fields only; unknown relationship tokens survive. */
export function sceneVariationOverlay(scene: RandomSceneContext | undefined, outfit: string[],
  catalog: ReadonlyArray<{ en: string; cat: string }>, replaceShot: boolean, replaceComposition: boolean): DraftRandomVariation {
  if (!scene) return { context: '', source: '', prompt: '', prose: '', tags: [], outfit: [...outfit] }
  const isWardrobe = randomSceneWardrobe(catalog)
  const variable = (token: string) => {
    const normalized = key(token)
    if (isStableIdentityToken(normalized) || ['looking_back', 'selfie'].includes(normalized)) return false
    if (outfit.length && isWardrobe(token)) return true
    return (replaceShot && cameraKeys.has(normalized)) || (replaceComposition && compositionKeys.has(normalized))
  }
  const prompt = scene.prompt.split('\n').map(line => tokenize(line).filter(token => !variable(token)).join(', ')).join('\n')
  let prose = scene?.prose ?? ''
  if (outfit.length) prose = prose.replace(wardrobeClause, `wearing ${outfit.map(token => token.replace(/_/g, ' ')).join(', ')}`)
  return { context: '', source: scene.source ?? JSON.stringify([scene.prompt, scene.prose, scene.tags]), prompt,
    prose, tags: scene.tags.filter(token => !variable(token)), outfit: [...outfit] }
}

export const hasVariableCamera = hasCameraPhrase

/** Re-evaluate against current controls, including manual edits after a roll. */
function renderRandomVariationProse(prose: string, shot: string | null, lighting: string | null, sourceLighting: string | null): string {
  const shotText = SHOT.find(option => option.id === shot)?.prompt
  const result = shotText ? renderCameraProse(prose, [shotText]) : prose
  return renderLightingProse(result, sourceLighting, lighting)
}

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
  catalog: ReadonlyArray<{ en: string; cat: string }>, remaining: string[] = []): DraftRandomVariation {
  if (!variation.outfit.length) return variation
  const prose = source?.promptTokens ? source.promptProse ?? '' : source?.animaCaption ?? ''
  if (remaining.length) {
    // Rebuild the clause from the authored text. A deleted chip must not live on
    // in the generated caption, even when some of the same outfit is retained.
    return { ...variation, outfit: remaining,
      prose: prose.replace(wardrobeClause, `wearing ${remaining.map(token => token.replace(/_/g, ' ')).join(', ')}`) }
  }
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
    prose, outfit: [] }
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
