import type { ProfileDomain, ProfileRecord, ProfileSnapshot } from '../../../types/profile'
import { CHAT_DRAFT_PREFIX, SD_PENDING_QUEUE_KEY } from '../../utils/storageKeys'
import type { ProfilePort } from './profileStorage'
import { tPlatformRuntime } from '../../i18n/platformRuntime'

export interface ProfileWriteOperation {
  domain: ProfileDomain
  key: string
  session: boolean
  operationId: string
  expectedRevision?: number | null
  expectedReset: string
  baseValue: unknown
  sendValue: unknown
  changedCharacters?: readonly string[]
  previous?: ProfileRecord
  queuedPredecessor: boolean
  mergedSetting: boolean
}

interface WriteAccess {
  port: ProfilePort
  windowId: string
  check(): void
  revision(): number | null
  saved(record: ProfileRecord): void
  recovered(snapshot: ProfileSnapshot): void
}

/** Keep the submitted identity and input through unknown network outcomes;
 * only a definite conflict admits a new identity and a rebased input. */
export async function runProfileWrite(write: ProfileWriteOperation, access: WriteAccess): Promise<'confirmed' | 'recovered' | 'queue-conflict'> {
  access.check()
  const { domain, key, previous } = write
  if (write.expectedRevision === undefined) {
    if (domain === 'chat' && write.queuedPredecessor && previous) {
      const { mergeProfileChatConflict } = await import('./profileConflict')
      write.sendValue = await mergeProfileChatConflict(key, write.baseValue, write.sendValue, previous.value)
      write.baseValue = structuredClone(previous.value)
      write.changedCharacters = undefined
    } else if (write.mergedSetting && previous) {
      const { mergeProfileSettingConflict } = await import('./profileConflict')
      write.sendValue = mergeProfileSettingConflict(key, write.baseValue, write.sendValue, previous.value)
      write.baseValue = structuredClone(previous.value)
    }
    write.expectedRevision = access.revision()
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const input = { operationId: write.operationId, key, value: write.sendValue as string | null, expectedRevision: write.expectedRevision }
      const saved = domain === 'settings' ? await access.port.saveSetting(input)
        : domain === 'chat' ? await access.port.saveChatRecord({ ...input, baseValue: write.baseValue, changedCharacters: write.changedCharacters, expectedReset: write.expectedReset })
          : await access.port.saveDraft({ ...input, ...(write.session ? { windowId: access.windowId } : {}), expectedReset: write.expectedReset })
      access.saved(saved)
      return 'confirmed'
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
      if (code !== 'REVISION_CONFLICT' && code !== 'PROFILE_RESET_CONFLICT') throw error
      if (key === SD_PENDING_QUEUE_KEY && code === 'REVISION_CONFLICT') {
        return 'queue-conflict'
      }
      const latest = domain === 'settings' ? await access.port.readSettings() : domain === 'chat' ? await access.port.readChat() : await access.port.readDrafts(access.windowId)
      if (domain === 'draft' && !key.startsWith(CHAT_DRAFT_PREFIX)
        && (code === 'PROFILE_RESET_CONFLICT' || latest.resetRevision !== write.expectedReset)) {
        write.expectedReset = latest.resetRevision
        write.operationId = crypto.randomUUID()
        continue
      }
      const remote = latest.records.find(record => record.key === key)
      if ((domain === 'chat' || key.startsWith(CHAT_DRAFT_PREFIX)) && latest.resetRevision !== write.expectedReset) {
        access.recovered(domain === 'chat' ? latest : await access.port.readChat())
        return 'recovered'
      }
      const { mergeProfileChatConflict, mergeProfileSettingConflict } = await import('./profileConflict')
      if (domain === 'chat') write.sendValue = await mergeProfileChatConflict(key, write.baseValue, write.sendValue, remote?.value ?? null)
      else if (domain === 'settings') write.sendValue = mergeProfileSettingConflict(key, write.baseValue, write.sendValue, remote?.value ?? null)
      write.baseValue = structuredClone(remote?.value ?? null)
      write.changedCharacters = undefined
      write.expectedRevision = remote?.revision ?? null
      write.operationId = crypto.randomUUID()
    }
  }
  throw new Error(tPlatformRuntime('poOtherWindowEdit'))
}

interface ChatActionState { epoch: number; writes: number; reset: string; pending: boolean; archiveLoaded: boolean; archiveVersion?: string }
export interface ChatActions {
  port: ProfilePort
  values: Map<string, ProfileRecord>
  revisions: Map<string, number>
  optimistic: WeakSet<ProfileRecord>
  state(): ChatActionState
  flush(): Promise<void>
  ready(version?: string): void
  write(value: unknown): Promise<void>
  writable(): void
  isChat(key: string): boolean
  reset(snapshot: ProfileSnapshot): void
}

const ARCHIVE_IDENTITY = 'local:aics_chat_archive_v1'

export async function readArchive(access: ChatActions): Promise<unknown> {
  await access.flush()
  const before = access.state(), cached = access.values.get(ARCHIVE_IDENTITY)
  const known = cached && !access.optimistic.has(cached) ? cached.version : before.archiveLoaded ? before.archiveVersion : undefined
  const snapshot = await access.port.readChatArchive(known)
  const record = snapshot.unchanged ? cached : snapshot.records.find(record => record.key === 'aics_chat_archive_v1')
  const after = access.state()
  if (before.epoch !== after.epoch || before.writes !== after.writes || after.pending
    || (snapshot.unchanged && access.values.get(ARCHIVE_IDENTITY) !== cached)
    || before.archiveVersion !== after.archiveVersion && snapshot.version !== after.archiveVersion
    || snapshot.resetRevision !== after.reset || (record?.revision ?? 0) < (access.revisions.get(ARCHIVE_IDENTITY) ?? 0)) throw new Error(tPlatformRuntime('poChatChanged'))
  if (!snapshot.unchanged) {
    if (record) { access.values.set(ARCHIVE_IDENTITY, structuredClone(record)); access.revisions.set(ARCHIVE_IDENTITY, record.revision) }
    else { access.values.delete(ARCHIVE_IDENTITY); access.revisions.delete(ARCHIVE_IDENTITY) }
  }
  access.ready(snapshot.version)
  const value = record?.value ?? null
  return typeof value === 'string' ? JSON.parse(value) as unknown : snapshot.unchanged ? structuredClone(value) : value
}

export async function writeArchive(access: ChatActions, value: unknown): Promise<void> {
  if (!access.state().archiveLoaded) await readArchive(access)
  await access.flush()
  await access.write(value)
}

export async function resetChat(access: ChatActions): Promise<void> {
  access.writable()
  await access.flush()
  const before = access.state()
  const snapshot = await access.port.resetChat({ operationId: crypto.randomUUID(), expectedReset: before.reset })
  const after = access.state()
  if (before.epoch !== after.epoch || before.writes !== after.writes || after.pending) throw new Error(tPlatformRuntime('poChatClearHandoff'))
  for (const [key, record] of access.values) if (access.isChat(record.key)
    || record.key.startsWith('aics_chat_draft_v1:')
    || record.key === 'aics_chat_story_summary_v1'
    || record.key === 'aics_chat_scene_state_v1') {
    access.values.delete(key); access.revisions.delete(key)
  }
  access.reset(snapshot)
  for (const record of snapshot.records) access.revisions.set(`local:${record.key}`, record.revision)
}
