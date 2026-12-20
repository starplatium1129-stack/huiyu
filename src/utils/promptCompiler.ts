import type { PromptFamily, PromptSceneContext, PromptPlan } from '../types/prompt'
export type { PromptFamily, PromptSceneContext, PromptPlan } from '../types/prompt'
export { plainEnglish } from './promptKreaRenderer.ts'

import { SHOT } from '../config/promptConstants.ts'
import { orderedAnimaTags } from './animaPromptOrder.ts'
import { compositionIntent, compositionTokens } from './blueprintComposition.ts'
import { resolveDrawCapabilities } from './drawCapabilities.ts'
import {
  cameraTokensFromText, mergeCameraControls, resolveCameraTags, authoredSceneCaption,
  lightingOverride, lightingTokenId,
} from './promptDirection.ts'
import { cleanPromptProse as clean, plainEnglish, promptSentence as sentence, renderKreaPrompt, sanitizeVisualArtifacts } from './promptKreaRenderer.ts'
import { escapedLiteralExactTokens, escapeKnownLiteralTags } from './promptPrimitives.ts'
import { normalizeProseKey } from './promptPhraseTables.ts'
import { formatPromptForEngine, normalizeKey, tokenize, type ModelProfile } from './promptPolicy.ts'
import { sceneShot } from './sceneInference.ts'

export interface PromptCompilerInput {
  freeSubject?: boolean
  profile?: ModelProfile | null; identity?: string; controls?: string[]; scenePrompt?: string
  characterTokens?: string[]; copyrightTokens?: string[]
  artists?: string[]; artistProse?: string
  exactTokens?: string[]
  emotion?: string[]; camera?: string[]; lighting?: string[]; palette?: string[]; composition?: string[]
  cameraSource?: 'scene' | 'manual'
  lightingSource?: 'scene' | 'manual'
  authoredLighting?: string
  manual?: string[]; negative?: string; rating?: string; visualDescription?: string
  style?: string[]; medium?: string; subjectProse?: string; outfitProse?: string; sceneProse?: string
  scene?: PromptSceneContext | null
}

const split = (value: string | undefined): string[] => tokenize(value || '').filter(Boolean)
function conflictsWithFairSkin(value: string): boolean {
  const text = normalizeKey(value).replace(/_/g, ' ')
  if (/^(?:tan|tanned|dark skinned (?:female|male))$/.test(text)) return true
  const positive = text.replace(/\b(?:no|not|without|avoid|don't|doesn't|isn't|aren't)\s+(?:\w+\s+){0,3}skin(?:ned)?\b/g, '')
  return /\b(?:dark|tan|tanned|brown|black|olive|bronze|colored|blue|green|purple|red|gray|grey|orange|yellow|pink)\s+skin(?:ned)?\b/.test(positive)
}
function conflictsWithAtmosphereBackground(value: string): boolean {
  const text = normalizeKey(value).replace(/_/g, ' ')
  return /^(?:simple|white|black|grey|gray|plain|solid|transparent|gradient|sharp|detailed|clear|crisp|abstract|multicolored|colorful|painted|painterly)\s+background$/.test(text)
    || /\b(?:paint splatter|abstract background|multicolored background)\b/.test(text)
}

function buildAnimaVisualDirection(plan: PromptPlan): string {
  const authored = clean(String(plan.scene?.animaCaption || plan.sceneProse || ''))
  return authored
    ? sentence(sanitizeVisualArtifacts(authoredSceneCaption(plan, authored)))
    : sentence(sanitizeVisualArtifacts(plan.visualDescription))
}

export function createPromptPlan(input: PromptCompilerInput): PromptPlan {
  const isRating = (tag: string) => /^(?:safe|general|sensitive|questionable|explicit|nsfw|r[\s_-]?(?:18|15))$/i.test(normalizeKey(tag).replace(/_/g, ''))
  const promptTokensHaveRating = [...split(input.scenePrompt), ...(input.manual || []), ...(input.controls || [])].some(isRating)
  const normalizedRatingKey = input.rating ? normalizeKey(input.rating).replace(/_/g, '') : ''
  const explicitRating = input.rating && isRating(input.rating)
    ? (normalizedRatingKey === 'r18' ? 'nsfw' : normalizedRatingKey === 'r15' ? 'sensitive' : input.rating)
    : undefined
  const hasExplicitRating = Boolean(promptTokensHaveRating || explicitRating)
  const quality = split(input.profile?.quality_prefix)
  const sceneIdentity = input.scene?.identityTokensOverride
  const defaultCamera = SHOT.find(option => option.id === sceneShot(input.scene ?? null))?.prompt
  const inheritedCamera = input.cameraSource !== undefined
    ? input.cameraSource === 'scene'
    : !input.camera?.length || Boolean(defaultCamera && input.camera.every(token => normalizeKey(token) === normalizeKey(defaultCamera)))
  const camera = mergeCameraControls(input.camera || [], cameraTokensFromText(input.scene?.camera), inheritedCamera)
  const plan: PromptPlan = {
    freeSubject: input.freeSubject,
    quality: hasExplicitRating ? quality.filter(tag => !isRating(tag)) : quality,
    rating: promptTokensHaveRating ? [] : (explicitRating ? [explicitRating] : []),
    identity: Array.isArray(sceneIdentity) && sceneIdentity.length ? [...sceneIdentity] : split(input.identity),
    exactControls: [...new Set(input.controls || [])],
    characterTokens: [...new Set(input.characterTokens || [])], copyrightTokens: [...new Set(input.copyrightTokens || [])],
    artists: [...new Set(input.artists || [])],
    preserveTokens: [...new Set(input.exactTokens || [])],
    sceneVisualFragments: split(input.scenePrompt), emotion: [...(input.emotion || [])],
    camera, lighting: [...(input.lighting || [])], palette: [...(input.palette || [])],
    cameraSource: input.cameraSource, lightingSource: input.lightingSource,
    authoredLighting: input.authoredLighting,
    composition: [...(input.composition || [])], manual: [...(input.manual || [])],
    negative: split(input.negative), visualDescription: plainEnglish(input.visualDescription),
    style: [...new Set(input.style || [])],
    medium: String(input.medium || '').trim(),
    subjectProse: String(input.scene?.identityProseOverride || input.subjectProse || '').trim(),
    outfitProse: String(input.outfitProse || '').trim(),
    sceneProse: String(input.sceneProse || '').trim(),
    scene: input.scene ? {
      ...input.scene,
      tags: input.scene.tags ? [...input.scene.tags] : undefined,
      usage: input.scene.usage ? [...input.scene.usage] : undefined,
      identityTokensOverride: input.scene.identityTokensOverride ? [...input.scene.identityTokensOverride] : undefined,
    } : null,
    artistProse: String(input.artistProse || '').trim(),
  }
  if (compositionIntent(input.scene) !== 'single') {
    const source = { ...input.scene, promptTokens: plan.sceneVisualFragments }
    plan.identity = compositionTokens(plan.identity, source)
    plan.sceneVisualFragments = compositionTokens(plan.sceneVisualFragments, source)
    plan.subjectProse = plan.subjectProse.replace(/\bis the only prominent character,\s*/i, 'is ')
  }
  if ([...plan.sceneVisualFragments, ...plan.exactControls, ...plan.manual]
    .some(token => /(?:^|_)(?:hair_up|hair_down|twin_braids|two(?:_[a-z]+){0,3}_braids)(?:_|$)/.test(normalizeKey(token)))) {
    plan.identity = plan.identity.filter(token => normalizeKey(token) !== 'low_twintails')
  }
  if ([...plan.sceneVisualFragments, ...plan.manual].some(token => /^no_hair_ribbons?$/.test(normalizeKey(token)))) {
    plan.identity = plan.identity.filter(token => !['pink_hair_ribbons', 'hair_ribbon'].includes(normalizeKey(token)))
    plan.subjectProse = plan.subjectProse.replace(/\bpink hair ribbons\b/gi, 'no ribbons in her hair')
  }
  const light = lightingOverride(plan)
  if (light) {
    const exact = new Set([...plan.preserveTokens, ...(input.profile?.exact_tokens || [])].map(normalizeKey))
    plan.sceneVisualFragments = plan.sceneVisualFragments.filter(token => exact.has(normalizeKey(token))
      || input.profile?.exact_prefixes?.some(prefix => token.toLowerCase().startsWith(prefix.toLowerCase()))
      || lightingTokenId(token) !== light.source)
  }
  const baseModelId = (input.profile?.model_id || '').replace(/-sdcpp$/, '')
  if (baseModelId.startsWith('anima-miaomiao-')) {
    const authored = [...plan.identity, ...plan.exactControls, ...plan.sceneVisualFragments, ...plan.manual]
    if ([...authored, buildAnimaVisualDirection(plan)].some(conflictsWithFairSkin)) {
      plan.quality = plan.quality.filter(tag => !['fair_skin', 'pale_skin'].includes(normalizeKey(tag)))
    }
    if ([...authored, ...plan.camera, ...plan.composition].some(conflictsWithAtmosphereBackground)) {
      plan.quality = plan.quality.filter(tag => !['blurred_background', 'blurry_background', 'photo_background'].includes(normalizeKey(tag)))
    }
  }
  return plan
}

function allTags(plan: PromptPlan, includeStyle = true): string[] {
  const raw = [...plan.quality, ...plan.rating, ...plan.identity, ...plan.exactControls, ...plan.artists,
    ...(includeStyle ? plan.style : []), ...plan.sceneVisualFragments, ...plan.emotion, ...plan.camera, ...plan.lighting, ...plan.palette,
    ...plan.composition, ...plan.manual].filter(Boolean)
  return raw.map(tag => {
    const k = normalizeProseKey(tag)
    if (k === 'burning_red_ears') return 'blushing ears'
    return tag
  })
}

export function renderCorePromptPlan(plan: PromptPlan, family: PromptFamily, profile?: ModelProfile | null): { prompt: string; negative: string } {
  const capabilities = resolveDrawCapabilities(family, profile)
  if (capabilities.promptFormat === 'natural-language') {
    return renderKreaPrompt(plan)
  }
  const tags = allTags(plan)
  if (capabilities.promptFormat === 'anima-tags') {
    const shared = orderedAnimaTags(
      plan,
      resolveCameraTags(tags, plan.manual, plan.camera),
      profile?.strip_quality_tokens === true,
      profile?.quality_position || 'prefix',
    )
    const formatted = formatPromptForEngine(
      [shared, ...(plan.animaCast?.tags.map(group => group.join(', ')) ?? [])].filter(Boolean).join(' BREAK '),
      'anima',
      plan.preserveTokens.concat(profile?.exact_tokens || []),
      profile?.exact_prefixes || [],
    )
    const direction = buildAnimaVisualDirection(plan)
    return { prompt: [formatted, direction, plan.animaCast?.direction].filter(Boolean).join('\n'), negative: '' }
  }
  return { prompt: tags.join(', '), negative: plan.negative.join(', ') }
}

/**
 * Public compiler boundary: keep source identity tags raw and escape their literal parentheses
 * only for Anima's weighted-text backend.
 */
export function renderPromptPlan(plan: PromptPlan, family: PromptFamily, profile?: ModelProfile | null): { prompt: string; negative: string } {
  if (resolveDrawCapabilities(family, profile).promptFormat !== 'anima-tags') {
    return renderCorePromptPlan(plan, family, profile)
  }
  const exact = [...plan.preserveTokens, ...(profile?.exact_tokens || [])]
  const protectedPlan: PromptPlan = {
    ...plan,
    preserveTokens: [...new Set([...plan.preserveTokens, ...escapedLiteralExactTokens(exact)])],
  }
  const rendered = renderCorePromptPlan(protectedPlan, family, profile)
  const newline = rendered.prompt.indexOf('\n')
  const tags = newline < 0 ? rendered.prompt : rendered.prompt.slice(0, newline)
  const caption = newline < 0 ? '' : rendered.prompt.slice(newline)
  return {
    ...rendered,
    prompt: escapeKnownLiteralTags(tags, [...plan.identity, ...plan.characterTokens, ...plan.copyrightTokens, ...exact]) + caption,
  }
}
