import { companionToolAllowed, executeCompanionTool, loadCompanionToolPermissions, type CompanionToolResult } from './executeCompanionTool'
import type { captureCompanionImageSource } from './chatTurnConnection'
import type { ArtworkRepository } from '@/storage/artworkRepository'
import type { CompanionChatImage } from '@/types/companion'
import type { MediaSource } from '@/platform/desktop/workspaceMediaSource'
import { readWorkspaceMediaSource } from '@/platform/desktop/workspaceMediaRead'
import type { ChatHistoryWrite } from '@/storage/chatHistorySource'
import type { ChatTurn } from './chatTurnExecution'
import { MAX_CHAT_DRAWINGS } from '@/utils/chatStorageSchema'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import { runtimeTaskDraftSlot } from '@/platform/desktop/runtime'
import { readRequestDraft } from '@/storage/requestDraft'
import { COMPANION_DRAWING_BATCH_KEY, COMPANION_IMAGE_REQUEST_KEY } from '@/utils/storageKeys'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { getCompanionCharacter } from '@/utils/companionRegistry'
import { tComposablesCompanionLazy } from '@/i18n/composablesCompanionLazy'

/** Loaded only when a tool reads the reference already selected by its turn. */
export async function readCompanionImage(image: CompanionChatImage, repository: ArtworkRepository, authority: string | undefined,
  signal: AbortSignal, check: (signal: AbortSignal) => void): Promise<string | Readonly<MediaSource>> {
  check(signal)
  if (image.imageId && repository.getWorkspaceMediaReference) {
    const reference = repository.getWorkspaceMediaReference(image.imageId)
    const source = await readWorkspaceMediaSource(reference.alias, authority ?? reference.authority, signal)
    check(signal)
    return source
  }
  let blob = image.imageId || !image.path.startsWith('/') ? await repository.getImage(image.imageId || image.path, signal) : null
  if (!blob && image.path.startsWith('/')) {
    const { fetchRuntimeResult, isRuntimeResultPath } = await import('@/api/runtimeTasks')
    check(signal)
    if (isRuntimeResultPath(image.path)) blob = await fetchRuntimeResult(image.path, signal)
  }
  check(signal)
  if (!blob || !blob.size || !/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new Error(tComposablesCompanionLazy('originalImageReselect'))
  if (blob.size > 20 * 1024 * 1024) throw new Error(tComposablesCompanionLazy('imageTooLarge20Mb'))
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cleanup = () => signal.removeEventListener('abort', abort)
    // i18n-ignore: internal AbortError reason
    const abort = () => { cleanup(); reader.abort(); reject(signal.reason || new DOMException('已取消', 'AbortError')) }
    reader.onload = () => { cleanup(); try { check(signal); resolve(String(reader.result || '')) } catch (error) { reject(error) } }
    reader.onerror = () => { cleanup(); reject(new Error(tComposablesCompanionLazy('readImageFailed'))) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { abort(); return }
    reader.readAsDataURL(blob)
  })
}

/** A retry can recover an image already visible in an earlier, unconfirmed turn. */
export function appendCompanionImages(turn: ChatTurn, images: readonly CompanionChatImage[]) {
  const seen = new Set(turn.messages.filter(message => message.role === 'assistant')
    .flatMap(message => message.images?.map(image => image.taskId || image.path) || []))
  const added = images.filter(image => {
    const key = image.taskId || image.path
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (added.length) turn.assistant.images = [...turn.assistant.images || [], ...added].slice(-MAX_CHAT_DRAWINGS)
  return added.length > 0
}

interface ImageDelivery {
  characterId: string
  branch: string
  checkCurrent: () => void
  images?: readonly CompanionChatImage[]
  taskId?: string
  batchId?: string
  keepBatchDraft?: boolean
  targetMid?: string
}

/** A drained outbox is not an acknowledgement. Conflict resolution can also
 * commit a valid history that no longer contains this turn's attachment. */
export async function retainCompanionImageMessage(written: ChatHistoryWrite | undefined, delivery: ImageDelivery) {
  const { characterId, branch, taskId, batchId, images, targetMid } = delivery
  if (!written) throw new Error(tComposablesCompanionLazy('imageChatNotSavedIdentityKept'))
  const reset = chatResetRevision(), connection = runtimeResourceIdentity()
  const slot = batchId ? COMPANION_DRAWING_BATCH_KEY : taskId ? COMPANION_IMAGE_REQUEST_KEY : undefined
  const key = slot && readRequestDraft(runtimeTaskDraftSlot(slot))?.key
  const check = () => {
    delivery.checkCurrent()
    if (reset !== chatResetRevision() || connection !== runtimeResourceIdentity()
      || slot && readRequestDraft(runtimeTaskDraftSlot(slot))?.key !== key) {
      // i18n-ignore: internal AbortError reason
    throw new DOMException('聊天或原图片请求已变化，未清除请求', 'AbortError')
    }
  }
  try { await written.receipt.confirm() }
  catch (cause) { throw new Error(tComposablesCompanionLazy('imageChatSaveUnconfirmed'), { cause }) }
  check()
  const messages = written.committedMessages(characterId, branch)
  const replies = messages?.flatMap(message => targetMid
    ? [message, ...message.variants || []].filter(item => item.mid === targetMid)
    : message.role === 'assistant' ? [message] : [])
  if (!replies?.length || batchId && !replies.some(message => message.drawingBatchId === batchId)
    || taskId && !replies.some(message => message.images?.some(image => image.taskId === taskId))
    || images?.some(image => !replies.some(message => message.images?.some(item =>
      image.taskId ? item.taskId === image.taskId : item.path === image.path)))) {
    throw new Error(tComposablesCompanionLazy('chatChangedImageUnconfirmed'))
  }
  if (!key || delivery.keepBatchDraft) return
  if (batchId) {
    const { acknowledgeCompanionBatch } = await import('./companionDrawingBatch')
    check()
    await acknowledgeCompanionBatch(batchId)
  } else if (taskId) {
    const { acknowledgeCompanionImage } = await import('./companionImageGeneration')
    check()
    await acknowledgeCompanionImage(taskId)
  }
}

export interface CompanionToolContext {
  character: string
  branch: string
  signal: AbortSignal
  report: (message: string) => void
  onDrawingBatch?: (id: string) => Promise<void>
  readImage?: NonNullable<ReturnType<typeof captureCompanionImageSource>>['read']
  imageUrl?: string
  screenDestination?: string
}

export async function executeSerializedCompanionChatTool(call: { name: string; arguments: string }, context: CompanionToolContext, completedDrawings?: Map<string, CompanionToolResult>): Promise<CompanionToolResult> {
  context.signal.throwIfAborted()
  let args: unknown
  try { args = JSON.parse(call.arguments || '{}') }
  catch { return { ok: false, output: tComposablesCompanionLazy('toolArgsInvalidJson') } }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, output: tComposablesCompanionLazy('toolArgsMustBeObject') }
  return executeCompanionChatTool(call.name, args as Record<string, unknown>, context, completedDrawings)
}

const SHARED_CLI_TOOLS = new Set(['huiyu_drawing', 'huiyu_query', 'huiyu_draw', 'huiyu_vision', 'huiyu_media'])
const SHARED_DRAW_TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

function extractSharedDrawItems(receipt: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!receipt) return []
  if (Array.isArray(receipt.items)) {
    return receipt.items.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
  }
  if (receipt.item && typeof receipt.item === 'object' && !Array.isArray(receipt.item)) {
    return [receipt.item as Record<string, unknown>]
  }
  return []
}

async function pollAndAttachSharedDrawImages(
  name: string,
  args: Record<string, unknown>,
  initialReceipt: Record<string, unknown> | null,
  context: CompanionToolContext,
): Promise<{ receipt: Record<string, unknown> | null; images: CompanionChatImage[] }> {
  let receipt = initialReceipt
  const action = typeof args.action === 'string' ? args.action : ''
  const isDrawSubmit = (name === 'huiyu_draw' || name === 'huiyu_drawing')
    && (action === 'draw' || action === 'batch' || action === 'upscale')
    && args.dryRun !== true
  const batchKey = typeof receipt?.batchKey === 'string' ? receipt.batchKey : ''

  if (isDrawSubmit && receipt && receipt.ok !== false && batchKey) {
    const { callSharedDrawingTool } = await import('@/api/companionDrawingApi')
    const { abortableTask } = await import('@/utils/abortableTask')
    const pollSignal = AbortSignal.any([context.signal, AbortSignal.timeout(15 * 60_000)])
    const onCancel = () => {
      if (context.signal.reason !== 'user-cancel') return
      void callSharedDrawingTool({ action: 'cancel', batchKey }, AbortSignal.timeout(10_000), 'huiyu_draw').catch(() => {})
    }
    pollSignal.addEventListener('abort', onCancel, { once: true })
    try {
      while (true) {
        const items = extractSharedDrawItems(receipt)
        const total = items.length
        const done = items.filter(item => SHARED_DRAW_TERMINAL.has(String(item.status || ''))).length
        if (total > 0 && done >= total) break
        context.report(total > 1 ? tComposablesCompanionLazy('localDrawProgress', { done, total }) : tComposablesCompanionLazy('localDrawInProgress'))
        await abortableTask(() => new Promise<void>(resolve => setTimeout(resolve, 2000)), pollSignal)
        const polled = await callSharedDrawingTool({ action: 'job', batchKey }, pollSignal, 'huiyu_query')
        if (!polled || polled.ok === false) break
        receipt = polled
      }
    } finally {
      pollSignal.removeEventListener('abort', onCancel)
    }
  }

  const readyItems = extractSharedDrawItems(receipt)
    .filter(item => item.status === 'succeeded' && item.resultAvailable === true
      && typeof item.jobId === 'string' && typeof item.family === 'string')
    .slice(0, 8)
  if (!readyItems.length) return { receipt, images: [] }

  const { fetchSharedDrawingImage } = await import('@/api/companionDrawingApi')
  const { artworkRepository } = await import('@/storage/artworkRepository')
  const images: CompanionChatImage[] = []
  for (let idx = 0; idx < readyItems.length; idx++) {
    context.signal.throwIfAborted()
    const item = readyItems[idx]!
    const family = String(item.family)
    const jobId = String(item.jobId)
    try {
      const blob = await fetchSharedDrawingImage(family, jobId, context.signal)
      const imageId = await artworkRepository.putImage(blob)
      void artworkRepository.cacheThumbnail(imageId, blob).catch(() => {})
      const title = typeof item.id === 'string' && item.id && item.id !== 'prompt'
        ? item.id
        : typeof item.modelId === 'string' && item.modelId
          ? item.modelId
          : tComposablesCompanionLazy('chatDrawingDefaultTitle')
      const label = readyItems.length > 1 ? tComposablesCompanionLazy('imageIndexTitle', { index: idx + 1, title }) : title
      images.push({ path: imageId, imageId, taskId: jobId, name: label.slice(0, 240) })
    } catch {
      // Preserve receipt output even if archiving one preview fails.
    }
  }
  return { receipt, images }
}

export async function executeCompanionChatTool(name: string, args: Record<string, unknown>, context: CompanionToolContext, completedDrawings?: Map<string, CompanionToolResult>): Promise<CompanionToolResult> {
  context.signal.throwIfAborted()
  if (context.character.startsWith('card-')) {
    if (!SHARED_CLI_TOOLS.has(name) && !['search_web', 'search_drawing_catalog', 'generate_drawing_batch', 'generate_character_image', 'generate_image_from_reference'].includes(name)) {
      return { ok: false, output: tComposablesCompanionLazy('toolNotForImportedCard') }
    }
    const card = getCompanionCharacter(context.character)
    const catalogId = card?.catalogId
    if (catalogId) {
      const isCurrent = (value: unknown) => value === context.character || value === card.name
      if (isCurrent(args.character) || (!args.character && ['generate_character_image', 'generate_image_from_reference'].includes(name))) {
        args = { ...args, character: catalogId }
      }
      if (name === 'generate_drawing_batch' && Array.isArray(args.items)) {
        args = { ...args, items: args.items.map(item => item && isCurrent(item.character) ? { ...item, character: catalogId } : item) }
      }
    }
  }
  if (name !== 'search_web' && !companionToolAllowed(name, await loadCompanionToolPermissions(context.signal))) throw new Error(tComposablesCompanionLazy('roomToolPermClosed'))
  if (name === 'search_drawing_catalog') {
    const { searchDrawingCatalog } = await import('@/api/companionDrawingApi')
    const catalog = await searchDrawingCatalog(args, context.signal)
    return { ok: true, output: JSON.stringify(catalog) }
  }
  if (SHARED_CLI_TOOLS.has(name)) {
    const { callSharedDrawingTool } = await import('@/api/companionDrawingApi')
    const initialReceipt = await callSharedDrawingTool(args, context.signal, name)
    const { receipt, images } = await pollAndAttachSharedDrawImages(name, args, initialReceipt, context)
    return {
      ok: !!receipt && receipt.ok !== false,
      output: JSON.stringify(receipt),
      ...(images.length ? { images } : {}),
    }
  }
  if (name === 'generate_drawing_batch') {
    const key = `${name}:${JSON.stringify(args)}`
    const prior = completedDrawings?.get(key)
    if (prior) return prior
    if (completedDrawings && [...completedDrawings.values()].some(result => result.drawingBatchId || result.images?.length)) {
      return { ok: false, output: tComposablesCompanionLazy('turnAlreadyHasDrawCard') }
    }
    const { generateCompanionDrawingBatch } = await import('./companionDrawingBatch')
    const background = (!args.action || args.action === 'generate') && Boolean(context.onDrawingBatch)
    const result = await generateCompanionDrawingBatch(args, context, { background })
    if (background && result.ok && result.drawingBatchId && !result.output) {
      // i18n-ignore: LLM tool output instruction for model; UI renders summarizeCompanionToolResult instead
        result.output = '已提交后台出图卡并挂载到本条对话，正在本机后台实时绘制与显示进度。无需再次调用出图工具，直接简短回复用户即可。'
    }
    if (result.images?.length || result.drawingBatchId) completedDrawings?.set(key, result)
    return result
  }
  if (!['generate_character_image', 'generate_image_from_reference'].includes(name)) {
    return executeCompanionTool(name, args, context.signal, context.screenDestination)
  }
  const reference = name === 'generate_image_from_reference'
  const input = {
    character: typeof args.character === 'string' ? args.character.trim() : context.character,
    description: typeof args.description === 'string' ? args.description.trim() : reference ? tComposablesCompanionLazy('redrawFromReferenceDefault') : '',
    visualDescription: typeof args.visualDescription === 'string' ? args.visualDescription.trim() : '',
    outfit: typeof args.outfit === 'string' ? args.outfit.trim() : 'default',
    mature: args.mature === true,
  }
  const key = `${name}:${JSON.stringify(input)}`
  const completed = completedDrawings?.get(key)
  if (completed) return completed
  const referenceImage = reference
    ? async () => {
      if (!context.readImage && !context.imageUrl) throw new Error(tComposablesCompanionLazy('sendImageFirstForInterrogate'))
      context.report(tComposablesCompanionLazy('readingReferenceImage'))
      return context.readImage ? await context.readImage() : context.imageUrl
    }
    : undefined
  const { generateCompanionImage } = await import('./companionImageGeneration')
  context.signal.throwIfAborted()
  const result = await generateCompanionImage(input, { character: context.character, signal: context.signal, report: context.report, referenceImage })
  context.signal.throwIfAborted()
  const receipt: CompanionToolResult = { ok: true, output: result.output, image: {
    path: result.resultPath, name: result.description.slice(0, 240) || tComposablesCompanionLazy('generatedImageDefaultName'), taskId: result.taskId,
    ...(result.imageId ? { imageId: result.imageId } : {}), ...(result.artworkId ? { artworkId: result.artworkId } : {}),
  } }
  completedDrawings?.set(key, receipt)
  return receipt
}
