import { kreaStylesFromState, kreaStyleState } from '@/utils/kreaStyleSelection'
import { assertRequestOwner, clearRequestDraft, writeRequestDraft } from '@/storage/requestDraft'
import { ref, toRaw } from 'vue'
import { apiClient } from '@/api/client'
import { AcceptedTaskTerminalError, TaskSubmissionRejected } from '@/application/artwork/taskResultIdentity'
import { submitRuntimeTask, waitForRuntimeTask, getRuntimeTaskByKey, cancelRuntimeTaskKey, runtimeResultPath, taskMessage, type TaskRecord } from '@/api/runtimeTasks'
import { getDesktopWindowRole, hasRuntimeTaskSession, runtimeTaskDraftSlot } from '@/platform/desktop/runtime'
import { chatProfile } from '@/storage/chatProfile'
import { CHAR_PROMPT, usePromptBuilderStore } from '@/stores/promptBuilderStore'
import { useSceneStore } from '@/stores/sceneStore'
import { newImageRequestDraft, readImageRequestDraft, type ImageRequestDraft } from '@/storage/imageRequestDraft'
import { COMPANION_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'
import { sameTempResultOwner, tempResultOwner, type TempResultOwner } from '@/utils/tempResult'
import { DRAW_ENGINE_SETTING, STARTER_MODEL_SETTING, settingsRepository } from '@/storage/settingsRepository'
import { readDrawingSettings } from '@/storage/drawingSettings'
import { initialAnimaState } from '@/composables/generation/useAnimaSession'
import { animaRequestPayload, closestSupportedSize, ANIMA_LORA_BY_CHARACTER, type AnimaStatusResponse, type AnimaSubmission } from '@/composables/generation/animaSessionContract'
import { buildAnimaRequest, nativeAnimaRequestBlocker } from '@/composables/generation/animaRequest'
import { useUnifiedPromptAssembly, type UnifiedPromptAssemblyState } from '@/composables/useUnifiedPromptAssembly'
import { checkCompanionImageTask, companionImageBusy, companionImageStopped, syncCompanionImageReceipt } from '@/composables/tasks/companionImageReceipt'
import { archiveTaskResult } from '@/composables/tasks/taskArtwork'
import { interrogateImage } from '@/api/interrogateImage'
import type { InterrogateResult } from '@/types/generation'
import { assertWorkspaceMediaAuthority, type MediaSource } from '@/platform/desktop/workspaceMediaSource'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { captureResultContext, type ResultContextInput } from '@/utils/resultContext'
import { endfieldAnimaBinding, isNoLoraNativeAnimaModel } from '@/utils/loraCatalog'
import { defaultOutfit, findCharacter, findOutfit } from '@/utils/popularContent'
import type { AnimaGenerationState } from '@/types/anima'
import { characterControlTokens, isManualR18Tags, normalizeKey } from '@/utils/promptPolicy'
import { plainEnglish } from '@/utils/promptCompiler'
import { collectInterrogateContext, mergeInterrogatedTags } from '@/utils/interrogateMerge'
import { isOutfitToken, standaloneIdentityTokens } from '@/utils/wardrobeContent'
import { splitReferenceTags } from '@/utils/interrogateReference'
import { animaArtistTag } from '@/config/artistStyles'
import { sceneDirectorSources } from '@/utils/promptPrimitives'
import { CARD_SPRITE_EMOTIONS, type CardSpriteEmotion } from '@/utils/chatCardSprites'
import type { CompanionChatImage } from '@/types/companion'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

interface CompanionImageArgs {
  character: string; description: string; visualDescription?: string; outfit?: string; mature?: boolean
  allowUnbound?: boolean; noArtist?: boolean
}
type CompanionPromptDraft = UnifiedPromptAssemblyState & ResultContextInput & { story: string }
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(toRaw(value))) as T

function validateCompanionImageArgs(args: CompanionImageArgs, reference: boolean): void {
  if (!args || typeof args.character !== 'string' || !args.character.trim() || args.character.length > 80
    || typeof args.description !== 'string' || !args.description.trim() || args.description.length > 1200
    || (args.outfit !== undefined && (typeof args.outfit !== 'string' || !args.outfit.trim() || args.outfit.length > 100))
    || (args.mature !== undefined && typeof args.mature !== 'boolean')
    || (args.visualDescription !== undefined && (typeof args.visualDescription !== 'string' || args.visualDescription.length > 8000))) throw new Error(tComposablesCompanionLazy('drawArgsInvalid'))
  const visual = args.visualDescription?.trim() || ''
  if (visual && !plainEnglish(visual)) throw new Error(tComposablesCompanionLazy('visualMustBeEnglish'))
  if (!reference && !visual) throw new Error(tComposablesCompanionLazy('visualMissingEnglish'))
}

/** A detached compiler input: generating in chat never changes the workbench's handwritten draft. */
function companionPromptDraft(pb: ReturnType<typeof usePromptBuilderStore>, args: CompanionImageArgs,
  state: AnimaGenerationState, inferred?: InterrogateResult, report?: (message: string) => void): CompanionPromptDraft {
  const studio = args.character === 'nene' || args.character === 'natsume'
  const character = studio ? null : findCharacter(pb.popularCharacters, args.character)
  const unbound = !studio && !character && args.allowUnbound === true
  if (!studio && !character && !unbound) throw new Error(tComposablesCompanionLazy('companionUnboundCharacter'))
  const requestedOutfit = args.outfit?.trim() || 'default'
  const outfit = character ? requestedOutfit === 'default' ? defaultOutfit(character)
    : findOutfit(character, requestedOutfit) || character.outfits.find(item => item.name === requestedOutfit) : null
  if (character && !outfit) throw new Error(tComposablesCompanionLazy('outfitNotFoundInCatalog'))
  if ((studio || unbound) && requestedOutfit !== 'default' && !/^[a-z0-9_ -]+$/i.test(requestedOutfit)) throw new Error(tComposablesCompanionLazy('studioOutfitMustBeEnglish'))
  const matureTokens = new Set(pb.tags.filter(tag => tag.cat === 'Mature').map(tag => normalizeKey(tag.en)))
  const visual = args.visualDescription?.trim() || (plainEnglish(args.description) ? args.description.trim() : '')
  const mature = args.mature === true || requestedOutfit === 'nsfw_nude'
    || isManualR18Tags([requestedOutfit, ...visual.split(/[\s,;.]+/), ...(inferred?.tags ?? [])], matureTokens)
    || Boolean(inferred && Math.max(inferred.rating.questionable, inferred.rating.explicit) > Math.max(inferred.rating.general, inferred.rating.sensitive))
  const char = studio ? args.character as 'nene' | 'natsume' : unbound ? 'none' : pb.char
  const manual = new Set<string>()
  if ((studio || unbound) && requestedOutfit !== 'default') {
    const token = requestedOutfit === 'nsfw_nude' ? 'nude' : normalizeKey(requestedOutfit)
    const controls = characterControlTokens({ prompt: token, tags: [token], rating: mature ? 'R18' : 'All' }, char, { [char]: state.loraId })
    for (const value of controls.length ? controls : [token]) manual.add(value)
  }
  if (mature) manual.add('nsfw')
  const draft: CompanionPromptDraft = {
    cast: [], castLead: null, leadPosition: 0, effectiveCastFormation: 'row', castInteraction: '',
    char, charPrompt: CHAR_PROMPT[char], subject: character && outfit
      ? { kind: 'popular', characterId: character.id, outfitId: outfit.id, blueprintId: null, outfitExplicit: requestedOutfit !== 'default' } : { kind: 'studio' },
    isPopular: Boolean(character), sceneId: null, activeScene: null, story: args.description.trim(), visualDescription: visual,
    artistStyleIds: args.noArtist ? [] : [...pb.artistStyleIds], directorMode: pb.directorMode, colorMood: null, concise: pb.concise, emotionPrompt: '',
    manualTags: manual, randomVariation: null, referenceInput: null, selections: { emotion: [], shot: null, lighting: null, composition: null },
    directorSources: sceneDirectorSources(),
    characters: copy(pb.characters), loraMeta: copy(pb.loraMeta), modelProfiles: copy(pb.modelProfiles), tags: copy(pb.tags),
    popularCharacters: copy(pb.popularCharacters), sceneBlueprints: [], outfitOverride: null,
    sdModelName: pb.sdModelName, sdParams: copy(pb.sdParams), projectId: pb.projectId,
  }
  if (!inferred) return draft
  const reference = splitReferenceTags(inferred.tags, {
    knownCharacterTags: [...inferred.characterTags, ...pb.popularCharacters.flatMap(item => [...item.exactTokens, ...item.aliases])], catalog: draft.tags,
  })
  const identity = collectInterrogateContext(character ? { kind: 'popular', character: {
    identityTokens: character.identityTokens, exactTokens: character.exactTokens, aliases: character.aliases, outfitTokens: outfit?.tokens,
  } } : { kind: 'studio', charPrompt: draft.charPrompt })
  // An explicit outfit is a user instruction. Default clothes may be replaced by the reference layer.
  const protectedTags = new Set([...manual, ...(character && requestedOutfit !== 'default' ? outfit?.tokens ?? [] : [])])
  const merged = mergeInterrogatedTags({ tags: reference.tags, manualTags: protectedTags, protectedManualTags: protectedTags,
    identityTokens: character ? standaloneIdentityTokens(identity.identityTokens) : identity.identityTokens,
    sceneTokens: [], shot: null, replaceOutfit: Boolean(character) })
  const rejected = new Set([...merged.conflicts.map(item => item.tag), ...merged.filtered])
  const referenceOutfit = character && requestedOutfit === 'default' ? reference.tags.filter(tag => {
    const key = normalizeKey(tag)
    return !rejected.has(key) && isOutfitToken(key)
  }).map(normalizeKey) : []
  for (const tag of merged.accepted) if (!referenceOutfit.includes(tag)) draft.manualTags.add(tag)
  if (state.family === 'anima' && !pb.artistStyleIds.length) {
    for (const tag of inferred.styleTags) draft.manualTags.add(animaArtistTag(tag))
  }
  if (!merged.accepted.length && !referenceOutfit.length) throw new Error(tComposablesCompanionLazy('refImageNoUsableTags'))
  report?.(tComposablesCompanionLazy('refImageTagsAdopted', { count: merged.accepted.length + referenceOutfit.filter(tag => !merged.accepted.includes(tag)).length, name: character?.displayName || (char === 'nene' ? tComposablesCompanionLazy('charNene') : tComposablesCompanionLazy('charNatsume')) }))
  return referenceOutfit.length ? { ...draft, outfitOverride: { tokens: referenceOutfit, replaced: outfit?.name ?? null } } : draft
}

interface CompanionImageResult {
  taskId: string; resultPath: string; output: string; character: string; description: string
  imageId?: string; artworkId?: string
}

async function prepare(args: CompanionImageArgs, options: { referenceImage?: string | Readonly<MediaSource>; signal: AbortSignal; report?: (message: string) => void }): Promise<AnimaSubmission> {
  const { signal, report } = options
  const pb = usePromptBuilderStore()
  report?.(tComposablesCompanionLazy('readingStudioDrawSettings'))
  const [, status] = await Promise.all([
    Promise.all([chatProfile.refresh(), pb.dataReady ? Promise.resolve() : pb.loadData()]),
    apiClient.request<AnimaStatusResponse>('/api/creative/status', { cache: 'no-store', cachePolicy: 'bypass', timeoutMs: 10_000, signal, validate: value => value.ok === true }),
  ])
  signal.throwIfAborted()
  const family = settingsRepository.get(DRAW_ENGINE_SETTING) || 'anima'
  const saved = readDrawingSettings(family)
  const state = initialAnimaState(family)
  const models = (status.models || []).filter(model => model.family === family)
  const desired = saved?.modelId || (family === 'anima' ? settingsRepository.get(STARTER_MODEL_SETTING) : null)
  const model = desired ? models.find(item => item.id === desired) : models.find(item => item.available !== false)
  if (!model || model.available === false) throw new Error(tComposablesCompanionLazy('studioModelNotReady'))
  if (!status.online && status.managedStartAvailable !== true) throw new Error(tComposablesCompanionLazy('drawServiceNotConnected'))
  state.models = models; state.loras = status.loras || []; state.styleLoras = status.styleLoras || []
  state.modelId = model.id; state.provider = status.provider === 'native' ? 'native' : 'comfy'
  if (!saved) {
    const defaults = model.defaults
    state.steps = Number(defaults?.steps) || state.steps
    state.cfg = typeof defaults?.cfg === 'number' && Number.isFinite(defaults.cfg) ? defaults.cfg : state.cfg
    state.sampler = String(defaults?.sampler || state.sampler); state.scheduler = String(defaults?.scheduler || state.scheduler)
    if (typeof defaults?.loraStrength === 'number') state.loraStrength = defaults.loraStrength
    if (typeof defaults?.teaCache === 'boolean') state.teaCache = defaults.teaCache
    if (typeof defaults?.teaCacheThresh === 'number') state.teaCacheThresh = defaults.teaCacheThresh
    const [width, height] = closestSupportedSize(model, pb.lastRecommendedSize).split('x').map(Number)
    state.width = width; state.height = height
  }
  const studio = args.character === 'nene' || args.character === 'natsume'
  let popularMatched = !studio && Boolean(findCharacter(pb.popularCharacters, args.character))
  if (!studio && !popularMatched) {
    await pb.loadPopularCharacter(args.character)
    popularMatched = Boolean(findCharacter(pb.popularCharacters, args.character))
  }
  signal.throwIfAborted()
  const unbound = !studio && !popularMatched && args.allowUnbound === true
  const nativeNoLora = isNoLoraNativeAnimaModel(model)
  const binding = nativeNoLora ? null : endfieldAnimaBinding(studio || unbound ? null : args.character, family, model.id)
  state.loraId = family === 'krea2' || unbound || nativeNoLora ? '' : studio ? state.characterLoraEnabled === false ? '' : ANIMA_LORA_BY_CHARACTER[args.character as 'nene' | 'natsume'] : binding?.loraId ?? ''
  if (binding && saved?.loraId !== binding.loraId) state.loraStrength = binding.loraStrength
  if (state.loraId) {
    await useSceneStore().loadLoraCatalog()
    signal.throwIfAborted()
    if (!pb.loraMeta.some(meta => meta.id === state.loraId || meta.name === state.loraId)) throw new Error(tComposablesCompanionLazy('charLoraMetaNotReady'))
  }
  if (args.noArtist) Object.assign(state, kreaStyleState([]), { kreaStyleRecipeId: '' })
  for (const row of kreaStylesFromState(state)) {
    if (!state.styleLoras.some(style => style.id === row.id && style.available !== false)) throw new Error(tComposablesCompanionLazy('styleLoraNotReady', { id: row.id }))
  }
  const inferred = options.referenceImage ? (report?.(tComposablesCompanionLazy('interrogatingRefImage')), await interrogateImage(options.referenceImage, signal)) : undefined
  signal.throwIfAborted()
  const draft = companionPromptDraft(pb, args, state, inferred, report)
  const engine = ref(family), modelId = ref(state.modelId), loraId = ref(state.loraId)
  const assembly = useUnifiedPromptAssembly(draft, ref(''), engine, modelId, loraId, ref(state.kreaStyleRecipeId))
  const request = buildAnimaRequest({ subject: draft.subject, char: draft.char, state, profile: assembly.modelProfile.value,
    prompt: assembly.positivePrompt.value, negative: assembly.negativePrompt.value })
  if (!request.prompt.trim()) throw new Error(tComposablesCompanionLazy('emptyVisualPrompt'))
  if (state.provider === 'native') {
    const blocked = nativeAnimaRequestBlocker(state.models, request)
    if (blocked) throw new Error(blocked)
  }
  const context = { ...captureResultContext(draft, family === 'krea2' ? state.kreaStyleRecipeId : undefined), source: 'companion-chat' }
  return { family, request, context }
}

/** Chat retains the request until its image message has been durably saved. */
export async function acknowledgeCompanionImage(taskId: string) {
  const slot = runtimeTaskDraftSlot(COMPANION_IMAGE_REQUEST_KEY)
  const draft = readImageRequestDraft(slot)
  if (draft?.resultId !== taskId) return
  assertRequestOwner(draft, hasRuntimeTaskSession())
  await clearRequestDraft(slot, draft)
}

/** Both chat surfaces resume the frozen request before accepting a new drawing intent. */
export async function generateCompanionImage(args: CompanionImageArgs, options: {
  character: string; referenceImage?: () => Promise<string | Readonly<MediaSource> | undefined>
  signal: AbortSignal; report?: (message: string) => void
}): Promise<CompanionImageResult> {
  if (!isLocalStudioHost()) throw new Error(tComposablesCompanionLazy('companionDrawLocalOnly'))
  const slot = runtimeTaskDraftSlot(COMPANION_IMAGE_REQUEST_KEY)
  if (companionImageBusy.value) throw new Error(tComposablesCompanionLazy('companionDrawBusyPrev'))
  options.signal.throwIfAborted()
  companionImageBusy.value = true
  syncCompanionImageReceipt()
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(10 * 60 * 1000)])
  let draft: ImageRequestDraft | null = null, cancellation: Promise<unknown> | null = null
  let preparingOwner: TempResultOwner | undefined, resumed = false
  let confirmedStop: string | undefined
  let labels = [options.character, args.character, args.description]
  const checkOwner = () => {
    if (slot !== runtimeTaskDraftSlot(COMPANION_IMAGE_REQUEST_KEY)) throw new Error(tComposablesCompanionLazy('drawWorkspaceChanged'))
    if (draft) assertRequestOwner(draft, true)
    else if (!preparingOwner || !sameTempResultOwner(preparingOwner)) throw new Error(tComposablesCompanionLazy('drawPrepWorkspaceChanged'))
  }
  const recoveryPlace = getDesktopWindowRole() === 'companion' ? tComposablesCompanionLazy('recoveryCompanionMore') : tComposablesCompanionLazy('recoveryTaskCenter')
  const forget = async () => { if (draft) await clearRequestDraft(slot, draft) }
  const requestCancel = () => {
    // Leaving, switching characters and observation timeouts do not cancel execution.
    if (options.signal.reason !== 'user-cancel' || !draft?.submitted || cancellation) return
    cancellation = Promise.resolve().then(async () => {
      checkOwner()
      const task = await cancelRuntimeTaskKey(draft!.key)
      checkOwner()
      if (task) checkCompanionImageTask(draft!, task)
      if (!draft!.resultId && (!task || companionImageStopped(task))) await forget()
    })
    void cancellation.catch(() => {})
  }
  signal.addEventListener('abort', requestCancel, { once: true })
  try {
    preparingOwner = tempResultOwner()
    draft = readImageRequestDraft(slot)
    if (draft) {
      resumed = true
      checkOwner()
      const saved: unknown = JSON.parse(draft.signature || 'null')
      if (!Array.isArray(saved) || saved.length !== 3 || !saved.every(value => typeof value === 'string')) throw new Error(tComposablesCompanionLazy('chatImageIdentityUnreadable'))
      labels = saved
      if (labels[0] !== options.character) throw new Error(tComposablesCompanionLazy('prevImagePendingCheck'))
      options.report?.(tComposablesCompanionLazy('recoveringPrevImage'))
    } else {
      validateCompanionImageArgs(args, Boolean(options.referenceImage))
      const referenceImage = await options.referenceImage?.()
      signal.throwIfAborted()
      if (typeof referenceImage === 'string' && !/^data:image\/(png|jpeg|webp);base64,/.test(referenceImage)) throw new Error(tComposablesCompanionLazy('refImageInvalid'))
      if (referenceImage && typeof referenceImage !== 'string') assertWorkspaceMediaAuthority(referenceImage.authority)
      const submission = await prepare(args, { ...options, signal, referenceImage })
      signal.throwIfAborted(); checkOwner()
      draft = newImageRequestDraft(submission, true)
      draft.signature = JSON.stringify(labels)
      await writeRequestDraft(slot, draft)
    }
    signal.throwIfAborted(); checkOwner()
    let task: TaskRecord
    if (draft.submitted) {
      const existing = await getRuntimeTaskByKey(draft.key, signal)
      if (!existing) throw new Error(tComposablesCompanionLazy('origRequestUnconfirmedCheckFirst', { place: recoveryPlace }))
      task = existing
    } else {
      draft.submitted = true
      await writeRequestDraft(slot, draft)
      signal.throwIfAborted(); checkOwner()
      options.report?.(tComposablesCompanionLazy('submittingDrawTask'))
      try {
        task = await submitRuntimeTask(draft.submission.family === 'krea2' ? 'creative' : 'anima',
          animaRequestPayload(draft.submission.request), draft.key, draft.submission.context as Record<string, unknown>, { signal, onSubmitting: checkOwner })
      } catch (error) {
        if (!signal.aborted && error instanceof TaskSubmissionRejected && error.requestKey === draft.key) await forget()
        if (getDesktopWindowRole() === 'companion' && error instanceof Error && 'code' in error && error.code === 'TASK_ACCEPTANCE_UNKNOWN') {
          throw new Error(tComposablesCompanionLazy('origRequestUnconfirmedCheck', { place: recoveryPlace }), { cause: error })
        }
        throw error
      }
    }
    checkOwner()
    checkCompanionImageTask(draft, task)
    const done = await waitForRuntimeTask(task.taskId, signal, current => {
      checkCompanionImageTask(draft!, current)
      if (companionImageStopped(current)) confirmedStop = current.taskId
      options.report?.(taskMessage(current))
    })
    signal.throwIfAborted(); checkOwner()
    checkCompanionImageTask(draft, done)
    draft.resultId = done.taskId
    await writeRequestDraft(slot, draft)
    options.report?.(tComposablesCompanionLazy('imageGeneratedSavingGallery'))
    let imageId = done.resultRefs.find(output => output.index === 0)?.alias
    let artworkId: string | undefined
    try {
      const artwork = await archiveTaskResult(done.taskId, 0, undefined, signal)
      imageId = artwork.image_id; artworkId = String(artwork.id)
    } catch {
      signal.throwIfAborted(); checkOwner()
      options.report?.(tComposablesCompanionLazy('gallerySaveUnconfirmedSendingBack'))
    }
    signal.throwIfAborted(); checkOwner()
    return { taskId: done.taskId, resultPath: runtimeResultPath(done), imageId, artworkId,
      character: labels[1], description: labels[2],
      output: (resumed ? tComposablesCompanionLazy('recoveredPrevImageNotSubmitted') : '')
        + (artworkId ? tComposablesCompanionLazy('imageGeneratedSavedGallery') : tComposablesCompanionLazy('imageGeneratedGalleryUnconfirmed')) }
  } catch (error) {
    if (signal.aborted) {
      requestCancel()
      if (draft && !draft.submitted) await forget()
      if (cancellation) {
        try { await cancellation }
        catch { throw new Error(tComposablesCompanionLazy('stoppedWaitCancelUnconfirmed', { place: recoveryPlace })) }
      }
      // i18n-ignore: internal AbortError reason
    throw new DOMException('已停止查看，原图片请求身份仍会在下次绘图时核对', 'AbortError')
    }
    if (error instanceof AcceptedTaskTerminalError && error.taskId === confirmedStop && !draft?.resultId) await forget()
    throw error
  } finally {
    signal.removeEventListener('abort', requestCancel)
    companionImageBusy.value = false
    syncCompanionImageReceipt()
  }
}

const EXCLUDE_SPRITE_TAG_PATTERN = /\b(smile|grin|blush|shy|cry|tears|sad|angry|serious|frown|happy|open mouth|closed eyes|looking at viewer|portrait|upper body|solo|1girl|1boy|simple background|white background|pastel background|indoors|outdoors)\b/i

export async function inferCardAppearanceTags(avatarUrl: string, signal: AbortSignal): Promise<string> {
  if (!avatarUrl || avatarUrl.endsWith('/logo.svg')) {
    throw new Error(tComposablesCompanionLazy('cardNoReferenceAvatar'))
  }
  const result = await interrogateImage(avatarUrl, signal)
  const filtered = result.tags
    .map(tag => tag.trim())
    .filter(tag => tag && !EXCLUDE_SPRITE_TAG_PATTERN.test(tag))
    .slice(0, 18)
  if (!filtered.length) {
    throw new Error(tComposablesCompanionLazy('failedExtractAppearanceFromAvatar'))
  }
  return filtered.join(', ')
}

export async function generateCardEmotionSprite(options: {
  cardId: string
  cardName: string
  catalogId?: string
  appearanceTags: string
  emotion: CardSpriteEmotion
  signal: AbortSignal
  onProgress?: (text: string) => void
}): Promise<CompanionChatImage> {
  const { cardId, cardName, catalogId, appearanceTags, emotion, signal, onProgress } = options
  const meta = CARD_SPRITE_EMOTIONS.find(item => item.id === emotion)
  if (!meta) throw new Error(tComposablesCompanionLazy('unknownExpressionType'))
  const targetCharacter = catalogId || cardId
  const unbound = !catalogId && cardId !== 'nene' && cardId !== 'natsume'
  const tags = appearanceTags.trim()
  if (unbound && !tags) {
    throw new Error(tComposablesCompanionLazy('cardUnboundAutoInterrogateFirst'))
  }
  const visualDescription = [tags, meta.prompt].filter(Boolean).join(', ')
  onProgress?.(tComposablesCompanionLazy('generatingExpressionSprite', { label: meta.label }))
  const result = await generateCompanionImage(
    {
      character: targetCharacter,
      description: tComposablesCompanionLazy('expressionSpriteDesc', { cardName, label: meta.label }),
      visualDescription,
      allowUnbound: unbound,
      noArtist: true,
    },
    {
      character: cardId,
      signal,
      report: onProgress,
    },
  )
  await acknowledgeCompanionImage(result.taskId)
  return {
    path: result.resultPath,
    name: tComposablesCompanionLazy('expressionSpriteName', { cardName, label: meta.label }),
    taskId: result.taskId,
    ...(result.imageId ? { imageId: result.imageId } : {}),
    ...(result.artworkId ? { artworkId: result.artworkId } : {}),
  }
}

export async function generateCardSpriteSet(options: {
  cardId: string
  cardName: string
  catalogId?: string
  appearanceTags: string
  emotions: readonly CardSpriteEmotion[]
  signal: AbortSignal
  onProgress?: (text: string) => void
  onSlotReady: (emotion: CardSpriteEmotion, image: CompanionChatImage) => void
}): Promise<number> {
  let generated = 0
  for (let index = 0; index < options.emotions.length; index += 1) {
    options.signal.throwIfAborted()
    const emotion = options.emotions[index]
    const meta = CARD_SPRITE_EMOTIONS.find(item => item.id === emotion)
    options.onProgress?.(tComposablesCompanionLazy('generatingExpressionProgress', { label: meta?.label || emotion, current: index + 1, total: options.emotions.length }))
    const image = await generateCardEmotionSprite({
      cardId: options.cardId,
      cardName: options.cardName,
      catalogId: options.catalogId,
      appearanceTags: options.appearanceTags,
      emotion,
      signal: options.signal,
      onProgress: options.onProgress,
    })
    options.onSlotReady(emotion, image)
    generated += 1
  }
  return generated
}
