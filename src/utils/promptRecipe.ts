import type { InterrogateAssistLayout } from '../api/interrogateResult.ts'
import { findStyleRecipe, KREA_STYLE_RECIPES, type ResolvedStyle } from '../config/kreaStyleRecipes.ts'
import { COMPOSITION, LIGHTING, SHOT } from '../config/promptConstants.ts'
import { tagKey } from './animaPromptOrder.ts'
import { resolveDrawCapabilities } from './drawCapabilities.ts'
import { renderMossDrawingPrompt } from './mossPrompt.ts'
import { inferBlueprintDecisions } from './popularBlueprintDecisions.ts'
import { buildPopularPromptPlan, type PopularPromptOptions } from './popularPromptBuilder.ts'
import { createPromptPlan, renderPromptPlan, type PromptPlan } from './promptCompiler.ts'
import { isManualDirectorValue } from './promptDirector.ts'
import { escapeKnownLiteralTags } from './promptLiteralTags.ts'
import { isManualR18Tags, mergeTokenText, normalizeKey, tokenize, type ModelProfile } from './promptPolicy.ts'
import { matchingRandomSetting } from './randomSceneSettings.ts'
import { buildStudioPromptPlan, type StudioPromptOptions } from './studioPromptBuilder.ts'

export interface FreePromptOptions {
  engine: 'anima' | 'krea2' | 'moss'
  profile?: ModelProfile | null
  manual?: readonly string[]
  emotion?: readonly string[]
  shot?: string | null
  lighting?: string | null
  composition?: string | null
  palette?: readonly string[]
  artistTags?: readonly string[]
  artistProse?: string
  style?: ResolvedStyle | null
  visualDescription?: string
  backgroundProse?: string
  referenceLayout?: InterrogateAssistLayout | null
  characterTokens?: readonly string[]
  copyrightTokens?: readonly string[]
  negativeCustom?: string
}

export interface FreePromptResult {
  plan: PromptPlan
  prompt: string
  negative: string
  adult: boolean
}

export function buildFreePromptPlan(input: FreePromptOptions): FreePromptResult {
  const profile = input.engine === 'moss' ? null : input.profile ?? null
  const manual = [...(input.manual || [])]
  const emotion = [...(input.emotion || [])]
  const palette = [...(input.palette || [])]
  const artistTags = [...(input.artistTags || [])]
  const description = String(input.visualDescription || '').trim()
  const camera = SHOT.find(option => option.id === input.shot)?.prompt || ''
  const lighting = LIGHTING.find(option => option.id === input.lighting)?.prompt || ''
  const composition = COMPOSITION.find(option => option.id === input.composition)?.prompt || ''
  const tags = [...manual, ...emotion, camera, lighting, composition, ...palette].filter(Boolean).join(', ')
  const negative = input.engine !== 'moss' && resolveDrawCapabilities(input.engine, profile).negative
    ? mergeTokenText(input.negativeCustom || '', profile?.negative_prefix || '') : ''
  const adult = isManualR18Tags(manual) || Boolean(input.engine === 'krea2' && input.style?.adult)
  const artistContent = input.engine === 'krea2' ? input.artistProse?.trim() : artistTags.join(', ').trim()
  if (!tags.trim() && !description && !input.backgroundProse?.trim() && !artistContent && !(input.engine === 'moss' && input.referenceLayout)) {
    return { plan: createPromptPlan({ freeSubject: true }), prompt: '', negative, adult }
  }
  if (input.engine === 'moss') {
    const tagKeys = new Set(tokenize(tags).map(tagKey))
    const plan = createPromptPlan({
      freeSubject: true, scenePrompt: manual.join(', '), artists: artistTags, sceneProse: input.backgroundProse,
      emotion, camera: [camera], lighting: [lighting], composition: [composition], palette, manual,
      characterTokens: (input.characterTokens || []).filter(tag => tagKeys.has(tagKey(tag))),
      copyrightTokens: (input.copyrightTokens || []).filter(tag => tagKeys.has(tagKey(tag))),
    })
    if (input.referenceLayout) {
      plan.mossLayout = { referenceLayout: { layout: input.referenceLayout, boundSubject: false } }
    }
    const rendered = renderMossDrawingPrompt(plan, description, '')
    return { plan, prompt: rendered.prompt, negative: rendered.negative, adult }
  }
  if (input.engine === 'krea2') {
    const plan = createPromptPlan({
      freeSubject: true, scenePrompt: manual.join(', '), sceneProse: description || input.backgroundProse,
      emotion, camera: [camera], lighting: [lighting], composition: [composition], palette, manual,
      artistProse: input.artistProse, style: input.style ? [input.style.lead] : [], medium: input.style?.medium,
    })
    return { plan, prompt: renderPromptPlan(plan, 'krea2', profile).prompt, negative, adult }
  }
  const sourceTags = mergeTokenText(tags, ...artistTags)
  const tagKeys = new Set(tokenize(sourceTags).map(tag => normalizeKey(tag.replace(/\\([()])/g, '$1'))))
  const plan = createPromptPlan({
    freeSubject: true, profile, scenePrompt: sourceTags, sceneProse: description || input.backgroundProse,
    artists: artistTags, manual, camera: [camera], lighting: [lighting],
    characterTokens: [...(input.characterTokens || [])],
    copyrightTokens: (input.copyrightTokens || [])
      .filter(tag => tagKeys.has(normalizeKey(tag.replace(/\\([()])/g, '$1')))),
  })
  const qualityKeys = new Set(plan.quality.map(normalizeKey))
  plan.quality = tokenize(mergeTokenText(sourceTags, plan.quality.join(', ')))
    .filter(tag => qualityKeys.has(normalizeKey(tag)))
  const [tagLine, ...caption] = renderPromptPlan(plan, 'anima', profile).prompt.split('\n')
  return { plan, prompt: [escapeKnownLiteralTags(tagLine, manual), ...caption].join('\n'), negative, adult }
}

export type PromptRecipe = (
  | ({ kind: 'popular' } & PopularPromptOptions)
  | ({ kind: 'studio' } & StudioPromptOptions)
  | ({ kind: 'free' } & FreePromptOptions)
) & { randomSetting?: boolean; kreaStyleRecipeId?: string }

/** Complete content-to-prompt entry point. Callers select inputs; they never append rendered text. */
export function compilePromptRecipe(recipe: PromptRecipe) {
  const selectedStyle = recipe.engine === 'krea2' ? findStyleRecipe(KREA_STYLE_RECIPES, recipe.kreaStyleRecipeId) : null
  if (selectedStyle) recipe = { ...recipe, style: selectedStyle }
  // Recheck the current controls on every compilation. Editing an anchor or light
  // retires its caption, and an explicit user description always owns the prose.
  if (recipe.randomSetting && !recipe.visualDescription?.trim() && !recipe.backgroundProse?.trim()) {
    const setting = matchingRandomSetting(recipe.manual ?? [], recipe.lighting)
    if (setting) recipe = { ...recipe, backgroundProse: setting.caption }
  }
  if (recipe.kind === 'studio') return buildStudioPromptPlan(recipe)
  if (recipe.kind === 'free') return {
    ...buildFreePromptPlan(recipe), profile: recipe.engine === 'moss' ? null : recipe.profile ?? null,
    selections: { shot: recipe.shot ?? null, lighting: recipe.lighting ?? null, composition: recipe.composition ?? null },
  }
  const inherited = inferBlueprintDecisions(recipe.blueprint)
  const selections = {
    shot: recipe.shot === undefined ? inherited.shot : recipe.shot,
    lighting: recipe.lighting === undefined ? inherited.lighting : recipe.lighting,
    composition: recipe.composition === undefined ? inherited.composition : recipe.composition,
  }
  const directorSources = { ...recipe.directorSources }
  for (const key of ['shot', 'lighting', 'composition'] as const) {
    directorSources[key] = isManualDirectorValue(recipe.directorSources, key, selections[key], inherited[key]) ? 'manual' : 'scene'
  }
  return { ...buildPopularPromptPlan({ ...recipe, ...selections, directorSources }), selections,
    profile: recipe.engine === 'moss' ? null : recipe.profile ?? null }
}
