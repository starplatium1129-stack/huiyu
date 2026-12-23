import { DESIGN_NEGATIVE, DESIGN_QUALITY, DESIGN_SHEET, DESIGN_VIEWS, PHOTO_NEGATIVE, PHOTO_QUALITY, PHOTO_VIEWS } from '../../../types/referencePortraitTemplates'
import { ANIMA_LORA_BY_CHARACTER, type AnimaStatusResponse } from '@/composables/generation/animaSessionContract'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { splitReferenceTags, isReferenceWardrobeTag } from '@/utils/interrogateReference'
import { mergeInterrogatedTags } from '@/utils/interrogateMerge'
import { isOutfitToken, standaloneIdentityTokens, standaloneIdentityProse } from '@/utils/wardrobeContent'
import { isRecord } from '@/utils/dataRecords'
import type { PopularOutfit } from '@/types/character'
import { videoPromptToolsText as t } from '@/i18n/videoPromptTools'
import type { ReferenceCharacter } from './referenceCharacter'

export const referenceViews = [
  { value: 'ref_03_full_dynamic', get label() { return t('refViewFullDynamic') } },
  { value: 'ref_02_half_medium', get label() { return t('refViewHalfMedium') } },
  { value: 'ref_01_face_closeup', get label() { return t('refViewFaceCloseup') } },
  { value: 'ref_04_back_rear', get label() { return t('refViewBackRear') } },
  { value: 'ref_design_front', get label() { return t('refViewDesignFront') } },
  { value: 'ref_design_side', get label() { return t('refViewDesignSide') } },
  { value: 'ref_design_back', get label() { return t('refViewDesignBack') } },
]
export const REFERENCE_TAG = '视频参考图' // i18n-ignore: persisted gallery tag queried by referenceLibrary.ts and stored by useVideoReferenceRequest.ts
export interface ReferenceIdentity {
  key: string; label: string; characterId: string; outfitId: string; viewId: string; provider: string
}
export function referenceIdentity(record: unknown): ReferenceIdentity | null {
  const mark = isRecord(record) && record.videoReference
  if (!isRecord(mark) || mark.version !== 1 || !['key', 'label', 'characterId', 'outfitId', 'viewId', 'provider']
    .every(field => typeof mark[field] === 'string' && mark[field])) return null
  return mark as unknown as ReferenceIdentity
}

export function makeReferenceRecipe(characterId: string, character: ReferenceCharacter, outfit: PopularOutfit,
  viewId: string, extra: string, names: string[], status: AnimaStatusResponse | null) {
  const view = referenceViews.find(item => item.value === viewId)
  const photo = PHOTO_VIEWS[viewId], design = DESIGN_VIEWS[viewId.replace(/^ref_design_/, '')]
  if (!view || (!photo && !design)) return null
  const identity = standaloneIdentityTokens(outfit.identityTokensOverride?.length ? outfit.identityTokensOverride : character.identityTokens)
    .filter(t => !isReferenceWardrobeTag(t) || outfit.identityTokensOverride?.includes(t))
  const intro = outfit.identityProseOverride || ('id' in character
    ? standaloneIdentityProse({ ...character, identityTokens: identity }) : '')
  // Rebuild the two replaceable slots rather than trying to rewrite the lens and pose prose.
  const split = splitReferenceTags(extra.split(/[,，\n]/), { knownCharacterTags: names })
  const tags = split.tags.filter(token => !isReferenceWardrobeTag(token) && !isOutfitToken(token))
  const shot = viewId === 'ref_01_face_closeup' ? 'close' : viewId === 'ref_02_half_medium' ? 'medium'
    : viewId === 'ref_04_back_rear' ? null : 'wide'
  const merged = mergeInterrogatedTags({ tags, shot, identityTokens: [...identity, ...outfit.tokens],
    manualTags: new Set<string>(), replaceOutfit: false })
  const removed = [...split.excludedIdentity, ...split.uncertain, ...split.tags.filter(t => !merged.accepted.includes(t))]
  const subject = [intro, ...identity, ...outfit.tokens, outfit.prose, ...merged.accepted]
  const prompt = (photo ? [...subject, photo.suffix, PHOTO_QUALITY] : [DESIGN_QUALITY, ...subject, design, DESIGN_SHEET])
    .filter(Boolean).join(', ')
  const negative = photo ? [PHOTO_NEGATIVE, photo.negSuffix].join(', ') : DESIGN_NEGATIVE
  const modelIds = ['anima-miaomiao-v1.6-sdcpp', 'anima-miaomiao-v1.6']
  const model = modelIds.map(id => status?.models?.find(m => m.id === id && m.available && m.family === 'anima')).find(Boolean)
  const modelId = model?.id || modelIds[1]!
  const studio = characterId === 'nene' || characterId === 'natsume'
  const binding = isNoLoraNativeAnimaModel(model) ? null : studio ? { character: characterId, loraId: ANIMA_LORA_BY_CHARACTER[characterId], loraStrength: 0.85 }
    : endfieldAnimaBinding(characterId, 'anima', modelId)
  const size = photo ? { width: 832, height: 1216, steps: 28 } : { width: 960, height: 1536, steps: 30 }
  const teaCache = model?.capabilities?.teaCache === true && model.teaCacheProfile?.readiness === 'builtin'
  const input = { modelId, prompt, negative, ...size, cfg: 4.5, ...(binding ?? { character: null }), ...(teaCache ? { teaCache, teaCacheThresh: 0.10 } : {}) }
  const provider = status?.provider
  const issue = !model || !provider ? t('refRecipeModelMissing')
    : prompt.length > 12000 ? t('refRecipePromptTooLong')
    : !status?.online && !(provider === 'comfy' && status.managedStartAvailable) ? t('refRecipeServiceNotReady')
    : model.sizes?.length && !model.sizes.includes(size.width + 'x' + size.height) ? t('refRecipeSizeUnsupported')
    : binding && (model.capabilities?.lora === false || !status.loras?.some(l => l.id === binding.loraId && l.available !== false))
      ? t('refRecipeLoraMissing')
      : !binding && model.capabilities?.noLora === false ? t('refRecipeCharacterUnsupported') : ''
  const outfitName = studio ? outfit.name.replace(/^(宁宁|夏目)\s*·\s*/, '') : outfit.name
  const label = [character.displayName, outfitName, view.label].join(' · ')
  return { input, provider, issue, removed, label, studio, accepted: merged.accepted, characterId, outfitId: outfit.id, viewId }
}

export type ReferenceRecipe = NonNullable<ReturnType<typeof makeReferenceRecipe>>

/** The random seed is an output of generation, never an implicit reason to regenerate. */
export async function referenceKey(recipe: ReferenceRecipe) {
  const { characterId, outfitId, viewId, provider, input } = recipe
  const bytes = new TextEncoder().encode(JSON.stringify([1, characterId, outfitId, viewId, provider, input]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
}
