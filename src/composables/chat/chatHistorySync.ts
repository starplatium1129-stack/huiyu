import { isReactive, watch } from 'vue'
import { STORAGE_VERSION } from '@/config/characters'
import type { createChatHistorySource, ShardedWebToken } from '@/storage/chatHistorySource'
import { chatProfile, preserveRetiredCompanionChat } from '@/storage/chatProfile'
import { listCompanionCharacterIds } from '@/utils/companionRegistry'
import { assertChatVersion } from '@/utils/storageKeys'
import { normalizeChatStorage, serializeChatStorage, type ChatStorageOptions, type PersistedChatState } from '@/utils/chatStorageCore'
import {
  captureChatConversations, emptyChatConversation, mergeChatConversationStates, projectChatConversations, rememberChatConversations,
} from '@/utils/chatArchive'
import { markRawConversation, markRawMessage, type ChatMessage, type ChatState } from './chatStorageState'

/** Legacy preferences are retained for old imports; only the separate preference record advances them. */
function chatHistorySnapshot(
  state: ChatState,
  legacy: string | null | Record<string, unknown>,
  options: ChatStorageOptions,
  characters?: string[],
): PersistedChatState {
  const previous = typeof legacy === 'string' || legacy === null ? JSON.parse(legacy || '{}') : legacy
  const metadata = normalizeChatStorage({ ...previous, histories: {}, conversations: {} }, '', options).state
  metadata.settings.apiSettingsRevision = typeof previous?.settings?.apiSettingsRevision === 'string' ? previous.settings.apiSettingsRevision.slice(0, 80) : ''
  const selected = new Set(characters || options.characterIds)
  const histories = Object.fromEntries(options.characterIds.map(char => [char, selected.has(char) ? state.histories[char] : previous?.histories?.[char] || []]))
  const conversations = Object.fromEntries(options.characterIds.filter(char => !selected.has(char))
    .map(char => [char, previous?.conversations?.[char] || emptyChatConversation(histories[char])]))
  Object.assign(conversations, projectChatConversations(state, [...selected]))
  return { version: state.version, historiesRevision: state.historiesRevision, historiesRevisions: { ...state.historiesRevisions },
    histories, conversations, active: metadata.active, settings: metadata.settings }
}

export function clearActiveChatHistories(state: ChatState, characters: readonly string[], persist: () => boolean) {
  const previous = {
    histories: { ...state.histories },
    conversations: state.conversations,
    historiesRevision: state.historiesRevision,
    historiesRevisions: { ...state.historiesRevisions },
  }
  state.conversations = { ...state.conversations }
  const nextRevision = Math.max(state.historiesRevision + 1, Date.now())
  for (const id of characters) {
    const conversation = captureChatConversations(state, [id])[id]
    const active = conversation.branches.find(branch => branch.id === conversation.activeId)
    if (active) active.messages = []
    state.histories[id] = []
    state.conversations[id] = conversation
    state.historiesRevisions[id] = Math.max((state.historiesRevisions[id] || 0) + 1, nextRevision)
  }
  state.historiesRevision = nextRevision
  if (persist()) return true
  Object.assign(state, previous)
  return false
}

export function createChatHistorySync(
  state: ChatState, characterIds: string[], normalizeOptions: ChatStorageOptions,
  historySource: ReturnType<typeof createChatHistorySource>, canWrite: () => boolean,
) {
  const messageSnapshots = new Map<string, string>()
  let synchronizedToken: unknown
  let synchronizedParsed: Record<string, unknown> | undefined
  let writingHistory = false
  function includeCharacter(id: string) {
    if (characterIds.includes(id)) return
    characterIds.push(id)
    state.histories[id] = []
    state.historiesRevisions[id] = 0
    state.conversations[id] = emptyChatConversation()
    state.settings.drafts[id] = ''
    state.settings.live2dOutfits[id] = ''
    synchronizedToken = undefined
    synchronizedParsed = undefined
  }
  watch(listCompanionCharacterIds, ids => ids.forEach(includeCharacter), { flush: 'sync' })
  // A different window can save a new card's branch before our directory refresh arrives.
  function includeStoredCards(raw: unknown) {
    const data = raw as { histories?: object; conversations?: object } | null
    for (const id of [...Object.keys(data?.histories || {}), ...Object.keys(data?.conversations || {})])
      if (/^card-[a-f0-9]{64}$/.test(id)) includeCharacter(id)
  }
  function rememberMessages(characters?: string[]) { rememberChatConversations(state, messageSnapshots, characters) }
  function buildMetadataFromPrevious(legacy: unknown): PersistedChatState {
    const previous = typeof legacy === 'string' || legacy === null || legacy === undefined
      ? JSON.parse((legacy as string | null) || '{}')
      : legacy
    const metadata = normalizeChatStorage({ ...previous, histories: {}, conversations: {} }, '', normalizeOptions).state
    metadata.settings.apiSettingsRevision = typeof previous?.settings?.apiSettingsRevision === 'string'
      ? previous.settings.apiSettingsRevision.slice(0, 80)
      : ''
    return metadata
  }

  function writeHistory(characters?: string[]) {
    if (historySource.isShardedWeb) {
      const manifestInfo = historySource.readManifestOnly()
      const metadata = buildMetadataFromPrevious(manifestInfo.parsed ?? {})
      const targetChars = characters ? [...new Set(characters)] : [...characterIds]
      const histories: Record<string, ChatMessage[]> = {}
      for (const char of targetChars) histories[char] = state.histories[char] || []
      const conversations = projectChatConversations(state, targetChars)
      const snapshot: PersistedChatState = {
        version: state.version,
        historiesRevision: state.historiesRevision,
        historiesRevisions: { ...state.historiesRevisions },
        histories,
        conversations,
        active: metadata.active,
        settings: metadata.settings,
      }
      writingHistory = true
      try {
        const written = historySource.writeShardedWeb(snapshot, characters)
        synchronizedToken = written.token
        synchronizedParsed = undefined
        return written
      } finally {
        writingHistory = false
      }
    }
    const marker = historySource.token()
    const legacySource = marker !== null && marker === synchronizedToken && synchronizedParsed
      ? synchronizedParsed
      : marker
    const snapshot = chatHistorySnapshot(state, legacySource as string | null | Record<string, unknown>, normalizeOptions, characters)
    const text = serializeChatStorage(snapshot)
    const written = historySource.write(text, characters)
    synchronizedToken = written.token
    synchronizedParsed = snapshot as unknown as Record<string, unknown>
    return written
  }

  function mergeCharactersPreservingRaw(
    targetChars: readonly string[],
    remote: Pick<ChatState, 'conversations' | 'histories' | 'historiesRevision' | 'historiesRevisions'>,
  ) {
    const liveReactiveRefs = new Map<string, Set<ChatMessage>>()
    const beforeRawJson = new Map<string, Map<ChatMessage, string>>()
    for (const char of targetChars) {
      const list = state.histories[char] || []
      const liveSet = new Set<ChatMessage>()
      const rawMap = new Map<ChatMessage, string>()
      for (const msg of list) {
        if (isReactive(msg)) liveSet.add(msg)
        else rawMap.set(msg, JSON.stringify(msg))
      }
      liveReactiveRefs.set(char, liveSet)
      beforeRawJson.set(char, rawMap)
    }

    const partialLocal = {
      histories: Object.fromEntries(targetChars.map(char => [char, state.histories[char] || []])),
      conversations: Object.fromEntries(targetChars.map(char => [char, state.conversations[char] || emptyChatConversation()])),
      historiesRevision: state.historiesRevision,
      historiesRevisions: { ...state.historiesRevisions },
    }
    mergeChatConversationStates(partialLocal, remote, messageSnapshots)

    state.historiesRevision = Math.max(state.historiesRevision, partialLocal.historiesRevision)
    for (const char of targetChars) {
      state.historiesRevisions[char] = partialLocal.historiesRevisions[char] ?? state.historiesRevisions[char] ?? 0
      const conv = partialLocal.conversations[char]
      if (conv) state.conversations[char] = markRawConversation(conv)
      const nextList = partialLocal.histories[char] || []
      const liveSet = liveReactiveRefs.get(char)!
      const rawMap = beforeRawJson.get(char)!
      if (state.histories[char] !== nextList) {
        state.histories[char] = nextList.map(msg => liveSet.has(msg) ? msg : markRawMessage(msg))
      } else {
        for (let i = 0; i < nextList.length; i++) {
          const msg = nextList[i]
          if (liveSet.has(msg)) continue
          const prevJson = rawMap.get(msg)
          if (prevJson === undefined || JSON.stringify(msg) !== prevJson) {
            // Replace mutated or newly added raw message so Vue reactivity updates the DOM.
            nextList.splice(i, 1, markRawMessage(JSON.parse(JSON.stringify(msg)) as ChatMessage))
          }
        }
      }
    }
  }

  function mergeSingleShardedCharacter(charId: string): boolean {
    if (/^card-[a-f0-9]{64}$/.test(charId)) includeCharacter(charId)
    if (!characterIds.includes(charId)) return true
    const prevShards = historySource.isShardedToken(synchronizedToken) ? synchronizedToken.shards : null
    const shard = historySource.readCharShard(charId)
    if (prevShards && shard.raw === (prevShards.get(charId) ?? null)) return true
    if (!shard.parsed) return true
    const manifestInfo = historySource.readManifestOnly()
    const manifestRev = Number(manifestInfo.parsed?.historiesRevision)
    const shardRev = Number(shard.parsed.revision)
    const rev = Number.isSafeInteger(shardRev) && shardRev >= 0
      ? shardRev
      : (Number.isSafeInteger(manifestRev) && manifestRev >= 0 ? manifestRev : 0)
    const synthetic = {
      version: shard.parsed.version ?? STORAGE_VERSION,
      historiesRevision: Number.isSafeInteger(manifestRev) && manifestRev >= 0 ? manifestRev : rev,
      historiesRevisions: { [charId]: rev },
      histories: { [charId]: Array.isArray(shard.parsed.history) ? shard.parsed.history : [] },
      conversations: shard.parsed.conversation ? { [charId]: shard.parsed.conversation } : {},
    }
    const remote = normalizeChatStorage(synthetic, '', {
      ...normalizeOptions,
      characterIds: [charId],
      maxMessages: Number.MAX_SAFE_INTEGER,
    }).state
    mergeCharactersPreservingRaw([charId], remote)
    // Advance cached token for this shard if manifest hasn't also diverged.
    const latestToken = historySource.token()
    if (historySource.isShardedToken(latestToken) && historySource.isShardedToken(synchronizedToken)) {
      if (latestToken.manifest === synchronizedToken.manifest) {
        let onlyThisChanged = latestToken.shards.size === synchronizedToken.shards.size
          || (latestToken.shards.size === synchronizedToken.shards.size + 1 && !synchronizedToken.shards.has(charId))
        if (onlyThisChanged) {
          for (const [k, v] of latestToken.shards) {
            if (k !== charId && synchronizedToken.shards.get(k) !== v) { onlyThisChanged = false; break }
          }
        }
        if (onlyThisChanged) synchronizedToken = latestToken
      }
    }
    return true
  }

  /** 把 localStorage 中其他窗口更新的历史合并进内存（按 mid 去重，零丢失）。 */
  function mergeRemoteIntoState(changedCharId?: string): boolean {
    if (writingHistory) return true
    if (!canWrite()) return false
    try {
      if (changedCharId && historySource.isShardedWeb) {
        return mergeSingleShardedCharacter(changedCharId)
      }
      const marker = historySource.token()
      if (marker === synchronizedToken) return true

      // Fast incremental path for sharded Web storage: only parse shards whose raw string changed.
      if (historySource.isShardedWeb && historySource.isShardedToken(marker)) {
        const prevToken: ShardedWebToken | null = historySource.isShardedToken(synchronizedToken) ? synchronizedToken : null
        const manifestParsed = marker.manifest ? JSON.parse(marker.manifest) as Record<string, unknown> : null
        if (manifestParsed) assertChatVersion(manifestParsed, STORAGE_VERSION)
        const isShardedManifest = Boolean(manifestParsed?.sharded === true)
        if (isShardedManifest && prevToken) {
          const changedChars: string[] = []
          const allShardChars = new Set([...prevToken.shards.keys(), ...marker.shards.keys()])
          for (const charId of allShardChars) {
            if (prevToken.shards.get(charId) !== marker.shards.get(charId)) {
              if (/^card-[a-f0-9]{64}$/.test(charId)) includeCharacter(charId)
              if (characterIds.includes(charId)) changedChars.push(charId)
            }
          }
          // Check for any revision bump (e.g. clear) even if shard was deleted.
          const manifestRevs = manifestParsed?.historiesRevisions && typeof manifestParsed.historiesRevisions === 'object'
            ? manifestParsed.historiesRevisions as Record<string, unknown>
            : {}
          const globalRev = Number(manifestParsed?.historiesRevision) || 0
          for (const charId of characterIds) {
            const remoteRev = Number(manifestRevs[charId] ?? globalRev) || 0
            const localRev = state.historiesRevisions[charId] ?? state.historiesRevision
            if (remoteRev > localRev && !changedChars.includes(charId)) changedChars.push(charId)
          }
          if (changedChars.length) {
            const histories: Record<string, unknown> = {}
            const conversations: Record<string, unknown> = {}
            const historiesRevisions: Record<string, number> = {}
            for (const charId of changedChars) {
              const rawShard = marker.shards.get(charId)
              if (rawShard) {
                const parsedShard = JSON.parse(rawShard) as Record<string, unknown>
                assertChatVersion(parsedShard, STORAGE_VERSION)
                if (Array.isArray(parsedShard.history)) histories[charId] = parsedShard.history
                if (parsedShard.conversation && typeof parsedShard.conversation === 'object') {
                  conversations[charId] = parsedShard.conversation
                }
                const sRev = Number(parsedShard.revision)
                const mRev = Number(manifestRevs[charId] ?? globalRev)
                historiesRevisions[charId] = Math.max(
                  Number.isSafeInteger(sRev) && sRev >= 0 ? sRev : 0,
                  Number.isSafeInteger(mRev) && mRev >= 0 ? mRev : 0,
                )
              } else {
                histories[charId] = []
                const mRev = Number(manifestRevs[charId] ?? globalRev)
                historiesRevisions[charId] = Number.isSafeInteger(mRev) && mRev >= 0 ? mRev : globalRev
              }
            }
            const remote = normalizeChatStorage({
              version: STORAGE_VERSION,
              historiesRevision: globalRev,
              historiesRevisions,
              histories,
              conversations,
            }, '', {
              ...normalizeOptions,
              characterIds: changedChars,
              maxMessages: Number.MAX_SAFE_INTEGER,
            }).state
            mergeCharactersPreservingRaw(changedChars, remote)
          }
          synchronizedToken = marker
          synchronizedParsed = undefined
          return true
        }
      }

      const raw = historySource.decode(marker)
      assertChatVersion(raw, STORAGE_VERSION)
      if (!raw || typeof raw !== 'object') return true
      if (!chatProfile.active()) preserveRetiredCompanionChat(raw)
      includeStoredCards(raw)
      const remote = normalizeChatStorage(raw, '', { ...normalizeOptions, maxMessages: Number.MAX_SAFE_INTEGER }).state
      mergeCharactersPreservingRaw(characterIds, remote)
      synchronizedToken = marker
      synchronizedParsed = historySource.isShardedWeb ? undefined : raw as Record<string, unknown>
      return true
    } catch {
      /* 解析失败保持现状，下次保存仍会重试. */
      return true
    }
  }

  function acceptLoaded(marker: unknown, raw: unknown) {
    synchronizedToken = marker
    synchronizedParsed = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined
  }
  return {
    get lastToken() { return synchronizedToken },
    acceptLoaded, includeStoredCards, writeHistory, rememberMessages, mergeRemoteIntoState,
  }
}
