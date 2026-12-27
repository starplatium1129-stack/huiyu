import {
  CHAT_CHAR_HISTORY_PREFIX, CHAT_DRAFT_PREFIX, CHAT_MEMORY_KEY, CHAT_VOLUME_KEY, CHAT_PREFERENCES_KEY,
  CHAT_SCENE_STATE_KEY, CHAT_STORY_SUMMARY_KEY, CHAT_USER_PROFILE_KEY, RETIRED_COMPANION_CHAT_KEY,
  isLiveLocalKey, CHAT_ARCHIVE_CHANGED_KEY, ARTWORK_PROJECTS_KV_KEY,
  collectLiveLocalSettings, isDrawingProfileKey, assertChatVersion,
} from '../utils/storageKeys'
import { chatPreferencesFromState, parseChatPreferences, cloneChatMessages } from '../utils/chatStorageSchema'
import { tStorageRuntime } from '../i18n/storageRuntime'
import {
  CHAT_ARCHIVE_KEY, mergeChatArchives, normalizeChatArchive, serializeChatArchive,
  captureChatConversations, mergeChatConversationStates, emptyChatArchive,
} from '../utils/chatArchive'
import { mergeChatMemoryStates, normalizeChatMemoryState } from '../utils/chatMemory'
import { normalizeChatStorage } from '../utils/chatStorageCore'
import { listCompanionCharacterIds, normalizeCompanionOutfit } from '../utils/companionRegistry'
import { STORAGE_VERSION } from '@/config/characters'
import { profileLocalStorage as localStorage } from '../platform/web/profileStorage.ts'
import { imgPutRecord, imgDeleteMany, imgGetRecord, type ImageRecordInput } from '@/platform/web/imageStore'
import { artworksGetAll, kvGet, replaceAllArtworksAndKv } from '@/platform/web/kvStore'
import { assembleShardedChatObject, chatCharStorageKey, extractUnknownFields } from './chatHistorySource'
import { withArtworkMutation } from './artworkMutation'
import { mergeBackupRecords, type BackupFile, type BackupRecord } from '@/utils/backupCore'
import { imageBlobDigest } from '@/utils/imageMedia'
import { CHAT_ARCHIVE_KV_KEY, readChatArchive, withChatArchiveMutation } from './chatArchiveRepository'

const KNOWN_SHARD_FIELDS = new Set(['version', 'revision', 'history', 'conversation'])
const KNOWN_MANIFEST_FIELDS = new Set([
  'version', 'active', 'historiesRevision', 'historiesRevisions', 'settings',
  'histories', 'conversations', 'sharded', 'apiKey', 'api', 'authorization', 'headers',
])

function collectShardsFromSettings(settings: Record<string, string>): Map<string, string> {
  const shards = new Map<string, string>()
  for (const [key, value] of Object.entries(settings)) {
    if (!key.startsWith(CHAT_CHAR_HISTORY_PREFIX)) continue
    const charId = key.slice(CHAT_CHAR_HISTORY_PREFIX.length)
    if (charId) shards.set(charId, value)
  }
  return shards
}

function collectCharacterIdsFromChatObject(obj: Record<string, unknown> | null): string[] {
  if (!obj) return []
  const ids = new Set<string>()
  const histories = obj.histories && typeof obj.histories === 'object' && !Array.isArray(obj.histories)
    ? obj.histories as Record<string, unknown>
    : null
  const conversations = obj.conversations && typeof obj.conversations === 'object' && !Array.isArray(obj.conversations)
    ? obj.conversations as Record<string, unknown>
    : null
  if (histories) for (const id of Object.keys(histories)) ids.add(id)
  if (conversations) for (const id of Object.keys(conversations)) ids.add(id)
  return [...ids]
}

/** Validate and merge settings in memory before touching the user's existing storage. */
function prepareBackupSettings(current: Record<string, string>, incoming: Record<string, string>, replace: boolean, aliases: Map<string, string>) {
  const characterIds = listCompanionCharacterIds()
  // Merge mode returns only keys supplied by the backup (plus explicit legacy
  // companion preferences it must promote). Returning the whole current snapshot
  // would make a later restore write stale values from before an async image stage.
  const result = {} as Record<string, string>
  if (replace && current[CHAT_PREFERENCES_KEY]) parseChatPreferences(JSON.parse(current[CHAT_PREFERENCES_KEY]))
  if (replace) {
    for (const [key, version] of [['aics_chat_v1', STORAGE_VERSION], [CHAT_MEMORY_KEY, 1], [CHAT_ARCHIVE_KEY, 1]] as const) {
      assertChatVersion(JSON.parse(current[key] || 'null'), version)
    }
    for (const [key, raw] of Object.entries(current)) {
      if (key.startsWith(CHAT_CHAR_HISTORY_PREFIX)) assertChatVersion(JSON.parse(raw || 'null'), STORAGE_VERSION)
    }
  }

  const remappedIncoming: Record<string, string> = {}
  for (const [key, raw] of Object.entries(incoming)) {
    if (!isLiveLocalKey(key)) continue
    // Aliases belong to the backup, not the destination. Remap before
    // merging so a colliding old ID never retargets a local attachment.
    let value = raw
    if (aliases.size) {
      try { value = JSON.stringify(remap(JSON.parse(raw), aliases)) } catch { /* Plain string settings. */ }
    }
    const isChatShard = key.startsWith(CHAT_CHAR_HISTORY_PREFIX)
    const version = key === 'aics_chat_v1' || isChatShard
      ? STORAGE_VERSION
      : [CHAT_MEMORY_KEY, CHAT_ARCHIVE_KEY].includes(key) ? 1 : 0
    if (version) {
      assertChatVersion(JSON.parse(current[key] || 'null'), version)
      assertChatVersion(JSON.parse(value), version)
    }
    remappedIncoming[key] = value
  }

  const hasIncomingChat = 'aics_chat_v1' in remappedIncoming
    || Object.keys(remappedIncoming).some(key => key.startsWith(CHAT_CHAR_HISTORY_PREFIX))

  for (const [key, value] of Object.entries(remappedIncoming)) {
    if (!replace && (key === 'aics_chat_v1' || key.startsWith(CHAT_CHAR_HISTORY_PREFIX))) continue
    if (key === CHAT_PREFERENCES_KEY) {
      if (current[key]) parseChatPreferences(JSON.parse(current[key]))
      result[key] = JSON.stringify(parseChatPreferences(JSON.parse(value)))
    } else if (!replace && key === CHAT_MEMORY_KEY) {
      result[key] = JSON.stringify(mergeChatMemoryStates(
        normalizeChatMemoryState(JSON.parse(current[key] || 'null')),
        normalizeChatMemoryState(JSON.parse(value)),
      ))
    } else if (!replace && key === CHAT_ARCHIVE_KEY) {
      result[key] = serializeChatArchive(mergeChatArchives(
        normalizeChatArchive(JSON.parse(current[key] || 'null'), characterIds),
        normalizeChatArchive(JSON.parse(value), characterIds),
      ))
    } else {
      result[key] = value
    }
  }

  if (!replace && hasIncomingChat) {
    const currentShards = collectShardsFromSettings(current)
    const incomingShards = collectShardsFromSettings(remappedIncoming)
    const oldRaw = assembleShardedChatObject(current['aics_chat_v1'] ?? null, currentShards)
    const nextRaw = assembleShardedChatObject(remappedIncoming['aics_chat_v1'] ?? null, incomingShards)
    const allCharacterIds = [...new Set([
      ...characterIds,
      ...collectCharacterIdsFromChatObject(oldRaw),
      ...collectCharacterIdsFromChatObject(nextRaw),
    ])]
    const options = {
      characterIds: allCharacterIds,
      maxMessages: Number.MAX_SAFE_INTEGER,
      version: STORAGE_VERSION,
      createMessageId: () => `restore-${crypto.randomUUID()}`,
      normalizeOutfit: normalizeCompanionOutfit,
    }
    const old = normalizeChatStorage(oldRaw, '', options).state
    const next = normalizeChatStorage(nextRaw, '', options).state
    if ('aics_chat_v1' in remappedIncoming) {
      if (!(CHAT_PREFERENCES_KEY in incoming)) result[CHAT_PREFERENCES_KEY] = JSON.stringify(chatPreferencesFromState(next, next.settings.apiConfiguredByUser === true, next.settings.apiSettingsRevision))
      // Older backups keep these values inside the chat record. Promote them
      // so existing separate preferences cannot mask the restored settings.
      if (!(CHAT_VOLUME_KEY in incoming)) result[CHAT_VOLUME_KEY] = String(next.settings.volume)
      for (const character of allCharacterIds) {
        const draftKey = CHAT_DRAFT_PREFIX + character
        if (!(draftKey in incoming) && character in next.settings.drafts) {
          result[draftKey] = JSON.stringify(next.settings.drafts[character] || '')
        }
      }
    }
    // A portable import adds branches and alternatives; local clear epochs
    // do not discard a deliberately selected backup's conversation content.
    const merged = {
      ...next,
      histories: cloneChatMessagesByCharacter(old.histories),
      conversations: captureChatConversations(old),
      historiesRevision: old.historiesRevision,
      historiesRevisions: { ...old.historiesRevisions },
    }
    for (const character of allCharacterIds) next.historiesRevisions[character] = merged.historiesRevisions[character] || 0
    next.historiesRevision = merged.historiesRevision
    mergeChatConversationStates(merged, next)
    merged.conversations = captureChatConversations(merged)

    // Emit merged per-character shards (preserving unknown fields on each shard) + thin manifest.
    for (const character of allCharacterIds) {
      const shardKey = chatCharStorageKey(character)
      const oldShardUnknowns = currentShards.has(character)
        ? extractUnknownFields(JSON.parse(currentShards.get(character)!), KNOWN_SHARD_FIELDS)
        : {}
      const incomingShardUnknowns = incomingShards.has(character)
        ? extractUnknownFields(JSON.parse(incomingShards.get(character)!), KNOWN_SHARD_FIELDS)
        : {}
      result[shardKey] = JSON.stringify({
        ...oldShardUnknowns,
        ...incomingShardUnknowns,
        version: merged.version,
        revision: merged.historiesRevisions[character] ?? merged.historiesRevision,
        history: merged.histories[character] || [],
        conversation: merged.conversations[character],
      })
    }
    const oldManifestUnknowns = extractUnknownFields(oldRaw, KNOWN_MANIFEST_FIELDS)
    const nextManifestUnknowns = extractUnknownFields(nextRaw, KNOWN_MANIFEST_FIELDS)
    result['aics_chat_v1'] = JSON.stringify({
      ...oldManifestUnknowns,
      ...nextManifestUnknowns,
      version: merged.version,
      historiesRevision: merged.historiesRevision,
      historiesRevisions: merged.historiesRevisions,
      active: merged.active,
      settings: merged.settings,
      sharded: true,
      histories: {},
      conversations: {},
    })
  }

  return result
}

function cloneChatMessagesByCharacter(histories: Record<string, import('../utils/chatStorageCore').PersistedChatMessage[]>) {
  return Object.fromEntries(Object.entries(histories).map(([char, messages]) => [char, cloneChatMessages(messages)]))
}

/** Merge only a newer incoming ID, retaining unknown local fields and treating
 * null/undefined as an absent field from a partial/older exporter. Replace mode
 * still publishes the backup snapshot verbatim. */
function mergeBackupRecordsPreservingUnknowns(current: BackupRecord[], incoming: BackupRecord[]): BackupRecord[] {
  const merged = mergeBackupRecords(current, incoming)
  const identity = (record: BackupRecord, source: 'current' | 'incoming', index: number) => {
    if (record.id !== undefined && record.id !== null) return 'id:' + String(record.id)
    const raw = record.timestamp ?? record.createdAt ?? record.updatedAt
    const timestamp = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 0
    return Number.isFinite(timestamp) && timestamp ? 'legacy:' + timestamp : source + ':' + index
  }
  const editTime = (record: BackupRecord) => {
    const raw = record.updatedAt
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 0
    return Number.isFinite(value) ? Math.max(0, value) : 0
  }
  const oldById = new Map(current.map((record, index) => [identity(record, 'current', index), record]))
  const incomingById = new Map(incoming.map((record, index) => [identity(record, 'incoming', index), record]))
  return merged.map(record => {
    const key = identity(record, 'current', -1)
    const old = oldById.get(key), next = incomingById.get(key)
    if (!old || !next || editTime(old) <= 0 || editTime(next) <= editTime(old)) return record
    const preserved = { ...old }
    for (const [field, value] of Object.entries(next)) {
      if (value !== null && value !== undefined) preserved[field] = value
    }
    return preserved
  })
}

const imageFields = new Set(['image_id', 'imageId', 'videoImageId', 'lastFrameImageId', 'imageIds'])
const mergeableSettings = new Set([CHAT_MEMORY_KEY, CHAT_ARCHIVE_KEY, 'aics_chat_v1'])
const isMergeableSetting = (key: string) => mergeableSettings.has(key) || key.startsWith(CHAT_CHAR_HISTORY_PREFIX)
function remap(value: unknown, aliases: Map<string, string>, field = ''): unknown {
  if (typeof value === 'string') return imageFields.has(field) ? aliases.get(value) || value : value
  if (Array.isArray(value)) return value.map(item => remap(item, aliases, field))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item, aliases, key)]))
  return value
}
function writeSettings(settings: Record<string, string>, replace: boolean, canClear: (key: string) => boolean, check: () => void) {
  check()
  if (replace) {
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter((key): key is string => Boolean(key && isLiveLocalKey(key)))
    for (const key of keys) if (!(key in settings) && canClear(key)) { check(); localStorage.removeItem(key) }
  }
  for (const [key, value] of Object.entries(settings)) { check(); localStorage.setItem(key, value) }
}

function rollbackSettings(previous: Record<string, string>, published: Record<string, string>, replace: boolean, canClear: (key: string) => boolean, check: () => void) {
  const keys = replace
    ? new Set([...Object.keys(previous), ...Object.keys(published)])
    : new Set(Object.keys(published))
  for (const key of keys) {
    check()
    if (!(key in published) && !canClear(key)) continue
    const expected = key in published ? published[key] : null
    if (localStorage.getItem(key) !== expected) continue
    if (key in previous) localStorage.setItem(key, previous[key])
    else localStorage.removeItem(key)
  }
}

/** Stage only new images, then atomically publish history/projects. Never erase originals. */
export async function restoreBackupData(imported: BackupFile, replace: boolean, owner: { check(): void; signal: AbortSignal }): Promise<void> {
  owner.check()
  return withArtworkMutation(() => {
    owner.check()
    const restore = () => { owner.check(); return restoreBackupDataNow(imported, replace, owner) }
    // Chat clear owns this lock for every content key it removes.  A merge
    // touching any of those keys must wait as well, otherwise a clear that
    // runs during image staging can be resurrected by the later publication.
    const chatClearLockTouched = replace || Object.keys(imported.data.settings).some(key =>
      key === 'aics_chat_v1' || key.startsWith(CHAT_CHAR_HISTORY_PREFIX) || key === CHAT_MEMORY_KEY || key === CHAT_ARCHIVE_KEY
      || key === CHAT_STORY_SUMMARY_KEY || key === CHAT_SCENE_STATE_KEY
      || key === CHAT_USER_PROFILE_KEY || key === RETIRED_COMPANION_CHAT_KEY
      || key.startsWith(CHAT_DRAFT_PREFIX))
    return chatClearLockTouched ? withChatArchiveMutation(restore) : restore()
  })
}

async function restoreBackupDataNow(imported: BackupFile, replace: boolean, owner: { check(): void; signal: AbortSignal }): Promise<void> {
  const canClear = (key: string) => imported.data.drawingPreferences === true || !isDrawingProfileKey(key)
  const check = owner.check
  check()
  const stagedIds: string[] = []
  const previousSettings = collectLiveLocalSettings(localStorage)
  const aliases = new Map<string, string>()
  const images = new Map<string, ImageRecordInput>()
  // Validate every image before writing anything. Stable aliases keep a
  // retry from duplicating media, while including the source ID keeps distinct
  // copies and including the verified bytes prevents stale-ID reuse.
  for (const image of imported.images) {
    check()
    const match = /^data:(image\/[^;,]+);base64,([\s\S]+)$/.exec(image.dataUrl)
    if (!match) throw new Error(tStorageRuntime('backupImageInvalid', { id: image.id }))
    const bytes = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0))
    if (!bytes.length) throw new Error(tStorageRuntime('backupImageEmpty', { id: image.id }))
    if (aliases.has(image.id)) throw new Error(tStorageRuntime('backupImageDuplicate', { id: image.id }))
    const type = match[1].toLowerCase()
    const blob = new Blob([bytes], { type })
    const { sha256 } = await imageBlobDigest(blob, check)
    const identity = /^img_restore_v2_[0-9a-f]{64}_([0-9a-f]{64})$/.exec(image.id)
    const { sha256: mediaHash } = await imageBlobDigest(new Blob([JSON.stringify([type, sha256])]), check)
    const id = identity?.[1] === mediaHash ? image.id
      : `img_restore_v2_${(await imageBlobDigest(new Blob([image.id]), check)).sha256}_${mediaHash}`
    aliases.set(image.id, id)
    if (images.has(id)) continue
    const existing = await imgGetRecord(id)
    check()
    if (existing) {
      if (existing.blob.size !== blob.size || existing.blob.type !== type
        || (await imageBlobDigest(existing.blob, check)).sha256 !== sha256) {
        throw new Error(tStorageRuntime('backupImageMismatch', { id }))
      }
    } else images.set(id, { id, blob, name: image.name, type, created_at: image.created_at })
  }
  const [history, projects] = await Promise.all([
    artworksGetAll() as Promise<BackupRecord[]>,
    kvGet<BackupRecord[]>(ARTWORK_PROJECTS_KV_KEY),
  ])
  check()
  const importedHistory = (remap(imported.data.history, aliases) as BackupRecord[]).map(record =>
    !record.image_id && aliases.has(String(record.id)) ? { ...record, image_id: aliases.get(String(record.id)) } : record)
  const importedProjects = remap(imported.data.projects, aliases) as BackupRecord[]
  let settingsTouched = false
  let rollbackBaseline = previousSettings
  let publishedSettings: Record<string, string> = {}
  let pendingHistory: BackupRecord[] | null = null
  let pendingKvEntries: Array<{ key: string; value: unknown }> | null = null
  const archiveTouched = replace || CHAT_ARCHIVE_KEY in imported.data.settings
  const previousArchive = archiveTouched ? await kvGet(CHAT_ARCHIVE_KV_KEY) : null
  check()
  const operationId = crypto.randomUUID()
  let commitStarted = false
  function checkRecovery() {
    try { check() }
    catch (cause) {
      if (!stagedIds.length && !settingsTouched && !commitStarted) throw cause
      console.warn('[backup-restore] source changed; compensation stopped', { operationId, imageIds: stagedIds, commitStarted, cause })
      throw new Error(tStorageRuntime('restoreSourceChanged', { operationId }))
    }
  }
  try {
    for (const image of images.values()) {
      check()
      stagedIds.push(image.id)
      await imgPutRecord(image, check)
      check()
    }
    check()
    const archive = archiveTouched ? serializeChatArchive(await readChatArchive(undefined, owner.signal)) : null
    check()
    // No await between this baseline and the settings publication: ordinary
    // preferences can change while the archive read is pending in another page.
    const latestSettings = collectLiveLocalSettings(localStorage)
    // Compensation restores the values we actually replaced, including writes
    // made by another page during asynchronous image staging.
    rollbackBaseline = latestSettings
    const archiveSettings = archive === null ? latestSettings : { ...latestSettings, [CHAT_ARCHIVE_KEY]: archive }
    let nextSettings = prepareBackupSettings(archiveSettings, imported.data.settings, replace, aliases)
    if (!replace) {
      // A merge never overwrites a key changed by another writer while images were staged.
      // Chat history/memory/archive are explicitly merged against the latest value.
      nextSettings = Object.fromEntries(Object.entries(nextSettings).filter(([key]) =>
        isMergeableSetting(key) || (latestSettings[key] ?? null) === (previousSettings[key] ?? null)))
    }
    publishedSettings = { ...nextSettings }
    settingsTouched = true
    writeSettings(nextSettings, replace, canClear, check)
    pendingHistory = replace ? importedHistory : mergeBackupRecordsPreservingUnknowns(history || [], importedHistory)
    pendingKvEntries = [
      { key: ARTWORK_PROJECTS_KV_KEY, value: replace ? importedProjects : mergeBackupRecordsPreservingUnknowns(projects || [], importedProjects) },
    ]
    if (archiveTouched) {
      const ids = listCompanionCharacterIds()
      const archive = nextSettings[CHAT_ARCHIVE_KEY]
        ? normalizeChatArchive(JSON.parse(nextSettings[CHAT_ARCHIVE_KEY]), ids) : emptyChatArchive(ids)
      if (replace) archive.revisions = Object.fromEntries(Object.keys(archive.archived).map(id => [id, crypto.randomUUID()]))
      pendingKvEntries.push({ key: CHAT_ARCHIVE_KV_KEY, value: archive })
    }
    check(); commitStarted = true
    await replaceAllArtworksAndKv(pendingHistory, pendingKvEntries)
    // A confirmed commit must never become a rollback because its notification
    // belongs to an expired source. The caller owns the post-commit refresh.
    if (archiveTouched) try { check(); localStorage.setItem(CHAT_ARCHIVE_CHANGED_KEY, crypto.randomUUID()) } catch { /* Invalidation is best effort. */ }
  } catch (error) {
    checkRecovery()
    if (commitStarted && pendingHistory && pendingKvEntries) {
      let unchanged = false
      try {
        check()
        const [actualHistory, ...actualKv] = await Promise.all([
          artworksGetAll(),
          ...pendingKvEntries.map(entry => kvGet(entry.key)),
        ])
        check()
        if (JSON.stringify(actualHistory) === JSON.stringify(pendingHistory)
          && actualKv.every((value, index) => JSON.stringify(value) === JSON.stringify(pendingKvEntries![index].value))) return
        unchanged = JSON.stringify(actualHistory) === JSON.stringify(history)
          && actualKv.every((value, index) => JSON.stringify(value) === JSON.stringify([projects, previousArchive][index]))
      } catch { /* Read failure cannot prove rollback. */ }
      checkRecovery()
      if (!unchanged) {
        console.warn('[backup-restore] commit unknown; images retained', { operationId, imageIds: stagedIds, error })
        throw new Error(tStorageRuntime('restoreUnconfirmed', { operationId }), { cause: error })
      }
    }
    const cleanupErrors: string[] = []
    if (settingsTouched) {
      try { rollbackSettings(rollbackBaseline, publishedSettings, replace, canClear, check) } catch { cleanupErrors.push(tStorageRuntime('restoreRollbackFailed')) }
    }
    checkRecovery()
    try { check(); await imgDeleteMany(stagedIds) } catch { cleanupErrors.push(tStorageRuntime('restoreTempCleanupFailed')) }
    checkRecovery()
    if (cleanupErrors.length) console.warn('[backup-restore] cleanup failed', { operationId, imageIds: stagedIds, cleanupErrors, error })
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(tStorageRuntime('restoreFailedPreserved', { message, extras: cleanupErrors.length ? `；${cleanupErrors.join('、')}` : '' }), { cause: error })
  }
}
