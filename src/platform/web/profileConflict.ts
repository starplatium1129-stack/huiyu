import {
  mergeChatConversationStates, rememberChatConversations, mergeChatArchives,
  normalizeChatArchive,
} from '../../utils/chatArchive.ts'
import { normalizeChatStorage } from '../../utils/chatStorageCore'
import { createChatNormalizeOptions } from '../../composables/chat/chatStorageState'
import { STORAGE_VERSION } from '../../config/characters'
import { assertChatVersion, CHAT_LOREBOOKS_KEY, CHAT_PREFERENCES_KEY, CHAT_RP_SETTINGS_KEY, CHAT_STORY_SUMMARY_KEY, FEATURED_ARTISTS_KEY, DRAWING_ATMOSPHERE_BOOSTS_KEY, STAGE_FRAMING_KEY } from '../../utils/storageKeys.ts'

type RecordBody = Record<string, unknown>
const object = (value: unknown): RecordBody => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordBody : {}
const decode = (value: unknown): RecordBody => object(typeof value === 'string' ? JSON.parse(value) : value)
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
function changedFields(base: RecordBody, local: RecordBody, remote: RecordBody): RecordBody {
  const result = { ...remote }
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    if (equal(base[key], local[key])) continue
    if (Object.hasOwn(local, key)) result[key] = local[key]; else delete result[key]
  }
  return result
}
function mergeById(base: unknown, local: unknown, remote: unknown) {
  if (!Array.isArray(local) || (base != null && !Array.isArray(base)) || (remote != null && !Array.isArray(remote))) return local
  const lists = [base ?? [], local, remote ?? []] as unknown[][]
  if (lists.some(list => list.some(item => typeof object(item).id !== 'string'))) return local
  const asRecord = (rows: unknown[]) => Object.fromEntries(rows.map(item => [String(object(item).id), object(item)]))
  const [before, own, other] = lists.map(asRecord)
  const merged = changedFields(before, own, other)
  for (const id of Object.keys(own)) {
    if (!before[id] || !other[id]) continue
    const value = changedFields(before[id], own[id], other[id])
    if (Array.isArray(own[id].entries)) value.entries = mergeById(before[id].entries, own[id].entries, other[id].entries)
    merged[id] = value
  }
  return Object.values(merged)
}

export function mergeProfileSettingConflict(key: string, baseValue: unknown, localValue: unknown, remoteValue: unknown): unknown {
  if (localValue === null) return null
  try {
    const base = typeof baseValue === 'string' ? JSON.parse(baseValue) : baseValue
    const local = typeof localValue === 'string' ? JSON.parse(localValue) : localValue
    const remote = typeof remoteValue === 'string' ? JSON.parse(remoteValue) : remoteValue
    // These settings are unordered ID sets, unlike recent/history arrays.
    if (key === 'aics_scene_favorites' || key === 'aics_hidden_scenes' || key === FEATURED_ARTISTS_KEY || key === DRAWING_ATMOSPHERE_BOOSTS_KEY) {
      const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string')
      if (ids(local) && (base === null || ids(base)) && (remote === null || ids(remote))) {
        const before = new Set<string>(base ?? []), own = new Set(local), merged = new Set<string>(remote ?? [])
        for (const id of before) if (!own.has(id)) merged.delete(id)
        for (const id of own) if (!before.has(id)) merged.add(id)
        const value = [...merged].sort()
        return typeof localValue === 'string' ? JSON.stringify(value) : value
      }
    }
    if (!local || typeof local !== 'object' || Array.isArray(local)) return localValue
    const before = object(base), own = object(local), other = object(remote)
    const value = changedFields(before, own, other)
    if (key === STAGE_FRAMING_KEY) {
      // Slots are per role and surface, and an edit may own only one axis.
      // An explicit reset removes its slot; unchanged slots belong to storage.
      for (const [slot, frame] of Object.entries(own)) {
        if (frame && typeof frame === 'object' && !Array.isArray(frame) && !equal(before[slot], frame))
          value[slot] = changedFields(object(before[slot]), object(frame), object(other[slot]))
      }
    }
    const fields = key === CHAT_PREFERENCES_KEY ? ['live2dOutfits']
      : key === CHAT_STORY_SUMMARY_KEY ? ['byKey'] : key === CHAT_RP_SETTINGS_KEY ? ['authorNotes', 'sampling', 'contextBudget'] : []
    for (const field of fields) {
      const a = object(before[field]), b = object(own[field]), c = object(other[field])
      const merged = changedFields(a, b, c)
      if (field === 'byKey' || field === 'authorNotes')
        for (const id of Object.keys(b)) if (a[id] && c[id]) merged[id] = changedFields(object(a[id]), object(b[id]), object(c[id]))
      value[field] = merged
    }
    if (key === CHAT_RP_SETTINGS_KEY || key === CHAT_LOREBOOKS_KEY)
      for (const field of key === CHAT_RP_SETTINGS_KEY ? ['customPresets', 'regexRules'] : ['books'])
        if (Object.hasOwn(own, field)) value[field] = mergeById(before[field], own[field], other[field])
    return typeof localValue === 'string' ? JSON.stringify(value) : value
  } catch { return localValue }
}

/** Rebase a rejected revision or a queued successor's original delta onto its
 * confirmed predecessor. Network-unknown attempts retain their submitted pair. */
export async function mergeProfileChatConflict(key: string, baseValue: unknown, localValue: unknown, remoteValue: unknown): Promise<unknown> {
  if (localValue === null) return null
  const base = decode(baseValue), local = decode(localValue), remote = decode(remoteValue)
  let merged = changedFields(base, local, remote)
  if (key === 'aics_chat_v1') {
    for (const value of [base, local, remote]) assertChatVersion(value, STORAGE_VERSION)
    const chars = [...new Set([...Object.keys(object(local.histories)), ...Object.keys(object(remote.histories)),
      ...Object.keys(object(local.conversations)), ...Object.keys(object(remote.conversations))])]
    const options = { ...createChatNormalizeOptions(chars), maxMessages: Number.MAX_SAFE_INTEGER }
    const own = normalizeChatStorage(local, '', options).state, other = normalizeChatStorage(remote, '', options).state
    const before = normalizeChatStorage(base, '', options).state, snapshots = new Map<string, string>()
    rememberChatConversations(before, snapshots)
    mergeChatConversationStates(own, other, snapshots)
    const settings = changedFields(object(base.settings), object(local.settings), object(remote.settings))
    for (const field of ['drafts', 'live2dOutfits']) settings[field] = changedFields(object(object(base.settings)[field]), object(object(local.settings)[field]), object(object(remote.settings)[field]))
    merged = { ...merged, version: STORAGE_VERSION, histories: own.histories, conversations: own.conversations, historiesRevisions: own.historiesRevisions, historiesRevision: own.historiesRevision, settings }
  } else if (key === 'aics_chat_archive_v1') {
    const ids = [...new Set([...Object.keys(object(local.archived)), ...Object.keys(object(remote.archived))])]
    const own = normalizeChatArchive(local, ids), other = normalizeChatArchive(remote, ids)
    const archive = mergeChatArchives(other, own)
    for (const id of ids) {
      const before = object(base.revisions)[id] || '', ownReset = own.revisions?.[id] || '', remoteReset = other.revisions?.[id] || ''
      if (remoteReset !== before) { archive.archived[id] = other.archived[id]; archive.revisions![id] = remoteReset }
      else if (ownReset !== before) { archive.archived[id] = own.archived[id]; archive.revisions![id] = ownReset }
    }
    merged = { ...merged, ...archive }
  } else if (key === 'aics_chat_memories_v1') {
    const { mergeChatMemoryStates, normalizeChatMemoryState } = await import('../../utils/chatMemoryCore.ts')
    const own = normalizeChatMemoryState(local), other = normalizeChatMemoryState(remote)
    const memory = mergeChatMemoryStates(other, own)
    for (const [char, items] of Object.entries(memory.byCharacter)) {
      const baseline = object(base.byCharacter)[char]
      const before = new Map((Array.isArray(baseline) ? baseline : []).map(item => [String(item.id), item]))
      const ownIds = new Set((own.byCharacter[char] || []).map(item => item.id)), remoteIds = new Set((other.byCharacter[char] || []).map(item => item.id))
      memory.byCharacter[char] = items.filter(item => !before.has(item.id) || (ownIds.has(item.id) && (remoteIds.has(item.id) || !equal(item, before.get(item.id)))))
    }
    merged = { ...merged, ...memory }
  }
  return typeof localValue === 'string' ? JSON.stringify(merged) : merged
}
