import {
  profileLocalStorage as localStorage, profileRuntimeActive, resetProfileChat,
} from '../platform/web/profileStorage.ts'
import {
  CHAT_CHAR_HISTORY_PREFIX, CHAT_DRAFT_PREFIX, CHAT_MEMORY_KEY, CHAT_SCENE_STATE_KEY,
  CHAT_STORY_SUMMARY_KEY, CHAT_USER_PROFILE_KEY, RETIRED_COMPANION_CHAT_KEY, CHAT_RESET_KEY,
} from '../utils/storageKeys.ts'
import { STORAGE_VERSION } from '../config/characters'
import { tStorageRuntime } from '../i18n/storageRuntime.ts'
import { assertStoredChatVersion } from './chatMaintenance'

/** Exact content ownership; configuration, credentials and artwork are retained. */
export async function clearStoredChatContent(): Promise<{ failed: string[] }> {
  if (profileRuntimeActive()) { await resetProfileChat(); return { failed: [] } }
  const { readChatArchive, withChatArchiveMutation, writeChatArchive } = await import('./chatArchiveRepository')
  return withChatArchiveMutation(async () => {
    assertStoredChatVersion('aics_chat_v1', STORAGE_VERSION)
    assertStoredChatVersion('aics_chat_archive_v1', 1)
    assertStoredChatVersion(CHAT_MEMORY_KEY, 1)
    const shardKeys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(CHAT_CHAR_HISTORY_PREFIX)) {
        assertStoredChatVersion(key, STORAGE_VERSION)
        shardKeys.push(key)
      }
    }
    const archive = await readChatArchive()
    const failed: string[] = []
    // Publish the tombstone first; if this fails nothing is deleted.
    localStorage.setItem(CHAT_RESET_KEY, `${Date.now()}-${crypto.randomUUID()}`)
    archive.revisions ||= {}
    for (const id of Object.keys(archive.archived)) {
      archive.archived[id] = []
      archive.revisions[id] = crypto.randomUUID()
    }
    try { await writeChatArchive(archive) } catch { failed.push(tStorageRuntime('scopeChatArchive')) }
    const keys = [
      CHAT_MEMORY_KEY,
      CHAT_STORY_SUMMARY_KEY,
      CHAT_SCENE_STATE_KEY,
      CHAT_USER_PROFILE_KEY,
      RETIRED_COMPANION_CHAT_KEY,
      'aics_chat_archive_v1',
    ]
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key?.startsWith(CHAT_DRAFT_PREFIX)) keys.push(key)
    }
    keys.push(...shardKeys)
    try {
      const raw = JSON.parse(localStorage.getItem('aics_chat_v1') || '{}')
      raw.historiesRevision = Math.max(Number(raw.historiesRevision) + 1 || 1, Date.now())
      raw.histories = {}
      raw.conversations = {}
      raw.historiesRevisions = {}
      raw.sharded = true
      if (raw.settings) raw.settings.drafts = {}
      localStorage.setItem('aics_chat_v1', JSON.stringify(raw))
    } catch { failed.push(tStorageRuntime('scopeChatAndDrafts')) }
    for (const key of keys) {
      try { localStorage.removeItem(key) } catch { failed.push(key) }
    }
    return { failed }
  })
}
