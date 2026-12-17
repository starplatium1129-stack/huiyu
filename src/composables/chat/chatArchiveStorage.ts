import { ref } from 'vue'
import { readChatArchive, writeChatArchive, withChatArchiveMutation } from '@/storage/chatArchiveRepository'
import { chatProfile } from '@/storage/chatProfile'
import { chatResetRevision } from '@/storage/chatMaintenance'
import { storageWriteMessage } from '@/utils/storageKeys'
import { cloneChatMessages } from '@/utils/chatStorageSchema'
import type { PersistedChatMessage } from '@/utils/chatStorageCore'
import {
  archiveCounts, archiveMessages, emptyChatArchive, mergeArchiveIntoHistory, normalizeChatArchive,
  registerArchivedChatBranches, type ChatArchive,
} from '@/utils/chatArchive'
import { withChatTurn } from './chatWindowHelpers'
import type { ChatMessage, ChatState } from './chatStorageState'

type ArchiveMutation = { character: string; revision: string; characterRevision?: string; all?: boolean; characterAll?: boolean; messages?: PersistedChatMessage[] }

/** All archive writers serialize the read/modify/write under one origin-wide lock.
 * A per-character clear epoch rejects additions queued against a deleted snapshot.
 * Failed operations stay in memory for retry; the persisted record is never removed.
 */
export function useChatArchiveStorage(characterIds: string[], canWrite: () => boolean, onError: (message: string) => void) {
  const archive = ref<ChatArchive>(emptyChatArchive(characterIds))
  let pending: ArchiveMutation[] = []
  let running: Promise<boolean> | undefined
  let generation = 0
  const read = () => readChatArchive(characterIds)
  function apply(base: ChatArchive, mutations: ArchiveMutation[]) {
    base.revisions ||= {}
    for (const mutation of mutations) {
      if (mutation.all) {
        for (const id of Object.keys(base.archived)) {
          base.archived[id] = []
          Object.defineProperty(base.revisions, id, { value: mutation.revision, writable: true, enumerable: true, configurable: true })
        }
      } else if (mutation.characterAll) {
        for (const id of new Set([...Object.keys(base.archived), mutation.character])) if (id === mutation.character || id.startsWith(`${mutation.character}::`)) {
          base.archived[id] = []; base.revisions[id] = mutation.revision
        }
      } else if (!mutation.messages) {
        base.archived[mutation.character] = []
        Object.defineProperty(base.revisions, mutation.character, { value: mutation.revision, writable: true, enumerable: true, configurable: true })
      } else if ((typeof base.revisions[mutation.character] === 'string' ? base.revisions[mutation.character] : '') === mutation.revision
        && (base.revisions[mutation.character.split('::')[0]] || '') === mutation.characterRevision) {
        archiveMessages(base, mutation.character, mutation.messages)
      }
    }
    return base
  }
  let ready: Promise<void> | undefined
  function refresh(synchronized = false) {
    const started = generation
    const loading = Promise.resolve().then(async () => {
      const value = await (synchronized ? withChatArchiveMutation(read) : read())
      if (ready === loading && started === generation) archive.value = apply(value, pending)
    })
    ready = loading
    void loading.catch(() => {})
    return loading
  }
  function reset() {
    generation++
    pending = []
    archive.value = emptyChatArchive(characterIds)
  }
  function add(character: string, messages: PersistedChatMessage[], imported = false) {
    if ((!imported && !characterIds.some(id => character === id || character.startsWith(`${id}::`))) || !messages.length) return
    const revision = typeof archive.value.revisions?.[character] === 'string' ? archive.value.revisions[character] : ''
    const characterRevision = archive.value.revisions?.[character.split('::')[0]] || ''
    const mutation = { character, revision, characterRevision, messages: cloneChatMessages(messages) }
    pending.push(mutation)
    archive.value = apply(archive.value, [mutation])
  }
  function clear(character?: string) {
    if (character && !Object.hasOwn(archive.value.archived, character)) return
    const mutation = { character: character || '', all: !character, revision: crypto.randomUUID() }
    pending.push(mutation)
    archive.value = apply(archive.value, [mutation])
  }
  function clearCharacter(character: string) {
    const mutation = { character, characterAll: true, revision: crypto.randomUUID() }
    pending.push(mutation)
    archive.value = apply(archive.value, [mutation])
  }
  function save(): Promise<boolean> {
    if (running) return running.then(success => success && pending.length ? save() : success)
    if (!pending.length) return Promise.resolve(true)
    const started = generation
    running = Promise.resolve().then(async () => {
      try {
        await (ready ?? refresh())
        return await withChatArchiveMutation(async () => {
          if (started !== generation || !canWrite()) return false
          const batch = pending.slice()
          const next = apply(await read(), batch)
          if (started !== generation || !canWrite()) return false
          await writeChatArchive(next)
          if (started !== generation) return false
          generation++
          pending.splice(0, batch.length)
          archive.value = apply(next, pending)
          return true
        })
      } catch (error) {
        onError(error instanceof Error && error.message.includes('浏览器不支持') ? error.message : storageWriteMessage(error, '聊天归档') + '；内容保留在当前窗口，请重试保存。')
        return false
      }
    }).finally(() => { running = undefined })
    return running
  }
  return { archive, get ready() { return ready ?? refresh() }, refresh, reset, add, clear, clearCharacter, save }
}

export async function importChatArchive(text: string, characters: string[], state: ChatState, access: {
  current: () => boolean
  canWrite: () => boolean
  archiveStorage: ReturnType<typeof useChatArchiveStorage>
  saveArchive: () => Promise<boolean>
  save: () => boolean
}): Promise<number> {
  if (!access.current() || !access.canWrite()) throw new Error('聊天状态已变化，请重新选择归档文件。')
  const incoming = normalizeChatArchive(JSON.parse(text), characters)
  await access.archiveStorage.refresh()
  if (!access.current() || !access.canWrite()) throw new Error('聊天状态已变化，请重新选择归档文件。')
  const before = archiveCounts(access.archiveStorage.archive.value, characters)
  for (const [char, messages] of Object.entries(incoming.archived)) access.archiveStorage.add(char, messages, true)
  if (!await access.saveArchive() || !access.current()) throw new Error('归档尚未保存，请重新选择文件后重试。')
  if (registerArchivedChatBranches(state, Object.keys(incoming.archived)) && !access.save()) throw new Error('归档已保存，但剧情目录尚未保存，请重试导入。')
  await chatProfile.flush()
  const after = archiveCounts(access.archiveStorage.archive.value, characters)
  return Object.keys(after).reduce((sum, id) => sum + Math.max(0, after[id] - (before[id] || 0)), 0)
}

/** Restoring live history shares the writer with replies and story edits. */
export async function restoreChatArchive(access: {
  current: () => boolean
  refresh: () => boolean
  readArchive: () => Promise<ChatMessage[]>
  history: () => ChatMessage[]
  replaceHistory: (history: ChatMessage[]) => void
  save: () => boolean
}): Promise<number> {
  const reset = chatResetRevision(), runtime = chatProfile.active()
  const current = () => access.current() && reset === chatResetRevision() && runtime === chatProfile.active()
  const refresh = () => {
    if (!current() || !access.refresh() || !current()) throw new Error('当前剧情或聊天资料已变化，请重新并入归档。')
  }
  let added = 0
  await withChatTurn(async () => {
    refresh()
    const archived = await access.readArchive()
    refresh()
    if (!archived.length) return
    const history = access.history()
    const merged = mergeArchiveIntoHistory(history, archived)
    added = merged.length - history.length
    if (JSON.stringify(merged) !== JSON.stringify(history)) {
      // Keep the complete history and the source archive; a later trim deduplicates it.
      access.replaceHistory(merged)
      const restoring = access.history()
      if (!access.save()) {
        if (access.history() === restoring) access.replaceHistory(history)
        throw new Error('并入的对话尚未保存，原归档已保留，请重试。')
      }
    }
    // save() publishes synchronously before this await. The existing profile
    // outbox owns confirmation and retry; a failed flush retains retryable state.
    await chatProfile.flush()
    if (!current()) throw new Error('当前剧情或聊天资料已变化，请重新并入归档。')
  }, () => { throw new Error('聊天正在回复或整理剧情，请等当前操作结束后再并入归档。') })
  return added
}
