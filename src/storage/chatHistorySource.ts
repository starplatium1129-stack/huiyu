import type { ChatConversation, ChatMessage, ChatState } from '@/types/chatState'
import { STORAGE_VERSION } from '@/config/characters'
import { tStorageChat } from '@/i18n/storageChat'
import { assertChatVersion, CHAT_CHAR_HISTORY_PREFIX } from '@/utils/storageKeys'
import type { PersistedChatState } from '@/utils/chatStorageCore'
import {
  profileRuntimeActive, readProfileJson, subscribeProfileKey, writeProfileChatHistory, writeProfileLocal,
} from '../platform/web/profileStorage.ts'

export interface ShardedWebToken {
  readonly kind: 'sharded-web'
  readonly manifest: string | null
  readonly shards: ReadonlyMap<string, string>
}

interface StoredShardRecord extends Record<string, unknown> {
  version?: number
  revision?: number
  history?: unknown
  conversation?: unknown
}

const KNOWN_SHARD_FIELDS = new Set(['version', 'revision', 'history', 'conversation'])
const SECRET_MANIFEST_FIELDS = new Set(['apiKey', 'api', 'authorization', 'headers'])
const KNOWN_MANIFEST_FIELDS = new Set([
  'version', 'active', 'historiesRevision', 'historiesRevisions', 'settings',
  'histories', 'conversations', 'sharded',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function chatCharStorageKey(charId: string): string {
  return CHAT_CHAR_HISTORY_PREFIX + charId
}

export function extractUnknownFields(source: unknown, excluded: ReadonlySet<string>): Record<string, unknown> {
  if (!isPlainRecord(source)) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(source)) {
    if (!excluded.has(k)) out[k] = v
  }
  return out
}

export function assembleShardedChatObject(
  manifestRaw: string | null,
  shards: ReadonlyMap<string, string>,
): Record<string, unknown> | null {
  if (manifestRaw === null && shards.size === 0) return null
  const parsedManifest: unknown = manifestRaw !== null ? JSON.parse(manifestRaw) : {}
  if (manifestRaw !== null && parsedManifest === null) throw new Error(tStorageChat('chatHistoryInvalid'))
  assertChatVersion(parsedManifest, STORAGE_VERSION)
  const base = isPlainRecord(parsedManifest) ? { ...parsedManifest } : {}
  const histories: Record<string, unknown> = isPlainRecord(base.histories) ? { ...base.histories } : {}
  const conversations: Record<string, unknown> = isPlainRecord(base.conversations) ? { ...base.conversations } : {}
  const historiesRevisions: Record<string, number> = {}
  if (isPlainRecord(base.historiesRevisions)) {
    for (const [charId, rev] of Object.entries(base.historiesRevisions)) {
      const n = Number(rev)
      if (Number.isSafeInteger(n) && n >= 0) historiesRevisions[charId] = n
    }
  }
  for (const [charId, raw] of shards) {
    const parsedShard: unknown = JSON.parse(raw)
    if (parsedShard === null) throw new Error(tStorageChat('chatHistoryInvalid'))
    assertChatVersion(parsedShard, STORAGE_VERSION)
    if (!isPlainRecord(parsedShard)) throw new Error(tStorageChat('chatHistoryInvalid'))
    if (Array.isArray(parsedShard.history)) histories[charId] = parsedShard.history
    if (isPlainRecord(parsedShard.conversation)) conversations[charId] = parsedShard.conversation
    const shardRev = Number(parsedShard.revision)
    if (Number.isSafeInteger(shardRev) && shardRev >= 0) {
      historiesRevisions[charId] = Math.max(historiesRevisions[charId] ?? 0, shardRev)
    }
  }
  return { ...base, histories, conversations, historiesRevisions }
}

/** Desktop reads a stable SQLite cache object; pure web uses per-character shards
 * (`aics_chat_char_v1:<charId>`) plus a thin manifest in `aics_chat_v1`. */
export function createChatHistorySource(key: string) {
  let cachedWebToken: ShardedWebToken | null = null

  function scanWebToken(): ShardedWebToken | null {
    const manifest = localStorage.getItem(key)
    const shards = new Map<string, string>()
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith(CHAT_CHAR_HISTORY_PREFIX)) continue
      const charId = k.slice(CHAT_CHAR_HISTORY_PREFIX.length)
      if (!charId) continue
      const val = localStorage.getItem(k)
      if (val !== null) shards.set(charId, val)
    }
    if (manifest === null && shards.size === 0) {
      cachedWebToken = null
      return null
    }
    if (
      cachedWebToken
      && cachedWebToken.manifest === manifest
      && cachedWebToken.shards.size === shards.size
    ) {
      let identical = true
      for (const [charId, val] of shards) {
        if (cachedWebToken.shards.get(charId) !== val) { identical = false; break }
      }
      if (identical) return cachedWebToken
    }
    cachedWebToken = { kind: 'sharded-web', manifest, shards }
    return cachedWebToken
  }

  function isShardedToken(marker: unknown): marker is ShardedWebToken {
    return Boolean(marker && typeof marker === 'object' && (marker as ShardedWebToken).kind === 'sharded-web')
  }

  function token(): string | Record<string, unknown> | ShardedWebToken | null {
    if (!profileRuntimeActive()) return scanWebToken()
    const value = readProfileJson(key)
    if (value === null) return null
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error(tStorageChat('chatHistoryInvalid'))
    return value as Record<string, unknown>
  }

  function decode(marker: unknown): unknown {
    if (marker === null || marker === undefined) return null
    if (isShardedToken(marker)) return assembleShardedChatObject(marker.manifest, marker.shards)
    return typeof marker === 'string' ? JSON.parse(marker) : marker
  }

  function readCharShard(charId: string): { raw: string | null; parsed: StoredShardRecord | null } {
    const raw = localStorage.getItem(chatCharStorageKey(charId))
    if (raw === null) return { raw: null, parsed: null }
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null) throw new Error(tStorageChat('chatHistoryInvalid'))
    assertChatVersion(parsed, STORAGE_VERSION)
    if (!isPlainRecord(parsed)) throw new Error(tStorageChat('chatHistoryInvalid'))
    return { raw, parsed: parsed as StoredShardRecord }
  }

  function readManifestOnly(): { raw: string | null; parsed: Record<string, unknown> | null } {
    const raw = localStorage.getItem(key)
    if (raw === null) return { raw: null, parsed: null }
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null) throw new Error(tStorageChat('chatHistoryInvalid'))
    assertChatVersion(parsed, STORAGE_VERSION)
    if (!isPlainRecord(parsed)) throw new Error(tStorageChat('chatHistoryInvalid'))
    return { raw, parsed }
  }

  function writeShardedWeb(snapshot: PersistedChatState, characters?: readonly string[]) {
    const existingManifestRaw = localStorage.getItem(key)
    let existingManifest: Record<string, unknown> = {}
    if (existingManifestRaw) {
      const parsed: unknown = JSON.parse(existingManifestRaw)
      assertChatVersion(parsed, STORAGE_VERSION)
      if (isPlainRecord(parsed)) existingManifest = parsed
    }
    const existingHistories = isPlainRecord(existingManifest.histories) ? existingManifest.histories : {}
    const existingConversations = isPlainRecord(existingManifest.conversations) ? existingManifest.conversations : {}
    const existingRevisions = isPlainRecord(existingManifest.historiesRevisions) ? existingManifest.historiesRevisions : {}

    const targetChars = characters ? [...new Set(characters)] : Object.keys(snapshot.histories)
    const targetSet = new Set(targetChars)
    const newlyMigratedKeys: string[] = []
    const nextShards = new Map<string, string>(cachedWebToken?.shards ?? [])

    // Migrate any remaining legacy inline characters to shards BEFORE stripping inline blobs from manifest.
    const legacyInlineChars = new Set([
      ...Object.keys(existingHistories),
      ...Object.keys(existingConversations),
    ])
    try {
      for (const charId of legacyInlineChars) {
        if (targetSet.has(charId)) continue
        const shardKey = chatCharStorageKey(charId)
        if (localStorage.getItem(shardKey) !== null) continue
        const inlineHistory = existingHistories[charId]
        const inlineConv = existingConversations[charId]
        const inlineRev = Number(existingRevisions[charId] ?? existingManifest.historiesRevision ?? 0)
        const shardPayload: Record<string, unknown> = {
          version: snapshot.version,
          revision: Number.isSafeInteger(inlineRev) && inlineRev >= 0 ? inlineRev : 0,
          history: Array.isArray(inlineHistory) ? inlineHistory : [],
          ...(isPlainRecord(inlineConv) ? { conversation: inlineConv } : {}),
        }
        const shardJson = JSON.stringify(shardPayload)
        writeProfileLocal(shardKey, shardJson)
        newlyMigratedKeys.push(shardKey)
        nextShards.set(charId, shardJson)
      }

      const committedShards = new Map<string, { history: ChatMessage[]; conversation?: ChatConversation }>()
      for (const charId of targetChars) {
        const shardKey = chatCharStorageKey(charId)
        let unknownShardFields: Record<string, unknown> = {}
        const prevShardRaw = localStorage.getItem(shardKey)
        if (prevShardRaw) {
          try {
            const prevParsed: unknown = JSON.parse(prevShardRaw)
            unknownShardFields = extractUnknownFields(prevParsed, KNOWN_SHARD_FIELDS)
          } catch { /* Corrupted old shard cannot supply extra fields. */ }
        }
        const history = snapshot.histories[charId] || []
        const conversation = snapshot.conversations[charId]
        const revision = snapshot.historiesRevisions[charId] ?? snapshot.historiesRevision
        const shardPayload: Record<string, unknown> = {
          ...unknownShardFields,
          version: snapshot.version,
          revision,
          history,
          conversation,
        }
        const shardJson = JSON.stringify(shardPayload)
        writeProfileLocal(shardKey, shardJson)
        nextShards.set(charId, shardJson)
        committedShards.set(charId, { history, conversation })
      }

      const mergedRevisions: Record<string, number> = {}
      for (const [charId, rev] of Object.entries(existingRevisions)) {
        const n = Number(rev)
        if (Number.isSafeInteger(n) && n >= 0) mergedRevisions[charId] = n
      }
      for (const [charId, rev] of Object.entries(snapshot.historiesRevisions)) {
        if (!characters || targetSet.has(charId) || !(charId in mergedRevisions)) {
          mergedRevisions[charId] = rev
        }
      }

      const unknownTopFields = extractUnknownFields(existingManifest, new Set([
        ...KNOWN_MANIFEST_FIELDS,
        ...SECRET_MANIFEST_FIELDS,
      ]))
      const manifestPayload = {
        ...unknownTopFields,
        version: snapshot.version,
        historiesRevision: snapshot.historiesRevision,
        historiesRevisions: mergedRevisions,
        active: snapshot.active,
        settings: snapshot.settings,
        sharded: true,
        histories: {},
        conversations: {},
      }
      const manifestJson = JSON.stringify(manifestPayload)
      const receipt = writeProfileLocal(key, manifestJson)

      // Refresh cached token from the exact committed values.
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (!k || !k.startsWith(CHAT_CHAR_HISTORY_PREFIX)) continue
        const c = k.slice(CHAT_CHAR_HISTORY_PREFIX.length)
        if (c && !nextShards.has(c)) {
          const v = localStorage.getItem(k)
          if (v !== null) nextShards.set(c, v)
        }
      }
      cachedWebToken = { kind: 'sharded-web', manifest: manifestJson, shards: nextShards }
      function committedMessages(character: string, branch: string) {
        const committed = committedShards.get(character)
        if (committed) {
          const room = committed.conversation
          return room?.activeId === branch ? committed.history
            : room?.branches.find(item => item.id === branch)?.messages
        }
        const shardRaw = nextShards.get(character)
        if (!shardRaw) return undefined
        const parsed = JSON.parse(shardRaw) as { history?: ChatMessage[]; conversation?: ChatConversation }
        const room = parsed.conversation
        return room?.activeId === branch ? parsed.history
          : room?.branches.find(item => item.id === branch)?.messages
      }
      return { token: cachedWebToken, receipt, committedMessages }
    } catch (error) {
      // Roll back newly created migration shards so legacy monolithic data remains untouched.
      for (const migratedKey of newlyMigratedKeys) {
        try { localStorage.removeItem(migratedKey) } catch { /* Best-effort cleanup. */ }
      }
      throw error
    }
  }

  return {
    get isShardedWeb() { return !profileRuntimeActive() },
    isShardedToken,
    token,
    decode,
    read: () => decode(token()),
    readCharShard,
    readManifestOnly,
    writeShardedWeb,
    write(value: string, characters?: readonly string[]) {
      const commit = { value: null as unknown }
      const receipt = writeProfileChatHistory(value, characters, commit)
      function committedMessages(character: string, branch: string) {
        if (receipt.state !== 'confirmed') return
        const state = decode(commit.value) as ChatState | null
        const room = state?.conversations?.[character]
        return room?.activeId === branch ? state?.histories?.[character]
          : room?.branches.find(item => item.id === branch)?.messages
      }
      return { token: token(), receipt, committedMessages }
    },
    subscribe(listener: (changedCharId?: string) => void) {
      const stopManifest = subscribeProfileKey(key, () => listener())
      if (profileRuntimeActive() || typeof window === 'undefined') return stopManifest
      const shardListener = (event: StorageEvent) => {
        if (profileRuntimeActive()) return
        if (event.key && event.key.startsWith(CHAT_CHAR_HISTORY_PREFIX)) {
          const charId = event.key.slice(CHAT_CHAR_HISTORY_PREFIX.length)
          if (charId) listener(charId)
        }
      }
      window.addEventListener('storage', shardListener)
      return () => {
        stopManifest()
        window.removeEventListener('storage', shardListener)
      }
    },
  }
}

export type ChatHistoryWrite = ReturnType<ReturnType<typeof createChatHistorySource>['write']>
