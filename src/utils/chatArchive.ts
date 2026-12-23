import { isRecord } from './dataRecords.ts'
import type { PersistedChatMessage } from './chatStorageCore'
import { assertChatVersion } from './storageKeys.ts'
import {
  chatMessageKey, cloneChatMessages, normalizeChatMessage, mergeHistories,
  normalizeChatMessages,
} from './chatStorageSchema'
import type { ChatConversation, ChatMessage, ChatState } from '@/composables/chat/chatStorageState'
import { tUtilsChatCompanion } from '../i18n/utilsChatCompanion.ts'

/**
 * 聊天记忆归档 —— 纯逻辑核心。
 *
 * 对话 trim 到 20 条前的旧消息不再直接丢弃，而是先归档到
 * IndexedDB（旧 localStorage 仅作迁移源），并支持 JSON / Markdown 导出、
 * 导入合并与"并入当前对话"恢复。归档上限按角色 5000 条，
 * 防止归档无界增长。
 */

export const CHAT_ARCHIVE_KEY = 'aics_chat_archive_v1'
const CHAT_ARCHIVE_VERSION = 1
const CHAT_ARCHIVE_MAX_PER_CHAR = 5000

export interface ChatArchive {
  version: number
  revisions?: Record<string, string>
  archived: Record<string, PersistedChatMessage[]>
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function normalizeMessages(value: unknown): PersistedChatMessage[] {
  if (!Array.isArray(value)) return []
  return value
    .map(value => normalizeChatMessage(value, () => ''))
    .filter((item): item is PersistedChatMessage => Boolean(item))
}

export function emptyChatArchive(characterIds: string[]): ChatArchive {
  const archived: Record<string, PersistedChatMessage[]> = Object.fromEntries((characterIds.length ? characterIds : ['nene']).map(id => [id, []]))
  return { version: CHAT_ARCHIVE_VERSION, archived, revisions: Object.fromEntries(Object.keys(archived).map(id => [id, ''])) }
}

export function normalizeChatArchive(value: unknown, characterIds: string[]): ChatArchive {
  assertChatVersion(value, CHAT_ARCHIVE_VERSION)
  const raw = isRecord(value) ? value : {}
  if (raw.archived !== undefined && !isRecord(raw.archived)) throw new Error(tUtilsChatCompanion('archiveFormatCorrupted'))
  if (raw.revisions !== undefined && !isRecord(raw.revisions)) throw new Error(tUtilsChatCompanion('archiveRevisionCorrupted'))
  const revisions = isRecord(raw.revisions) ? raw.revisions : {}
  const archived = isRecord(raw.archived) ? raw.archived : {}
  const archive = emptyChatArchive([...new Set([...characterIds, ...Object.keys(archived)])])
  for (const id of Object.keys(archive.archived)) {
    archive.revisions![id] = text(revisions[id], 160)
    if (Object.hasOwn(archived, id) && !Array.isArray(archived[id])) throw new Error(tUtilsChatCompanion('archiveCharRecordCorrupted'))
    archive.archived[id] = normalizeMessages(archived[id]).slice(-CHAT_ARCHIVE_MAX_PER_CHAR)
  }
  return archive
}

export function serializeChatArchive(archive: ChatArchive): string {
  return JSON.stringify({
    version: CHAT_ARCHIVE_VERSION,
    archived: archive.archived,
    revisions: archive.revisions,
  })
}

function messageKey(message: PersistedChatMessage): string | null {
  return chatMessageKey(message) ? `reply:${chatMessageKey(message)}` : null
}

/** 追加被 trim 掉的消息；有 mid 时去重，无 mid 的旧消息宁可保留重复也不误删。 */
export function archiveMessages(
  archive: ChatArchive,
  characterId: string,
  removed: PersistedChatMessage[],
  limit = CHAT_ARCHIVE_MAX_PER_CHAR,
): ChatArchive {
  if (!Object.hasOwn(archive.archived, characterId)) Object.defineProperty(archive.archived, characterId, { value: [], writable: true, enumerable: true, configurable: true })
  const messages = cloneChatMessages(archive.archived[characterId])
  // Batch imports and conflict merges otherwise scan the whole growing list
  // for every row. Index backwards to keep findIndex's first match in old data.
  let positions: Map<string, number> | undefined
  if (removed.length > 1) {
    positions = new Map()
    for (let i = messages.length - 1; i >= 0; i--) {
      const key = messageKey(messages[i])
      if (key) positions.set(key, i)
    }
  }
  for (const message of cloneChatMessages(removed)) {
    const key = messageKey(message)
    const index = !key ? -1 : positions ? positions.get(key) ?? -1 : messages.findIndex(item => messageKey(item) === key)
    if (index < 0) {
      if (key) positions?.set(key, messages.length)
      messages.push(message)
    } else {
      const current = messages[index]
      messages[index] = mergeHistories([current], [message], new Map([[chatMessageKey(current), JSON.stringify(current)]]))[0]
      // A legacy ID shared across roles can change keys when a variant wins.
      if (positions && (!messages[index] || messageKey(messages[index]) !== key)) positions = undefined
    }
  }
  archive.archived[characterId] = messages.slice(-limit)
  return archive
}

export function archiveCounts(archive: ChatArchive, characterIds: string[]): Record<string, number> {
  return Object.fromEntries([...new Set([...characterIds, ...Object.keys(archive.archived)])].map(id => [id, (archive.archived[id] || []).length]))
}

/** Cut a restored archive at its known fork point and exclude known descendants.
 * With no matching fork, retain existing inheritance: ordinary trimmed histories
 * do not overlap the archive. Unmatched imported/capped entries remain ambiguous.
 */
export function forkChatArchiveMessages(
  archived: PersistedChatMessage[],
  forkMessageId: string,
  followingMessageIds: readonly string[],
): PersistedChatMessage[] {
  const index = forkMessageId ? archived.findIndex(message => chatMessageKey(message) === forkMessageId) : -1
  const following = new Set(followingMessageIds.filter(Boolean))
  const prefix = index < 0 ? archived : archived.slice(0, index + 1)
  return cloneChatMessages(prefix.filter(message => !following.has(chatMessageKey(message))))
}

/** 把归档消息并回当前对话：有 mid 时去重，保持归档顺序。 */
export function mergeArchiveIntoHistory(
  history: PersistedChatMessage[],
  archived: PersistedChatMessage[],
): PersistedChatMessage[] {
  const merged = archiveMessages({ version: CHAT_ARCHIVE_VERSION, archived: { current: cloneChatMessages(archived) } }, 'current', history, Number.MAX_SAFE_INTEGER)
  return merged.archived.current
}

/** 合并两个归档（导入用）：按角色、按 mid/内容去重。 */
export function mergeChatArchives(current: ChatArchive, incoming: ChatArchive): ChatArchive {
  const merged = emptyChatArchive([...new Set([...Object.keys(current.archived), ...Object.keys(incoming.archived)])])
  merged.revisions = { ...merged.revisions, ...current.revisions }
  for (const characterId of Object.keys(merged.archived)) {
    merged.archived[characterId] = archiveMessages(
      { version: CHAT_ARCHIVE_VERSION, archived: { [characterId]: [] } },
      characterId,
      [...(current.archived[characterId] || []), ...(incoming.archived[characterId] || [])],
    ).archived[characterId] || []
  }
  return merged
}

/** 生成人类可读的 Markdown 归档文件。 */

const object = (value: unknown): Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0
export function emptyChatConversation(messages: ChatMessage[] = []): ChatConversation {
  return { activeId: 'main', selectionRevision: 0, branches: [{ id: 'main', name: tUtilsChatCompanion('branchMain'), createdAt: 0, messages: cloneChatMessages(messages) }] }
}
export function normalizeChatConversations(value: unknown, histories: Record<string, ChatMessage[]>, ids: string[], createId: () => string) {
  const conversations: Record<string, ChatConversation> = {}, raw = object(value)
  for (const char of ids) {
    const source = object(raw[char]), conversation = emptyChatConversation(histories[char] || [])
    if (Array.isArray(source.branches)) {
      const seen = new Set<string>()
      for (const item of source.branches) {
        const branch = object(item), id = text(branch.id, 160)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const parsed = { id, name: text(branch.name, 80) || (id === 'main' ? tUtilsChatCompanion('branchMain') : tUtilsChatCompanion('branchDefault')), createdAt: revision(branch.createdAt),
          ...(text(branch.parentId, 160) ? { parentId: text(branch.parentId, 160) } : {}),
          ...(text(branch.forkMessageId, 160) ? { forkMessageId: text(branch.forkMessageId, 160) } : {}),
          messages: normalizeChatMessages(branch.messages, Number.MAX_SAFE_INTEGER, createId) }
        if (id === 'main') conversation.branches[0] = parsed; else conversation.branches.push(parsed)
      }
    }
    const active = text(source.activeId, 160)
    conversation.activeId = conversation.branches.some(branch => branch.id === active) ? active : 'main'
    conversation.selectionRevision = revision(source.selectionRevision)
    // The legacy/live projection is authoritative for the selected branch.
    conversation.branches.find(branch => branch.id === conversation.activeId)!.messages = cloneChatMessages(histories[char] || [])
    conversations[char] = conversation
  }
  return conversations
}
type ConversationState = Pick<ChatState, 'conversations' | 'histories' | 'historiesRevision' | 'historiesRevisions'>
/** Borrow messages only for synchronous encoding; never publish this projection as mutable state. */
export function projectChatConversations(state: Pick<ChatState, 'conversations' | 'histories'>, characters = Object.keys(state.histories)): Record<string, ChatConversation> {
  return Object.fromEntries(characters.map(char => {
    const conversation = state.conversations[char] || emptyChatConversation()
    return [char, { ...conversation, branches: conversation.branches.map(branch => ({ ...branch,
      messages: branch.id === conversation.activeId ? state.histories[char] || [] : branch.messages })) }]
  }))
}
export function captureChatConversations(state: Pick<ChatState, 'conversations' | 'histories'>, characters?: string[]): Record<string, ChatConversation> {
  return JSON.parse(JSON.stringify(projectChatConversations(state, characters))) as Record<string, ChatConversation>
}
/** Every branch merges independently. A switch never mixes its old continuation into the new branch. */
export function mergeChatConversationStates(local: ConversationState, remote: ConversationState, snapshots = new Map<string, string>()) {
  const own = captureChatConversations(local), other = captureChatConversations(remote)
  for (const char of new Set([...Object.keys(own), ...Object.keys(other)])) {
    const localRevision = local.historiesRevisions[char] ?? local.historiesRevision
    const remoteRevision = remote.historiesRevisions[char] ?? remote.historiesRevision
    if (remoteRevision < localRevision) continue
    const previous = own[char] || emptyChatConversation(), incoming = other[char] || emptyChatConversation()
    if (remoteRevision > localRevision) {
      local.conversations[char] = incoming
      local.histories[char] = cloneChatMessages(incoming.branches.find(branch => branch.id === incoming.activeId)!.messages)
    } else {
      const selected = incoming.selectionRevision > previous.selectionRevision
        || incoming.selectionRevision === previous.selectionRevision && incoming.activeId > previous.activeId ? incoming : previous
      const merged: ChatConversation = { activeId: selected.activeId, selectionRevision: selected.selectionRevision, branches: [] }
      for (const id of new Set([...previous.branches.map(branch => branch.id), ...incoming.branches.map(branch => branch.id)])) {
        const a = previous.branches.find(branch => branch.id === id), b = incoming.branches.find(branch => branch.id === id)
        if (!a || !b) {
          const branch = JSON.parse(JSON.stringify(a || b))
          merged.branches.push(branch)
          if (!a) for (const message of branch.messages) snapshots.set(`${char}::${id}::${chatMessageKey(message)}`, JSON.stringify(message))
          continue
        }
        const live = id === previous.activeId ? local.histories[char] || [] : a.messages
        const branchSnapshots = new Map<string, string>()
        for (const message of live) {
          const key = `${char}::${id}::${chatMessageKey(message)}`
          const baseline = snapshots.get(key)
          if (baseline !== undefined) branchSnapshots.set(chatMessageKey(message), baseline)
        }
        const messages = mergeHistories(live, b.messages, branchSnapshots)
        for (const [key, value] of branchSnapshots) snapshots.set(`${char}::${id}::${key}`, value)
        merged.branches.push({ ...a, messages: cloneChatMessages(messages) })
        if (id === previous.activeId) live.splice(0, live.length, ...messages)
      }
      local.conversations[char] = merged
      if (selected.activeId !== previous.activeId) local.histories[char] = cloneChatMessages(merged.branches.find(branch => branch.id === selected.activeId)!.messages)
    }
    local.historiesRevisions[char] = Math.max(localRevision, remoteRevision)
    local.historiesRevision = Math.max(local.historiesRevision, remoteRevision)
  }
}
export function rememberChatConversations(state: ConversationState, snapshots: Map<string, string>, characters?: string[]) {
  if (!characters) snapshots.clear()
  else for (const key of snapshots.keys()) if (characters.some(char => key.startsWith(`${char}::`))) snapshots.delete(key)
  for (const [char, conversation] of Object.entries(projectChatConversations(state, characters))) for (const branch of conversation.branches) {
    for (const message of branch.messages) snapshots.set(`${char}::${branch.id}::${chatMessageKey(message)}`, JSON.stringify(message))
  }
}
export const chatBranchArchiveKey = (char: string, branchId: string) => branchId === 'main' ? char : `${char}::${branchId}`

/** Standalone archive imports can recreate a selectable story without changing the active one. */
export function registerArchivedChatBranches(state: ConversationState, keys: string[]): boolean {
  let changed = false
  for (const key of keys) {
    const separator = key.indexOf('::'), char = key.slice(0, separator), id = key.slice(separator + 2)
    if (separator < 1 || !Object.hasOwn(state.histories, char) || !id || id.length > 160 || id.includes('::')) continue
    const conversation = state.conversations[char] ||= emptyChatConversation(state.histories[char])
    if (conversation.branches.some(branch => branch.id === id)) continue
    conversation.branches.push({ id, name: tUtilsChatCompanion('importedStoryBranch', { index: conversation.branches.length }), createdAt: Date.now(), messages: [] })
    changed = true
  }
  return changed
}
