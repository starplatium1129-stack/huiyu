import type { ResolvedStyle } from '../config/kreaStyleRecipes.ts'
import type { Scene } from '../types/scene'
import type { DirectorControlSources, MossLayoutSide, DraftOutfitOverride } from '../types/prompt.ts'
import { CHAR_PROMPT, STUDIO_PROMPT_SUBJECTS, SHOT, LIGHTING, COMPOSITION, COLOR_MOODS } from '../config/promptConstants.ts'
import {
  assembleNegative, characterControlTokens, isManualR18Tags, profileRatingTag,
  sceneRating, sceneSupportsCharacter, sceneTemplateText, tokenize, type ModelProfile,
} from './promptPolicy.ts'
import { sceneComposition, sceneLighting, sceneShot, sceneColorMood } from './sceneInference.ts'
import { createPromptPlan, plainEnglish, renderPromptPlan } from './promptCompiler.ts'
import { tagKey } from './animaPromptOrder.ts'
import { isManualDirectorValue } from './promptPrimitives.ts'
import { actionPhrase, normalizeProseKey } from './promptPhraseTables.ts'
import { renderMossDrawingPrompt } from './mossPrompt.ts'

function studioDualSubject(template: string): {
  subjectProse: string; scenePrompt: string; subjects?: { caption: string; side?: MossLayoutSide }[]
} {
  const blocks = [...template.matchAll(/\(((?:ayachi_nene|shiki_natsume)[^()]*)\)/g)]
  const names: Record<string, string> = { ayachi_nene: 'Ayachi Nene', shiki_natsume: 'Shiki Natsume' }
  const subjects = blocks.flatMap(match => {
    const tokens = match[1].split(',').map(token => token.trim()).filter(Boolean)
    const identity = normalizeProseKey(tokens[0])
    const name = names[identity]
    if (!name) return []
    const position = tokens.map(normalizeProseKey).find(key => key === `${identity}_on_left` || key === `${identity}_on_right`)
    const side = position ? (position.endsWith('_left') ? 'left' : 'right') : undefined
    const details = tokens.filter(token => {
      const key = normalizeProseKey(token)
      return key !== identity && key !== position
    }).map(actionPhrase).filter(Boolean)
    return [{ name, side, caption: `${name}${side ? ` on the ${side}` : ''}: ${details.join(', ')}` } as const]
  })
  if (subjects.length !== 2 || !subjects.some(subject => subject.name === 'Ayachi Nene')
    || !subjects.some(subject => subject.name === 'Shiki Natsume')) {
    return {
      subjectProse: 'Two women: Ayachi Nene with white hair, purple eyes, an ahoge and pink hair ribbons; Shiki Natsume with black hair, golden-yellow eyes, two red hairclips and a mole beneath one eye',
      scenePrompt: template,
    }
  }
  let scenePrompt = template
  for (const block of blocks) scenePrompt = scenePrompt.replace(block[0], '')
  return { subjectProse: subjects.map(subject => subject.caption).join('. '), scenePrompt, subjects }
}
import { sanitizeOutfitOverride, wardrobeProse, wardrobeTokens } from './wardrobeContent.ts'
import type { InterrogateAssistLayout } from '../types/generation.ts'
import { studioSceneWithOutfit, withoutSuppressedOutfitTags } from './outfitReplacement.ts'
import { tUtilsDrawing } from '../i18n/utilsDrawing.ts'

export interface PromptLoraMetadata {
  id?: string
  name?: string
  prompt_contract?: unknown
}

export interface StudioPromptOptions {
  character: string
  scene: Scene | null
  engine: 'anima' | 'krea2' | 'moss'
  profile?: ModelProfile | null
  activeLoras?: Record<string, string>
  loraMeta?: readonly PromptLoraMetadata[]
  identity?: string
  /** Explicit replacement controls, e.g. an adopted reference outfit. */
  controls?: string[]
  outfitOverride?: DraftOutfitOverride | null
  manual?: string[]
  emotion?: string[]
  shot?: string | null
  lighting?: string | null
  composition?: string | null
  directorSources?: DirectorControlSources
  palette?: string[]
  artistTags?: string[]
  artistProse?: string
  style?: ResolvedStyle | null
  visualDescription?: string
  backgroundProse?: string
  referenceLayout?: InterrogateAssistLayout | null
  negativeCustom?: string
  matureTokens?: ReadonlySet<string>
}

/** The same selected LoRA contract applies to editing, batch recipes and content previews. */
export function studioPromptProfile(
  base: ModelProfile | null, engine: string, activeLoras: Record<string, string> = {},
  metadata: readonly PromptLoraMetadata[] = [],
): ModelProfile | null {
  if (!base || engine !== 'anima') return base
  const selected = Object.values(activeLoras).filter(Boolean)
  const contracts = metadata.filter(meta => selected.some(id =>
    meta.id === id || meta.name === id || meta.id?.includes(id) || meta.name?.includes(id)))
    .flatMap(meta => meta.prompt_contract && typeof meta.prompt_contract === 'object'
      ? [meta.prompt_contract as { exact_tokens?: unknown; exact_prefixes?: unknown }] : [])
  if (!contracts.length) return base
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  return {
    ...base,
    exact_tokens: [...new Set([...(base.exact_tokens || []), ...contracts.flatMap(c => strings(c.exact_tokens))])],
    exact_prefixes: [...new Set([...(base.exact_prefixes || []), ...contracts.flatMap(c => strings(c.exact_prefixes))])],
  }
}

export function studioSubjectProse(character: string): string {
  if (character === 'nene') return 'Ayachi Nene is the only prominent character, a woman with white hair, purple eyes, an ahoge, and pink hair ribbons'
  if (character === 'natsume') return 'Shiki Natsume is the only prominent character, a woman with black hair, golden-yellow eyes, two red hairclips, and a small mole beneath one eye'
  return ''
}

/** Resolve the scene once, then pass all authored context to the public renderer. */
export function buildStudioPromptPlan(options: StudioPromptOptions) {
  const { character, engine } = options
  const override = sanitizeOutfitOverride(options.outfitOverride)
  const manual = withoutSuppressedOutfitTags(options.manual || [], override)
  const manualAdult = isManualR18Tags([...manual, ...(override?.tokens || [])], options.matureTokens)
  const supported = options.scene && sceneSupportsCharacter(options.scene, character) ? options.scene : null
  const originalScene: Scene | null = manualAdult
    ? { ...(supported || { id: 'custom_r18', title: tUtilsDrawing('customR18Title'), prompt: '', tags: [], negative: '' }), rating: 'R18', mature: true }
    : supported
  const activeLoras = engine === 'anima' ? options.activeLoras || {} : {}
  const profile = engine === 'moss' ? null : studioPromptProfile(options.profile ?? null, engine, activeLoras, options.loraMeta)
  const originalControls = wardrobeTokens(characterControlTokens(originalScene, character, activeLoras))
  const scene = override ? studioSceneWithOutfit(originalScene, originalControls, override.tokens) : originalScene
  const overrideTokens = override?.tokens.filter(tag => engine === 'anima' || !/^(?:nene|natsume)_/i.test(tag)) || []
  const inherited = { shot: sceneShot(scene), lighting: sceneLighting(scene), composition: sceneComposition(scene) }
  const selections = {
    shot: options.shot === undefined ? inherited.shot : options.shot,
    lighting: options.lighting === undefined ? inherited.lighting : options.lighting,
    composition: options.composition === undefined ? inherited.composition : options.composition,
  }
  const cameraSource = isManualDirectorValue(options.directorSources, 'shot', selections.shot, inherited.shot) ? 'manual' : 'scene'
  const lightingSource = isManualDirectorValue(options.directorSources, 'lighting', selections.lighting, inherited.lighting) ? 'manual' : 'scene'
  const template = sceneTemplateText(scene, { char: character, manualTags: new Set(manual), shot: selections.shot, engine, profile })
  const subject: ReturnType<typeof studioDualSubject> = character === 'triad' && (engine === 'krea2' || engine === 'moss')
    ? studioDualSubject(template) : { scenePrompt: template, subjectProse: studioSubjectProse(character) }
  const identity = options.identity ?? CHAR_PROMPT[character] ?? ''
  const identityTokens = scene?.identityTokensOverride?.length ? scene.identityTokensOverride : tokenize(identity)
  let visualDescription = options.visualDescription
  if (engine === 'anima' && character === 'natsume' && identityTokens.some(token => tagKey(token) === 'mole under eye')) {
    const moleDirection = 'She has exactly one small mole beneath her right eye.'
    const authoredVisual = plainEnglish(visualDescription)
    const hasDirection = [authoredVisual, scene?.animaCaption || ''].some(text =>
      text.toLowerCase().includes(moleDirection.slice(0, -1).toLowerCase()))
    if (!hasDirection) {
      const visualSentence = authoredVisual ? `${authoredVisual.replace(/[.!?,;:\s]+$/, '')}.` : ''
      visualDescription = [visualSentence, moleDirection].filter(Boolean).join(' ')
    }
  }
  const plan = createPromptPlan({
    profile, identity,
    ...STUDIO_PROMPT_SUBJECTS[character], ...subject,
    controls: override
      ? [...originalControls.filter(tag => /^(?:nene|natsume)_r18$/i.test(tag)), ...overrideTokens]
      : options.controls ? wardrobeTokens(options.controls) : originalControls,
    outfitProse: wardrobeProse(override?.prose, overrideTokens),
    artists: [...(options.artistTags || [])], artistProse: options.artistProse,
    ...(engine === 'krea2' && options.style ? { style: [options.style.lead], medium: options.style.medium } : {}),
    camera: selections.shot ? [SHOT.find(item => item.id === selections.shot)?.prompt || ''] : [],
    lighting: selections.lighting ? [LIGHTING.find(item => item.id === selections.lighting)?.prompt || ''] : [],
    composition: selections.composition ? [COMPOSITION.find(item => item.id === selections.composition)?.prompt || ''] : [],
    cameraSource, lightingSource,
    manual, emotion: [...(options.emotion || [])],
    palette: options.palette ? [...options.palette] : tokenize(COLOR_MOODS.find(mood => mood.id === sceneColorMood(scene))?.prompt || ''),
    negative: scene?.negative || '', rating: profileRatingTag(profile, scene) || sceneRating(scene).toLowerCase(),
    visualDescription, scene, sceneProse: options.backgroundProse,
  })
  if (engine === 'moss') {
    const singleSceneLayout = character !== 'triad' && !options.referenceLayout
      && scene?.compositionIntent !== 'triptych'
      && Boolean(scene?.mossCharacterBox || scene?.mossObjects?.length)
    if (character === 'triad' || options.referenceLayout || singleSceneLayout) {
      plan.mossLayout = {
        ...(character === 'triad' ? { compositionIntent: scene?.compositionIntent || 'group', subjects: subject.subjects } : {}),
        ...(options.referenceLayout ? { referenceLayout: { layout: options.referenceLayout, boundSubject: true, explicitOutfit: Boolean(override) } } : {}),
        ...(singleSceneLayout && scene?.mossCharacterBox ? { characterBox: scene.mossCharacterBox } : {}),
        ...(singleSceneLayout && scene?.mossObjects?.length ? { objects: scene.mossObjects } : {}),
      }
    }
    const rendered = renderMossDrawingPrompt(plan, options.visualDescription || '', '')
    return { plan, ...rendered, adult: sceneRating(scene) === 'R18', profile, selections }
  }
  return {
    plan, ...renderPromptPlan(plan, engine, profile),
    negative: assembleNegative(profile, scene, engine, { character, shot: selections.shot, custom: options.negativeCustom }),
    adult: sceneRating(scene) === 'R18' || Boolean(engine === 'krea2' && options.style?.adult), profile, selections,
  }
}
