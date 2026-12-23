import type { ProfileRecord, ProfileSnapshot } from '../../../types/profile'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import type { ProfilePort } from '../web/profileStorage'

/** A narrow domain adapter; callers cannot issue arbitrary key/value commands. */
export function createProfilePort(request: <T>(command: Record<string, unknown>) => Promise<T>, cacheEpoch: () => string): ProfilePort {
  const save = async (kind: string, input: Record<string, unknown> & { key: string; value: unknown }): Promise<ProfileRecord> => {
    // The outbox owns a detached JSON value and keeps it unchanged until this
    // attempt settles. Rebuild from that input, never the newer optimistic cache.
    const { key, value, baseValue, changedCharacters, ...fields } = input
    const stored = key === 'aics_chat_archive_v1' && value !== null
      ? await (await import('../web/chatRecordCodec')).prepareChatArchiveChunks(value, String(input.expectedReset ?? ''), request) : value
    const payload = key === 'aics_chat_v1' && value !== null
      ? (await import('../web/chatRecordCodec')).chatRecordDelta(baseValue, value, changedCharacters as string[] | undefined) : stored
    const saved = await request<Pick<ProfileRecord, 'key' | 'revision' | 'version'>>({ kind, ...fields, key, value: payload, ackOnly: true })
    if (saved.key !== key || !Number.isSafeInteger(saved.revision) || saved.revision < 1) throw new Error(tPlatformCore('profileSaveReceiptInvalid'))
    return { key, value: structuredClone(value), revision: saved.revision, version: saved.version }
  }
  const read = async (kind: string, ifVersion?: string, options: { windowId?: string; ifArchiveVersion?: string; projection?: 'bootstrap' | 'history' } = {}): Promise<ProfileSnapshot> => {
    const snapshot = await request<ProfileSnapshot>({ kind, ...(ifVersion === undefined ? {} : { ifVersion }), ...options })
    if (snapshot.unchanged && (!ifVersion || snapshot.version !== ifVersion || snapshot.records.length !== 0)) throw new Error(tPlatformCore('profileSnapshotInvalid'))
    if (snapshot.archiveVersion !== undefined && (kind !== 'profile.readChat' || typeof snapshot.archiveVersion !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.archiveVersion))) throw new Error(tPlatformCore('profileArchiveVerInvalid'))
    if (snapshot.unchangedArchive !== undefined && (kind !== 'profile.readChat' || snapshot.unchanged
      || !options.ifArchiveVersion || snapshot.unchangedArchive !== options.ifArchiveVersion
      || snapshot.records.some(record => record.key === 'aics_chat_archive_v1'))) throw new Error(tPlatformCore('profileChatArchiveVerInvalid'))
    return snapshot
  }
  return {
    cacheEpoch,
    readSettings: ifVersion => read('profile.readSettings', ifVersion),
    saveSetting: input => save('profile.saveSetting', input),
    readChat: (ifVersion, ifArchiveVersion, projection) => read('profile.readChat', ifVersion, { ...(ifArchiveVersion === undefined ? {} : { ifArchiveVersion }), ...(projection === undefined ? {} : { projection }) }),
    readChatArchive: ifVersion => read('profile.readChatArchive', ifVersion),
    saveChatRecord: input => save('profile.saveChatRecord', input),
    resetChat: input => request<ProfileSnapshot>({ kind: 'profile.resetChat', ...input }),
    readDrafts: (windowId, ifVersion) => read('profile.readDrafts', ifVersion, { windowId }),
    saveDraft: input => save('profile.saveDraft', input),
  }
}
