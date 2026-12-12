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
  if (!blob || !blob.size || !/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new Error('原图暂时无法读取，请重新选择图片。')
  if (blob.size > 20 * 1024 * 1024) throw new Error('图片超过 20 MB，请缩小后重试。')
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => { cleanup(); reader.abort(); reject(signal.reason || new DOMException('已取消', 'AbortError')) }
    reader.onload = () => { cleanup(); try { check(signal); resolve(String(reader.result || '')) } catch (error) { reject(error) } }
    reader.onerror = () => { cleanup(); reject(new Error('读取图片失败。')) }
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
  if (!written) throw new Error('图片对话尚未保存，原请求身份已保留')
  const reset = chatResetRevision(), connection = runtimeResourceIdentity()
  const slot = batchId ? COMPANION_DRAWING_BATCH_KEY : taskId ? COMPANION_IMAGE_REQUEST_KEY : undefined
  const key = slot && readRequestDraft(runtimeTaskDraftSlot(slot))?.key
  const check = () => {
    delivery.checkCurrent()
    if (reset !== chatResetRevision() || connection !== runtimeResourceIdentity()
      || slot && readRequestDraft(runtimeTaskDraftSlot(slot))?.key !== key) {
      throw new DOMException('聊天或原图片请求已变化，未清除请求', 'AbortError')
    }
  }
  try { await written.receipt.confirm() }
  catch (cause) { throw new Error('图片对话尚未确认保存，请在原对话中重试。', { cause }) }
  check()
  const messages = written.committedMessages(characterId, branch)
  const replies = messages?.flatMap(message => targetMid
    ? [message, ...message.variants || []].filter(item => item.mid === targetMid)
    : message.role === 'assistant' ? [message] : [])
  if (!replies?.length || batchId && !replies.some(message => message.drawingBatchId === batchId)
    || taskId && !replies.some(message => message.images?.some(image => image.taskId === taskId))
    || images?.some(image => !replies.some(message => message.images?.some(item =>
      image.taskId ? item.taskId === image.taskId : item.path === image.path)))) {
    throw new Error('对话已变化，未确认图片已保存，原请求已保留。')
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
  catch { return { ok: false, output: '工具参数不是有效 JSON，请修正后重试。' } }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, output: '工具参数必须是 JSON 对象。' }
  return executeCompanionChatTool(call.name, args as Record<string, unknown>, context, completedDrawings)
}

const SHARED_CLI_TOOLS = new Set(['huiyu_drawing', 'huiyu_query', 'huiyu_draw', 'huiyu_vision', 'huiyu_media'])

export async function executeCompanionChatTool(name: string, args: Record<string, unknown>, context: CompanionToolContext, completedDrawings?: Map<string, CompanionToolResult>): Promise<CompanionToolResult> {
  context.signal.throwIfAborted()
  if (context.character.startsWith('card-')) {
    if (!SHARED_CLI_TOOLS.has(name) && !['search_web', 'search_drawing_catalog', 'generate_drawing_batch', 'generate_character_image', 'generate_image_from_reference'].includes(name)) {
      return { ok: false, output: '该工具不适用于导入的角色卡。' }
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
  if (name !== 'search_web' && !companionToolAllowed(name, await loadCompanionToolPermissions(context.signal))) throw new Error('房间工具权限已关闭。')
  if (name === 'search_drawing_catalog') {
    const { searchDrawingCatalog } = await import('@/api/companionDrawingApi')
    const catalog = await searchDrawingCatalog(args, context.signal)
    return { ok: true, output: JSON.stringify(catalog) }
  }
  if (SHARED_CLI_TOOLS.has(name)) {
    const { callSharedDrawingTool } = await import('@/api/companionDrawingApi')
    const receipt = await callSharedDrawingTool(args, context.signal, name)
    return { ok: !!receipt && receipt.ok !== false, output: JSON.stringify(receipt) }
  }
  if (name === 'generate_drawing_batch') {
    const key = `${name}:${JSON.stringify(args)}`
    const prior = completedDrawings?.get(key)
    if (prior) return prior
    if (completedDrawings && [...completedDrawings.values()].some(result => result.drawingBatchId || result.images?.length)) {
      return { ok: false, output: '这一轮已经有出图卡。后续批次请在下一轮提交。' }
    }
    const { generateCompanionDrawingBatch } = await import('./companionDrawingBatch')
    const result = await generateCompanionDrawingBatch(args, context)
    if (result.images?.length || result.drawingBatchId) completedDrawings?.set(key, result)
    return result
  }
  if (!['generate_character_image', 'generate_image_from_reference'].includes(name)) {
    return executeCompanionTool(name, args, context.signal, context.screenDestination)
  }
  const reference = name === 'generate_image_from_reference'
  const input = {
    character: typeof args.character === 'string' ? args.character.trim() : context.character,
    description: typeof args.description === 'string' ? args.description.trim() : reference ? '根据参考图生成新图' : '',
    visualDescription: typeof args.visualDescription === 'string' ? args.visualDescription.trim() : '',
    outfit: typeof args.outfit === 'string' ? args.outfit.trim() : 'default',
    mature: args.mature === true,
  }
  const key = `${name}:${JSON.stringify(input)}`
  const completed = completedDrawings?.get(key)
  if (completed) return completed
  const referenceImage = reference
    ? async () => {
      if (!context.readImage && !context.imageUrl) throw new Error('请先发送一张图片，再让我反推并生成。')
      context.report('正在读取参考图…')
      return context.readImage ? await context.readImage() : context.imageUrl
    }
    : undefined
  const { generateCompanionImage } = await import('./companionImageGeneration')
  context.signal.throwIfAborted()
  const result = await generateCompanionImage(input, { character: context.character, signal: context.signal, report: context.report, referenceImage })
  context.signal.throwIfAborted()
  const receipt: CompanionToolResult = { ok: true, output: result.output, image: {
    path: result.resultPath, name: result.description.slice(0, 240) || '生成图片', taskId: result.taskId,
    ...(result.imageId ? { imageId: result.imageId } : {}), ...(result.artworkId ? { artworkId: result.artworkId } : {}),
  } }
  completedDrawings?.set(key, receipt)
  return receipt
}
