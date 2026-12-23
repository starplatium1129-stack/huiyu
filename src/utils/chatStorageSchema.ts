import { isRecord as object } from './dataRecords.ts'
import type { PersistedChatState } from './chatStorageCore'
import type { ChatState, ChatMessage, ChatReplyVariant, ChatToolTraceEntry } from '@/composables/chat/chatStorageState'
import type { CompanionDrawingDraft, CompanionChatImage } from '@/types/companion'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

type Settings = Omit<PersistedChatState['settings'], 'apiKey' | 'drafts' | 'volume' | 'live2dOutfit'>
export type ChatPreferences = Settings & { version: 1; active: string }
const texts = ['active', 'model', 'provider', 'apiBaseUrl', 'apiModel', 'apiSettingsRevision'] as const
const flags = ['apiConfiguredByUser', 'webSearchEnabled', 'live2dEnabled', 'autoVoice'] as const
export function parseChatPreferences(input: unknown): ChatPreferences {
  const value = input as ChatPreferences
  if (!value || value.version !== 1 || texts.some(key => typeof value[key] !== 'string' || value[key]!.length > 2000)
    || flags.some(key => typeof value[key] !== 'boolean') || !['local', 'api', 'chatgpt', 'muse', 'strata'].includes(value.provider)
    || !value.live2dOutfits || typeof value.live2dOutfits !== 'object' || Array.isArray(value.live2dOutfits)
    || Object.values(value.live2dOutfits).some(value => typeof value !== 'string' || value.length > 80))
    throw new Error(tUtilsChatCompanion('chatPrefIncompatible'))
  // Secret fields are never part of this record, including restored/foreign input.
  return { ...Object.fromEntries(['version', ...texts, ...flags].map(key => [key, value[key as keyof ChatPreferences]])),
    live2dOutfits: { ...value.live2dOutfits } } as ChatPreferences
}
export function chatPreferencesFromState(state: Pick<ChatState, 'active' | 'settings'>, configured: boolean, revision = ''): ChatPreferences {
  return parseChatPreferences({ ...state.settings, version: 1, active: state.active, apiConfiguredByUser: configured, apiSettingsRevision: revision })
}

const text = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : ''
export const cloneChatMessages = (messages: ChatMessage[]): ChatMessage[] => JSON.parse(JSON.stringify(messages))
export const chatMessageKey = (message: ChatMessage) => message.replyId || message.mid
export function canRegenerateChatMessage(messages: readonly ChatMessage[], mid: string): boolean {
  const index = messages.findIndex(message => message.mid === mid)
  if (index < 0) return false
  return messages[index].role === 'user' ? index === messages.length - 1
    : messages.slice(0, index).some(message => message.role === 'user')
}
export function replySnapshot(message: ChatReplyVariant): ChatReplyVariant {
  const { mid, content, stopped, recalledMemories, matchedLore, toolTrace, drawingDrafts, drawingBatchId, images } = message
  return JSON.parse(JSON.stringify({ mid, content, stopped, ...(recalledMemories?.length ? { recalledMemories } : {}),
    ...(matchedLore?.length ? { matchedLore } : {}),
    ...(toolTrace?.length ? { toolTrace } : {}),
    ...(drawingDrafts?.length ? { drawingDrafts } : {}), ...(drawingBatchId ? { drawingBatchId } : {}), ...(images?.length ? { images } : {}) }))
}
export function applyReplyVariant(message: ChatMessage, variant: ChatReplyVariant) {
  const snapshot = replySnapshot(variant)
  delete message.recalledMemories; delete message.matchedLore; delete message.toolTrace; delete message.drawingDrafts; delete message.drawingBatchId; delete message.images
  Object.assign(message, snapshot)
}
function parseToolTrace(value: unknown): ChatToolTraceEntry[] {
  if (!Array.isArray(value)) return []
  const items: ChatToolTraceEntry[] = []
  for (const raw of value) {
    if (!object(raw)) continue
    const id = text(raw.id, 120)
    const name = text(raw.name, 80)
    const label = text(raw.label, 80)
    if (!id || !name || !label) continue
    const status = raw.status === 'ok' ? 'ok' : 'error'
    const detail = text(raw.detail, 160)
    const summary = text(raw.summary, 200)
    const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.round(raw.durationMs) : undefined
    items.push({ id, name, label, status, ...(detail ? { detail } : {}), ...(summary ? { summary } : {}), ...(durationMs !== undefined ? { durationMs } : {}) })
    if (items.length >= 16) break
  }
  return items
}
function normalizeVariant(value: unknown, createId: () => string): ChatReplyVariant | null {
  if (!object(value)) return null
  const content = text(value.content, 60_000)
  const drawingBatchId = parseCompanionDrawingBatchId(value.drawingBatchId)
  if (!content && !drawingBatchId) return null
  const recalledMemories = Array.isArray(value.recalledMemories) ? value.recalledMemories.map(item => text(item, 240)).filter(Boolean).slice(0, 6) : []
  const matchedLore = Array.isArray(value.matchedLore) ? value.matchedLore.map(item => text(item, 80)).filter(Boolean).slice(0, 16) : []
  const toolTrace = parseToolTrace(value.toolTrace)
  const drawingDrafts = Array.isArray(value.drawingDrafts) ? value.drawingDrafts.map(parseCompanionDrawingDraft)
    .filter((item): item is CompanionDrawingDraft => Boolean(item)).slice(-4) : []
  const images = parseCompanionChatImages(value.images)
  return { mid: text(value.mid, 160) || text(value.id, 160) || createId(), content, stopped: value.stopped === true,
    ...(recalledMemories.length ? { recalledMemories } : {}),
    ...(matchedLore.length ? { matchedLore } : {}),
    ...(toolTrace.length ? { toolTrace } : {}),
    ...(drawingDrafts.length ? { drawingDrafts } : {}),
    ...(drawingBatchId ? { drawingBatchId } : {}), ...(images.length ? { images } : {}) }
}
export function normalizeChatMessage(value: unknown, createId: () => string): ChatMessage | null {
  if (!object(value) || (value.role !== 'user' && value.role !== 'assistant')) return null
  const variants = value.role === 'assistant' && Array.isArray(value.variants)
    ? value.variants.map(item => normalizeVariant(item, createId)).filter((item): item is ChatReplyVariant => Boolean(item)) : []
  const selected = normalizeVariant(value, createId) || variants.at(-1)
  if (!selected) return null
  const message: ChatMessage = { role: value.role, ...selected }
  if (value.role === 'assistant') {
    message.replyId = text(value.replyId, 160) || selected.mid
    if (variants.length) message.variants = mergeReplyVariants(variants, [selected])
  }
  return message
}
export function normalizeChatMessages(value: unknown, max: number, createId: () => string): ChatMessage[] {
  return Array.isArray(value) ? value.map(item => normalizeChatMessage(item, createId)).filter((item): item is ChatMessage => Boolean(item)).slice(-max) : []
}
export function mergeReplyVariants(...lists: ChatReplyVariant[][]): ChatReplyVariant[] {
  const variants = new Map<string, ChatReplyVariant>()
  for (const list of lists) for (const variant of list) if (variant.mid && (variant.content || variant.drawingBatchId)) variants.set(variant.mid, replySnapshot(variant))
  return [...variants.values()]
}

const mediaAlias = /^(?:image-|img_|task-)[\w-]{1,160}$/

const resultPath = /^\/api\/tasks\/v1\/[\w-]{1,160}\/results\/\d+$/

export const MAX_CHAT_DRAWINGS = 16

function parseCompanionDrawingBatchId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value) ? value : undefined
}

export function parseCompanionChatImage(value: unknown): CompanionChatImage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  const imageId = typeof item.imageId === 'string' && mediaAlias.test(item.imageId) ? item.imageId : undefined
  const path = typeof item.path === 'string' && resultPath.test(item.path) ? item.path : imageId || item.path
  if (typeof path !== 'string' || !(mediaAlias.test(path) || resultPath.test(path))
    || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 240) return null
  const taskId = typeof item.taskId === 'string' && /^[\w-]{1,160}$/.test(item.taskId) ? item.taskId : undefined
  const artworkId = typeof item.artworkId === 'string' && item.artworkId.length <= 160 ? item.artworkId : undefined
  return { path, name: item.name.trim(), ...(imageId ? { imageId } : {}),
    ...(taskId ? { taskId } : {}), ...(artworkId ? { artworkId } : {}) }
}

export function parseCompanionChatImages(value: unknown): CompanionChatImage[] {
  return Array.isArray(value) ? value.map(parseCompanionChatImage)
    .filter((image): image is CompanionChatImage => Boolean(image)).slice(-MAX_CHAT_DRAWINGS) : []
}

export function isCompanionDrawingPath(value: unknown): value is string {
  return typeof value === 'string' && /^generated-images\/companion_[\w%!'()*~-]{1,100}_\d{10,17}\.json$/.test(value)
}

/** Persist references, never raw model output or executable paths. */
export function parseCompanionDrawingDraft(value: unknown): CompanionDrawingDraft | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (!isCompanionDrawingPath(item.path)
    || typeof item.character !== 'string' || !item.character.trim() || item.character.length > 80
    || typeof item.description !== 'string' || !item.description.trim() || item.description.length > 1200) return null
  return { path: item.path, character: item.character, description: item.description }
}

/** Merge reply groups and their independent candidates while preserving live streaming references. */
export function mergeHistories(
  local: ChatMessage[],
  remote: ChatMessage[],
  snapshots: Map<string, string>,
): ChatMessage[] {
  const localById = new Map(local.map(message => [chatMessageKey(message), message]))
  const remoteById = new Map(remote.map(message => [chatMessageKey(message), message]))
  const seen = new Set<string>()
  const merged: ChatMessage[] = []
  const ordered = remote.every(message => localById.has(chatMessageKey(message))) ? [...local, ...remote] : [...remote, ...local]
  for (const item of ordered) {
    const message = remoteById.get(chatMessageKey(item)) || item
    if (!message || typeof message.mid !== 'string' || !message.mid) continue
    const key = chatMessageKey(message)
    if (seen.has(key)) continue
    seen.add(key)
    const existing = localById.get(key)
    if (existing) {
      // A remote reload falls back to the last completed candidate. It must not
      // replace the new live candidate while it is waiting for its first token.
      const awaitingVariant = existing.role === 'assistant' && !existing.content
        && existing.variants?.length && !existing.variants.some(variant => variant.mid === existing.mid)
      const unchanged = !awaitingVariant && snapshots.get(key) === JSON.stringify(existing)
      const variants = existing.role === 'assistant' && (existing.variants?.length || message.variants?.length || existing.mid !== message.mid)
        ? mergeReplyVariants(message.variants || [], [replySnapshot(message)], existing.variants || [], [replySnapshot(existing)]) : []
      if (unchanged) applyReplyVariant(existing, message)
      if (variants.length) { existing.replyId ||= message.replyId || key; existing.variants = mergeReplyVariants(variants, [replySnapshot(existing)]) }
      if (unchanged) snapshots.set(key, JSON.stringify(existing))
    } else if (!existing) {
      snapshots.set(key, JSON.stringify(message))
    }
    merged.push(existing || cloneChatMessages([message])[0])
  }
  return merged
}
