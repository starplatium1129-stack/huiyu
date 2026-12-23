import { computed, onActivated, onDeactivated, onScopeDispose, watch, type ComputedRef, type Ref } from 'vue'
import type { RouteLocationNormalizedLoaded } from 'vue-router'
import { apiClient } from '@/api/client'
import { cancelSpeculative } from '@/api/speculativeApi'
import { recordImagePrepareMetric } from '@/utils/localDiagnostics'
import { parseAssistLayout, referenceCharacterCount } from '@/application/artwork/interrogateLayout'
import type { InterrogateResult } from '@/types/generation'
import type { InterrogateTarget } from '@/composables/useInterrogate'
import type { ResultRestoreOwner } from '@/composables/generation/animaSessionContract'
import type { useAnimaSession } from '@/composables/generation/useAnimaSession'
import type { useDirectorEngine } from '@/composables/scene/useDirectorEngine'
import { animaResultUpscaleSettings, type AnimaPixelUpscaler } from '@/config/animaHires'
import { animaArtistTag } from '@/config/artistStyles'
import { CHAR_PROMPT, LIGHTING, SHOT, STUDIO_PROMPT_SUBJECTS } from '@/config/promptConstants'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { isActiveDrawEngine, type DrawEngine } from '@/storage/settingsRepository'
import type { usePromptBuilderStore } from '@/stores/promptBuilderStore'
import type { AnimaResult, AnimaResultContext } from '@/types/anima'
import { copyText } from '@/utils/clipboard'
import { mossReferencePerformance, referenceCastPeople, referenceOutfitText, singleReferenceCastOutfit } from '@/utils/mossCast'
import { defaultOutfit, findBlueprint, findCharacter, findOutfit } from '@/utils/popularContent'
import { isOutfitToken, standaloneIdentityTokens } from '@/utils/wardrobeContent'
import { cloneReferenceInput } from '@/utils/promptBuilderPersistence'
import { isCustomCastOutfit } from '@/utils/promptCast'
import { normalizeKey, tokenize } from '@/utils/promptPolicy'
import type { usePromptSdQueue } from './usePromptSdQueue'
import { promptWorkspaceEntry } from './promptWorkspaceEntry'
import { tComposablesPrompt } from '@/i18n/composablesPrompt'

const FREE_INTERROGATE_MIN_WINNING_SCORE = 0.6
const FREE_INTERROGATE_MIN_SCORE_GAP = 0.2
const FREE_INTERROGATE_COUNT = /^([1-9]\d*)(\+?)(girls?|boys?|others?|people)$/
const FREE_INTERROGATE_MULTIPLE = /^(?:multiple_(?:girls|boys|others|people)|crowd|group)$/
const FREE_INTERROGATE_MULTI_VIEW = /^(?:break|comic|[234]koma|panels?|multiple_(?:panels|views|frames)|split_(?:screen|view|image)|diptych|triptych|collage|montage|sequence|before_and_after|transformation|reference_sheet|character_sheet|reflection|mirror)$/

function resolveFreeInterrogateTags(
  tags: readonly string[],
  scores: Readonly<Record<string, unknown>> | undefined,
  characterTags: readonly string[],
): { tags: string[]; removed: string[] } {
  const confidence = new Map<string, number | undefined>()
  for (const tag of tags) {
    const key = normalizeKey(tag), value = scores?.[tag]
    const score = typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
    const previous = confidence.get(key)
    confidence.set(key, previous === undefined ? score : Math.max(previous, score ?? previous))
  }
  const keys = [...confidence.keys()]
  if (keys.some(key => FREE_INTERROGATE_MULTI_VIEW.test(key))) return { tags: [...tags], removed: [] }
  const removed = new Set<string>()
  const wins = (winner: number | undefined, loser: number | undefined) =>
    winner !== undefined && loser !== undefined && winner >= FREE_INTERROGATE_MIN_WINNING_SCORE && winner - loser >= FREE_INTERROGATE_MIN_SCORE_GAP

  function resolve(groups: string[][]) {
    const present = groups.map(group => group.filter(key => confidence.has(key) && !removed.has(key))).filter(group => group.length)
    if (present.length < 2 || present.some(group => group.some(key => confidence.get(key) === undefined))) return
    const ranked = present.map(group => ({ keys: group, score: Math.max(...group.map(key => confidence.get(key)!)) }))
      .sort((a, b) => b.score - a.score)
    if (!wins(ranked[0].score, ranked[1].score)) return
    for (const group of ranked.slice(1)) for (const key of group.keys) removed.add(key)
  }

  resolve([['day', 'daytime', 'daylight', 'noon'], ['night', 'nighttime', 'midnight']])

  const counts = keys.flatMap(key => {
    const match = FREE_INTERROGATE_COUNT.exec(key)
    return match ? [{ key, count: Number(match[1]), atLeast: Boolean(match[2]), kind: match[3].replace(/s$/, '') }] : []
  })
  for (const kind of new Set(counts.map(item => item.kind))) {
    const exact = counts.filter(item => item.kind === kind && !item.atLeast)
    resolve([...new Set(exact.map(item => item.count))].map(count => exact.filter(item => item.count === count).map(item => item.key)))
  }

  const retainedCounts = counts.filter(item => !removed.has(item.key))
  const kinds = new Set(retainedCounts.map(item => item.kind))
  const plural = keys.filter(key => !removed.has(key) && (FREE_INTERROGATE_MULTIPLE.test(key)
    || retainedCounts.some(item => item.key === key && (item.count > 1 || item.atLeast))))
  const multipleSubjects = plural.length > 0 || kinds.size > 1 || new Set(characterTags.map(normalizeKey)).size > 1
  if (multipleSubjects) {
    const pluralScore = Math.max(-1, ...plural.map(key => confidence.get(key) ?? -1))
    const mixedScore = kinds.size > 1 ? Math.min(...retainedCounts.map(item => confidence.get(item.key) ?? -1)) : -1
    if (wins(Math.max(pluralScore, mixedScore), confidence.get('solo'))) removed.add('solo')
  } else if ((confidence.get('solo') ?? 0) >= FREE_INTERROGATE_MIN_WINNING_SCORE) {
    resolve([['standing'], ['sitting'], ['lying']])
    resolve([['open_mouth'], ['closed_mouth']])
    if (!keys.some(key => /^(?:one_eye_closed|wink|winking)$/.test(key))) {
      resolve([['open_eyes', 'wide_eyes'], ['closed_eyes', 'eyes_closed']])
    }
  }

  return {
    tags: tags.filter(tag => !removed.has(normalizeKey(tag))),
    removed: tags.filter(tag => removed.has(normalizeKey(tag))),
  }
}

type Store = ReturnType<typeof usePromptBuilderStore>
type Anima = ReturnType<typeof useAnimaSession>
type Engine = ReturnType<typeof useDirectorEngine>
type Queue = ReturnType<typeof usePromptSdQueue>

interface HiresSource {
  anima: ReturnType<Anima['resultSubmission']>
  result: AnimaResult
  context: AnimaResultContext | null
}

/**
 * Owns the restore-visit lifecycle of the prompt workspace: a pending result
 * restore stays current only while the same visit, media session and route
 * survive. KeepAlive deactivation, route changes and desktop runtime identity
 * switches renew or abort the visit so a late restore never lands elsewhere.
 */
export function useResultRestoreOwner(route: RouteLocationNormalizedLoaded) {
  let disposed = false
  let interrogateActive = true
  let restoreVisit = new AbortController()
  let restoreMediaSession = imageMediaSession()
  function renewRestoreVisit() { restoreVisit.abort(); restoreVisit = new AbortController() }
  function refreshRestoreMedia() {
    const next = imageMediaSession()
    if (next !== restoreMediaSession) { restoreMediaSession = next; renewRestoreVisit() }
  }
  const stopRestoreRuntime = onRuntimeChange(refreshRestoreMedia)
  watch(runtimeResourceIdentity, refreshRestoreMedia, { flush: 'sync' })
  watch(() => promptWorkspaceEntry(route.path, route.query), renewRestoreVisit, { flush: 'sync' })
  onActivated(() => { interrogateActive = true; if (restoreVisit.signal.aborted) restoreVisit = new AbortController() })
  onDeactivated(() => { interrogateActive = false; restoreVisit.abort() })
  onScopeDispose(() => { disposed = true; restoreVisit.abort(); stopRestoreRuntime() }, true)
  function getRestoreOwner(): ResultRestoreOwner {
    const visit = restoreVisit, session = imageMediaSession()
    return { signal: visit.signal, current: () => !disposed && interrogateActive && route.path === '/prompt-builder' && restoreVisit === visit && session === imageMediaSession() }
  }
  return {
    getRestoreOwner,
    isDisposed: () => disposed,
  }
}

type Restore = ReturnType<typeof useResultRestoreOwner>

interface PromptWorkspaceActionsDeps {
  pb: Store
  route: RouteLocationNormalizedLoaded
  restore: Restore
  drawEngine: Ref<DrawEngine>
  animaSession: Anima
  engine: Engine
  livePrompt: Readonly<Ref<string>>
  previewPromptView: Readonly<Ref<string>>
  generationBusy: ComputedRef<boolean>
  resultRevealUrl: Ref<string>
  hiresPreparing: Ref<boolean>
  generationPreparing: Ref<boolean>
  compositionPreparing: Ref<boolean>
  cancelCompositionPreparation: Ref<(() => void) | null>
  cancelInpaintPreparation: () => boolean
  clearInpaintOriginal: () => void
  discardTemp: () => void
  sdQueue: Queue['sdQueue']
  sdErrorReport: Queue['sdErrorReport']
  restoredCount: number
}

// Free-mode adoption replaces these layers. Snapshot only at request and commit,
// not on every keystroke; bound mode already merges around explicit edits.
function freeReferenceDraft(pb: Store) {
  return JSON.stringify([pb.projectId, pb.sceneId, pb.visualDescription, pb.sdParams.negativeCustom,
    pb.outfitOverride, pb.snapshotStyleLayers(), pb.concise])
}

async function applyInterrogateResult(pb: Store, result: InterrogateResult, current: () => boolean, usingMoss: boolean,
  before: string | null, canReplaceScene: () => boolean) {
  if (!current()) return
  if ((result as { engine?: string }).engine === 'heuristic') {
    pb.flash(tComposablesPrompt('pwaInterrogateUnavailable'))
    return { message: tComposablesPrompt('pwaInterrogateUnavailableDraft') }
  }
  const payload = result
  function flash(message: string, captionAdopted = false, boundAssist = false) {
    const model = payload.assistModel?.trim()
    const assistLabel = payload.assistProvider === 'chatgpt' ? (model ? ` ChatGPT（${model}）` : ' ChatGPT')
      : model ? tComposablesPrompt('pwaRoomApiModel', { model }) : tComposablesPrompt('pwaRoomApi')
    const assistNote = payload.assistUsed && captionAdopted
      ? boundAssist ? tComposablesPrompt('pwaAssistBoundSuffix', { assist: assistLabel }) : tComposablesPrompt('pwaAssistGenericSuffix', { assist: assistLabel })
      : ''
    if (payload.warning) pb.flash(`${payload.warning}；${message}`, 5200, 'warning')
    else pb.flash(`${message}${assistNote}`)
  }
  function unchanged(message: string) {
    flash(message)
    return { message: tComposablesPrompt('pwaInterrogateUnchanged', { message }) }
  }
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string' && Boolean(tag.trim())).map(tag => tag.trim()) : []
  const rawTags = strings(payload.tags), characterTags = strings(payload.characterTags)
  const copyrightTags = strings(payload.copyrightTags)
  const rawCaption = typeof payload.caption === 'string' ? payload.caption.trim() : ''
  const sourceIdentityTerms = [...new Set([...characterTags, ...copyrightTags])]
  const subjectMode = payload.assistSubjectMode ?? (pb.isUnbound ? 'free' : 'bound')
  const tagMetadata = payload.mode === 'tag' || usingMoss
  const artistTags = tagMetadata ? strings(payload.styleTags).map(animaArtistTag) : []
  const { isCensorTag, characterConflictNote, collectInterrogateContext, mergeInterrogatedTags } = await import('@/utils/interrogateMerge')
  if (!current()) return
  if (pb.isUnbound) {
    const resolved = resolveFreeInterrogateTags(rawTags, payload.scores, characterTags)
    // Older runtimes lack copyright predictions. Only use an explicit catalogue mapping as fallback.
    const characterKeys = new Set(characterTags.map(normalizeKey))
    const works = copyrightTags.length || !characterKeys.size ? copyrightTags : [...Object.values(STUDIO_PROMPT_SUBJECTS), ...pb.popularCharacters]
      .filter(subject => subject.characterTokens?.some(tag => characterKeys.has(normalizeKey(tag))))
      .flatMap(subject => subject.copyrightTokens ?? [])
    const rating = (['general', 'sensitive', 'questionable', 'explicit'] as const)
      .map(key => [key, payload.rating?.[key]] as const)
      .filter((item): item is readonly [keyof InterrogateResult['rating'], number] => typeof item[1] === 'number' && Number.isFinite(item[1]) && item[1] > 0 && item[1] <= 1)
      .sort((a, b) => b[1] - a[1])[0]?.[0]
    const source = [...new Set([...resolved.tags, ...characterTags, ...works, ...artistTags])]
    const tags = source.filter(tag => !isCensorTag(tag))
    const caption = (payload.mode === 'caption' || payload.assistUsed) && !payload.captionDerived && typeof payload.caption === 'string' ? payload.caption.trim() : ''
    const layout = payload.assistUsed ? parseAssistLayout(payload.assistLayout) : null
    if (!tags.length && !caption && !layout) return unchanged(tComposablesPrompt('pwaNoAdoptableContent'))
    if (tagMetadata && rating && tags.length) tags.unshift(rating === 'general' ? 'safe' : rating)
    if (before !== freeReferenceDraft(pb)) {
      const message = tComposablesPrompt('pwaKeptEditsViewInPanel')
      flash(message)
      return { message, review: [caption, tags.join(', '), layout && JSON.stringify(layout, null, 2)].filter(Boolean).join('\n\n') }
    }
    const prior = pb.referenceInput
    const unchangedCaption = prior?.captionInEditor && pb.visualDescription === prior.caption
    const handwritten = usingMoss && !unchangedCaption ? pb.visualDescription : ''
    pb.clearScene({ keepStory: true })
    pb.setArtistStyleIds([])
    if (!usingMoss) pb.sdParams.negativeCustom = ''
    pb.manualTags = new Set(tags)
    pb.referenceInput = cloneReferenceInput({
      tags, characterTokens: characterTags, copyrightTokens: works,
      rawTags, rawCaption, sourceIdentityTerms, subjectMode, caption,
      captionInEditor: Boolean(caption && !usingMoss), ...(layout ? { layout } : {}),
    })
    pb.visualDescription = usingMoss ? handwritten : caption
    pb.concise = false
    const filtered = source.filter(isCensorTag).length
    const summaryHead = caption && tags.length ? tComposablesPrompt('pwaAdoptedDescAndTags', { count: tags.length }) : caption ? tComposablesPrompt('pwaAdoptedDesc') : tags.length ? tComposablesPrompt('pwaAdoptedTags', { count: tags.length }) : tComposablesPrompt('pwaAdoptedLayout')
    const clauses = [summaryHead]
    if (usingMoss && layout) clauses.push(tComposablesPrompt('pwaClauseLayoutRegions', { count: layout.items.length }))
    if (handwritten.trim()) clauses.push(tComposablesPrompt('pwaClauseKeptHandwritten'))
    if (filtered) clauses.push(tComposablesPrompt('pwaClauseFilteredCensor', { count: filtered }))
    if (resolved.removed.length) clauses.push(tComposablesPrompt('pwaClauseDroppedConflicts', { count: resolved.removed.length }))
    flash(clauses.join(tComposablesPrompt('pwaClauseJoiner')), Boolean(caption))
    return
  }
  const { isReferenceWardrobeTag, splitReferenceTags } = await import('@/utils/interrogateReference')
  if (!current()) return
  const castCharacters = pb.cast.flatMap(member => member.source === 'studio' ? [] :
    pb.popularCharacters.filter(character => character.id === member.characterId))
  const castAliases = [...Object.values(STUDIO_PROMPT_SUBJECTS).flatMap(character => character.characterTokens),
    ...castCharacters.flatMap(character => [...character.identityTokens, character.displayName, character.originalName])]
  const reference = splitReferenceTags(rawTags, {
    knownCharacterTags: [...characterTags, ...copyrightTags, ...castAliases,
      ...pb.popularCharacters.flatMap(character => [...character.exactTokens, ...character.aliases])],
    catalog: pb.tags,
  })
  const assistCaption = payload.assistUsed && payload.assistSubjectMode === 'bound'
    && !payload.captionDerived && typeof payload.caption === 'string' ? payload.caption.trim() : ''
  const assistLayout = payload.assistUsed ? parseAssistLayout(payload.assistLayout) : null
  const characterBoxes = referenceCharacterCount(assistLayout)
  const referenceOutfits = pb.cast.length > 1 ? referenceCastPeople(assistLayout ?? undefined) : []
  const singleOutfit = pb.cast.length > 1 ? singleReferenceCastOutfit({
    tags: reference.tags, rawTags, sourceIdentityTerms, layout: assistLayout ?? undefined,
  }) : ''
  const wardrobePreset = pb.outfitOverride?.presetId ? pb.outfitOverride : null
  // A free caption can mix identity with clothes and scenery. Only structured tags
  // and bound-mode de-identified assist prose/layout enter the transferable layer;
  // never overwrite the user's own prose.
  if (!reference.tags.length && !artistTags.length && !assistCaption && !assistLayout) {
    return unchanged(tComposablesPrompt('pwaNoSafeNonIdTags'))
  }
  if (!canReplaceScene()) {
    const message = tComposablesPrompt('pwaKeptSceneViewInPanel')
    flash(message)
    return { message, review: [assistCaption, [...reference.tags, ...artistTags].join(', '),
      assistLayout && JSON.stringify(assistLayout, null, 2)].filter(Boolean).join('\n\n') }
  }
  const subject = pb.subject
  const popularChar = subject.kind === 'popular' ? findCharacter(pb.popularCharacters, subject.characterId) : null
  const legacyOutfit = subject.kind === 'popular' && popularChar && subject.outfitId !== defaultOutfit(popularChar)?.id
  const keepLeadOutfit = Boolean((pb.castLead?.outfitExplicit ?? legacyOutfit) || wardrobePreset)
  const useFlatOutfit = pb.cast.length <= 1 && characterBoxes < 2 && !keepLeadOutfit
  const blueprint = subject.kind === 'popular' && subject.blueprintId ? findBlueprint(pb.sceneBlueprints, subject.blueprintId) : null
  const studioScene = subject.kind === 'studio' ? pb.activeScene : null
  const context = collectInterrogateContext(subject.kind === 'popular'
    ? {
        kind: 'popular', character: popularChar ? {
          identityTokens: popularChar.identityTokens,
          exactTokens: popularChar.exactTokens,
          aliases: popularChar.aliases,
          outfitTokens: pb.outfitOverride?.tokens ?? (findOutfit(popularChar, subject.outfitId) ?? defaultOutfit(popularChar))?.tokens,
        } : null,
      }
    : { kind: 'studio', charPrompt: pb.charPrompt })
  const castIdentity = [...context.identityTokens, ...castCharacters.flatMap(character => character.identityTokens),
    ...pb.cast.filter(member => member.source === 'studio').flatMap(member => tokenize(CHAR_PROMPT[member.characterId]))]
  const priorReference = new Set((pb.referenceInput?.tags ?? []).map(normalizeKey))
  const userTags = new Set([...pb.manualTags].filter(tag => !priorReference.has(normalizeKey(tag))))
  const referenceArtists = pb.artistStyleIds.length || [...userTags].some(tag => normalizeKey(tag).startsWith('@')) ? [] : artistTags
  // The new picture replaces the previous reference layer, never unrelated
  // explicit user edits. The target's identity is supplied only by its own data.
  const identityOnly = standaloneIdentityTokens(castIdentity)
  const inheritedShot = pb.directorSources.shot === 'scene'
  const inheritedLighting = pb.directorSources.lighting === 'scene'
  // Explicit director choices participate in the same conflict rules as manual
  // edits. Inherited scene defaults will be cleared below, so cannot veto the reference.
  const protectedTags = new Set([
    ...userTags,
    ...tokenize(!inheritedShot ? SHOT.find(option => option.id === pb.selections.shot)?.prompt ?? '' : ''),
    ...tokenize(!inheritedLighting ? LIGHTING.find(option => option.id === pb.selections.lighting)?.prompt ?? '' : ''),
  ])
  const merged = mergeInterrogatedTags({
    tags: useFlatOutfit ? reference.tags : reference.tags.filter(tag => !isReferenceWardrobeTag(tag) && !isOutfitToken(tag)),
    manualTags: protectedTags,
    protectedManualTags: protectedTags,
    identityTokens: subject.kind === 'popular' ? identityOnly : castIdentity,
    sceneTokens: [],
    shot: inheritedShot ? null : pb.selections.shot,
    replaceOutfit: subject.kind === 'popular',
  })
  const next = new Set(userTags)
  const accepted = new Set(merged.accepted)
  const rejected = new Set([...merged.conflicts.map(item => item.tag), ...merged.filtered])
  // Capture even clothing duplicated by the current role. Otherwise switching
  // to a different role would lose same-family clothes, shirts or coats.
  const referenceOutfit = subject.kind === 'popular' && useFlatOutfit ? reference.tags.filter(tag => {
    const key = normalizeKey(tag)
    return !rejected.has(key) && isOutfitToken(key)
  }).map(normalizeKey) : []
  for (const tag of accepted) if (!referenceOutfit.includes(tag)) next.add(tag)
  for (const tag of referenceArtists) next.add(tag)
  if (!accepted.size && !referenceOutfit.length && !referenceArtists.length && !assistCaption && !assistLayout && !singleOutfit) {
    return unchanged(tComposablesPrompt('pwaRefTagsDuplicate'))
  }
  // A reference replaces inherited rendering input in both subject modes.
  // Detach the studio scene only after accepting transferable tags; retain
  // handwritten prose, edited story and explicit edits, retiring inherited story.
  if (studioScene) {
    const style = pb.snapshotStyleLayers(), description = pb.visualDescription
    pb.clearScene({ keepStory: pb.story !== pb.sceneBaseStory })
    pb.restoreStyleLayers({ ...style, randomVariation: null, referenceInput: null })
    pb.outfitOverride = wardrobePreset
    pb.visualDescription = description
  }
  if (blueprint) pb.setPopularBlueprint(null)
  pb.clearInheritedDirectorValues()
  if (subject.kind === 'popular') {
    if (referenceOutfit.length) pb.setOutfitOverride(referenceOutfit, merged.replacedOutfitGroup)
    else if (!pb.outfitOverride?.presetId) pb.clearOutfitOverride()
  }
  pb.manualTags = next
  const userKeys = new Set([...userTags].map(tag => normalizeKey(pb.tagDictionary.canonicalize(tag))))
  const sourceTags = [...pb.manualTags].filter(tag => !userKeys.has(normalizeKey(tag)))
  pb.referenceInput = cloneReferenceInput({
    tags: sourceTags, subjectMode, rawTags, rawCaption, sourceIdentityTerms,
    characterTokens: characterTags, copyrightTokens: copyrightTags,
    ...(assistCaption ? { caption: assistCaption, captionInEditor: false } : {}),
    ...(assistLayout ? { layout: assistLayout } : {}),
  })
  let dressedActors = 0
  if (pb.cast.length > 1) pb.cast.forEach((member, index) => {
    if (referenceOutfits.length > 1) {
      const person = referenceOutfits[index]
      if (!member.outfitExplicit && !isCustomCastOutfit(member.outfitId) && !(index === pb.leadPosition && wardrobePreset?.presetId) && person
        && referenceOutfitText(mossReferencePerformance(person, sourceIdentityTerms).outfit)) dressedActors++
    } else if (member.outfitId === 'custom' && singleOutfit) {
      pb.updateCastMember(index, { outfitPrompt: singleOutfit })
      dressedActors++
    }
  })
  const note = characterConflictNote(characterTags, castIdentity, [...context.aliases, ...castAliases,
    ...castCharacters.flatMap(character => character.aliases)])
  const adoptedTagCount = new Set([...accepted, ...referenceOutfit, ...referenceArtists]).size
  const parts = [adoptedTagCount
    ? tComposablesPrompt('pwaAdoptedRefTags', { count: adoptedTagCount })
    : assistCaption ? tComposablesPrompt('pwaAdoptedRefDesc') : tComposablesPrompt('pwaAdoptedRefLayout')]
  if (usingMoss && assistLayout) parts.push(tComposablesPrompt('pwaClauseLayoutRegions', { count: assistLayout.items.length }))
  const castSize = pb.cast.length
  if (usingMoss && characterBoxes > castSize && castSize) {
    parts.push(tComposablesPrompt('pwaRefCharBoxes', { count: characterBoxes }))
  } else if (castSize > 1 && characterBoxes < castSize) {
    parts.push(usingMoss ? tComposablesPrompt('pwaRefMossReposition') : tComposablesPrompt('pwaRefKeepOwnOutfits'))
  }
  if (dressedActors) parts.push(referenceOutfits.length > 1
    ? tComposablesPrompt('pwaRefReplacedOutfitsLR', { count: dressedActors })
    : tComposablesPrompt('pwaRefAppliedSameOutfit', { count: dressedActors }))
  if (referenceOutfit.length) parts.push(tComposablesPrompt('pwaRefOutfitKept'))
  if (referenceArtists.length) parts.push(tComposablesPrompt('pwaRefArtistsPlaced'))
  if (reference.excludedIdentity.length) parts.push(tComposablesPrompt('pwaRefExcludedId', { count: reference.excludedIdentity.length }))
  if (reference.uncertain.length) parts.push(tComposablesPrompt('pwaRefUncertain', { count: reference.uncertain.length }))
  if (assistCaption) {
    if (pb.visualDescription.trim()) parts.push(tComposablesPrompt('pwaRefKeptHandwritten'))
  } else if (payload.mode === 'caption') {
    parts.push(tComposablesPrompt('pwaRefStructuredNoOverwrite'))
  }
  if (merged.conflicts.length) parts.push(tComposablesPrompt('pwaRefSkippedConflicts', { count: merged.conflicts.length, reason: merged.conflicts[0].reason }))
  if (merged.filtered.length) parts.push(tComposablesPrompt('pwaRefFilteredNoise', { count: merged.filtered.length }))
  if (note) parts.push(note)
  flash(parts.join('；'), Boolean(assistCaption), true)
}

async function prepareResultUpscale(source: HiresSource, method: AnimaPixelUpscaler, classic: boolean, signal: AbortSignal) {
  const { blob, metadata } = source.result
  const recipe = source.anima?.request ?? metadata
  if (!recipe.prompt || !recipe.modelId || !Number.isSafeInteger(recipe.seed) || recipe.seed! < 0
    || !Number.isInteger(recipe.steps) || recipe.steps < 1 || !Number.isFinite(recipe.cfg)) {
    throw new Error(tComposablesPrompt('pwaMissingSamplingRecipe'))
  }
  const bitmap = await createImageBitmap(blob)
  const { width, height } = bitmap
  bitmap.close()
  signal.throwIfAborted()
  const uploaded = await apiClient.request<{ ok: boolean; name: string }>('/api/anima/images/raw', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob, signal, timeoutMs: 30_000,
  })
  if (!uploaded.ok || !uploaded.name) throw new Error(tComposablesPrompt('pwaUpscaleUploadFailed'))
  return {
    family: 'anima' as const,
    context: source.anima?.context ?? source.context,
    request: {
      prompt: recipe.prompt, negative: recipe.negative, modelId: recipe.modelId, profileId: recipe.profileId,
      loraId: recipe.loraId, loraStrength: recipe.loraStrength, character: recipe.character,
      width, height, steps: recipe.steps, cfg: recipe.cfg, seed: recipe.seed,
      ...animaResultUpscaleSettings(method, classic), initImage: uploaded.name,
    },
  }
}

/** Owns prompt workspace user actions: generate, upscale, cancel, stash/seed reuse, interrogate & copy. */
export function usePromptWorkspaceActions(deps: PromptWorkspaceActionsDeps) {
  const {
    pb, route, restore, drawEngine, animaSession, engine,
    livePrompt, previewPromptView, generationBusy, resultRevealUrl,
    generationPreparing, hiresPreparing, compositionPreparing, cancelCompositionPreparation,
    cancelInpaintPreparation, clearInpaintOriginal, discardTemp,
    sdQueue, sdErrorReport, restoredCount,
  } = deps

  let hiresPreparation: AbortController | null = null
  let generationPreparation = 0
  function cancelGenerationPreparation() { generationPreparation++; generationPreparing.value = false }
  function cancelHiresPreparation() {
    hiresPreparation?.abort()
    hiresPreparation = null
    hiresPreparing.value = false
  }
  onScopeDispose(cancelHiresPreparation, true)
  onScopeDispose(cancelGenerationPreparation, true)

  // A bound reference may follow a new role, but must not replace a scene
  // chosen while its image was being read. Track each choice, including A→B→A.
  let sceneRevision = 0
  watch(() => pb.subject.kind === 'popular'
    ? pb.subject.blueprintId && `popular:${pb.subject.blueprintId}`
    : pb.sceneId && `studio:${pb.sceneId}`, scene => {
    if (scene) sceneRevision++
  }, { flush: 'sync' })

  function captureInterrogateTarget(): InterrogateTarget {
    const owner = restore.getRestoreOwner()
    const { projectId, isUnbound } = pb
    const before = isUnbound ? freeReferenceDraft(pb) : null
    const scene = sceneRevision
    const usingMoss = route.query.engine === 'moss'
    return {
      signal: owner.signal,
      current: () => owner.current() && pb.projectId === projectId && pb.isUnbound === isUnbound,
      async apply(result, current) {
        if (!current()) return
        // Bound-mode filtering always needs aliases. Free results only need
        // the catalog to infer missing copyright tags for a known character.
        if (!pb.isUnbound || (result.characterTags.length && !result.copyrightTags.length)) await pb.loadPopularCatalog()
        if (current()) return applyInterrogateResult(pb, result, current, usingMoss, before, () => scene === sceneRevision)
      },
    }
  }

  function handleInterrogateError(message: string) {
    pb.flash(tComposablesPrompt('pwaInterrogateFailed', { message }))
  }

  /** 分类恢复：对应旧版 runSDRecovery */
  async function copyPrompt() {
    const copied = await copyText(previewPromptView.value)
    pb.flash(copied ? tComposablesPrompt('pwaPromptCopied') : tComposablesPrompt('pwaCopyFailed'))
    return copied
  }

  function cancelGeneration() {
    cancelSpeculative({ lane: 'recipe', reason: 'client-cancel' })
    if (generationPreparing.value) { cancelGenerationPreparation(); return }
    if (hiresPreparing.value) { cancelHiresPreparation(); return }
    if (compositionPreparing.value) cancelCompositionPreparation.value?.()
    else if (!cancelInpaintPreparation()) engine.cancelGeneration()
  }

  /**
   * 画师选满后再点（2026-08-30 UX 审计 P1）：面板内已有就地提示，这里补一条
   * toast——画师网格在折叠面板里，提示有可能被滚出视野。
   */
  function onArtistLimitReached(max: number) {
    pb.flash(tComposablesPrompt('pwaArtistLimit', { max }))
  }

  /**
   * 队列为什么暂停（2026-08-30 UX 审计 P1）。
   *
   * 队列面板原本只写「已暂停」——用户不知道是任务失败了、还是自己按的暂停。
   * 失败时 sdErrorReport 里已有分类结论（中文标题 + 建议），直接引过来；快照
   * 恢复导致的暂停单独说明来源。手动暂停不需要解释，返回空串。
   */
  const queuePausedReason = computed(() => {
    if (!sdQueue.paused.value) return ''
    if (sdErrorReport.value) return `${sdErrorReport.value.title}：${sdErrorReport.value.message}`
    if (restoredCount > 0) return tComposablesPrompt('pwaRestoredQueueHint')
    return ''
  })

  /** Unknown requests always recover the frozen attempt, including tool callers. */
  function retryAnima() {
    if (generationBusy.value) return
    void animaSession.generate()
  }

  // ── F2：上一张未入册成片的找回 / 显式丢弃 ─────────────────────────────
  /** 失败/取消后画布旁可「找回上一张」（Anima/Krea 暂存；SD 旧图从未离开画布）。 */
  const hasStashedResult = computed(() => Boolean(animaSession.stashedResult.value))
  function onRestoreStashed() {
    if (animaSession.restoreStashedResult()) {
      resultRevealUrl.value = ''
      pb.flash(tComposablesPrompt('pwaRestoredUnarchived'))
    }
  }

  /** 「清除」是显式丢弃：临时缓冲同步清掉，避免下次进页又被找回。 */
  function onClearResult() {
    clearInpaintOriginal()
    resultRevealUrl.value = ''
    discardTemp()
    animaSession.discardStashedResult()
    engine.clearDisplayedResult()
  }

  function reuseLastSeed() {
    const seed = engine.displayResultSeed.value ?? pb.lastSeed
    if (seed == null || seed < 0) {
      pb.flash(tComposablesPrompt('pwaNoSeedToReuse'))
      return
    }
    pb.sdParams.seed = seed
    pb.sdParams.seedLock = true
    pb.flash(tComposablesPrompt('pwaLockedSeed', { seed }))
  }

  async function callGenerate(): Promise<void> {
    if (generationBusy.value) return
    if (animaSession.hasPending.value) { await animaSession.recover(); return }
    const activeEngine = drawEngine.value
    if (!isActiveDrawEngine(activeEngine)) {
      pb.flash(tComposablesPrompt('pwaLegacySdHint'))
      return
    }
    const subject = pb.subject, attempt = ++generationPreparation
    const clickedAt = performance.now()
    const current = () => attempt === generationPreparation && !restore.isDisposed() && route.path === '/prompt-builder' && pb.subject === subject
    generationPreparing.value = true
    try {
      if (pb.isUnbound) await pb.loadPopularCatalog()
      if (!current() || activeEngine !== drawEngine.value) return
      if (!livePrompt.value) { pb.flash(tComposablesPrompt('pwaNeedSceneOrStory')); return }
      generationPreparing.value = false
      if (activeEngine === 'anima') {
        const stopPrepWatch = watch(
          () => [animaSession.state.value.progress, animaSession.state.value.phase] as const,
          ([prog, phase]) => {
            if (typeof prog === 'number' && prog > 0) {
              const job = animaSession.state.value.job as { postStepTiming?: { recipeWarmHit?: boolean } } | null
              const recipeWarmHit = Boolean(job?.postStepTiming?.recipeWarmHit)
              recordImagePrepareMetric({
                engine: 'anima',
                prepareToSamplingMs: performance.now() - clickedAt,
                recipeWarmHit,
              })
              stopPrepWatch()
            } else if (phase === 'idle' || phase === 'failed' || phase === 'cancelled' || phase === 'succeeded') {
              stopPrepWatch()
            }
          },
        )
      }
      await animaSession.generate()
    } catch (error) {
      if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('pwaPrepFailed'))
    } finally {
      if (generationPreparation === attempt) generationPreparing.value = false
    }
  }

  async function upscaleCurrentResult(method: AnimaPixelUpscaler, classic = false): Promise<void> {
    if (generationBusy.value || restore.isDisposed() || drawEngine.value !== 'anima') return
    if (animaSession.hasPending.value) { pb.flash(tComposablesPrompt('pwaResolvePendingFirst')); return }
    const result = animaSession.state.value.result
    if (!result || engine.displayResultUrl.value !== result.url) return
    const source: HiresSource = {
      result,
      anima: animaSession.resultSubmission(),
      context: animaSession.state.value.resultContext ?? null,
    }
    const preparation = new AbortController()
    const identity = runtimeResourceIdentity()
    const current = () => !preparation.signal.aborted && !restore.isDisposed() && identity === runtimeResourceIdentity()
      && drawEngine.value === 'anima' && engine.displayResultUrl.value === result.url
    hiresPreparation = preparation
    hiresPreparing.value = true
    try {
      const submission = await prepareResultUpscale(source, method, classic, preparation.signal)
      if (!current()) return
      cancelHiresPreparation()
      await animaSession.generate({}, submission)
    } catch (error) {
      if (current()) pb.flash(error instanceof Error ? error.message : tComposablesPrompt('pwaUpscaleFailed'))
    } finally {
      if (hiresPreparation === preparation) cancelHiresPreparation()
    }
  }

  return {
    captureInterrogateTarget,
    handleInterrogateError,
    copyPrompt,
    cancelGeneration,
    onArtistLimitReached,
    queuePausedReason,
    retryAnima,
    hasStashedResult,
    onRestoreStashed,
    onClearResult,
    reuseLastSeed,
    callGenerate,
    upscaleCurrentResult,
  }
}
