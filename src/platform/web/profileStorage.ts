import { isDesktopHost } from '../desktop/hostApi.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import type { ProfileDomain, ProfilePort, ProfileRecord, ProfileSnapshot } from '../../../types/profile'
import { createProfileQueryCache, sameProfileRevision } from '../desktop/profileQueryCache.ts'
import { assertChatVersion, isProfileSelectionKey } from '../../utils/storageKeys.ts'
import { profileDomainForKey } from './migrationClassification.ts'
import { assertMaintenanceWritable } from '../maintenanceParticipants.ts'

export type { ProfilePort } from '../../../types/profile'

export interface ProfileWritePromise extends Promise<void> {
  readonly key: string
  readonly state: 'queued' | 'confirmed' | 'failed'
  readonly error: unknown
  readonly retired: boolean
  confirm(): Promise<void>
  onSettled(listener: () => void): () => void
}

let port: ProfilePort | null = null
let windowId = ''
let generation = 0
let cacheEpoch = ''
let writeVersion = 0
let refreshTail = Promise.resolve()
let resetRevision = ''
let historyLoaded = false
let archiveLoaded = false
let archiveVersion: string | undefined
let historyFlight: Promise<void> | undefined
let chatProjection: 'bootstrap' | 'history' = 'bootstrap'
let snapshotVersions: Partial<Record<ProfileDomain, string>> = {}

const query = createProfileQueryCache()
const values = query.records
const revisions = new Map<string, number>()
const checkedChatVersions = new WeakMap<ProfileRecord, number>()
const latestWrites = new Map<string, Promise<void>>()

let pending = Promise.resolve()
let inFlightCount = 0
let failure: unknown = null
// A native renderer must never briefly admit browser writes during module startup.
let connectionBlocked = isDesktopHost()

const cacheKey = (key: string, session: boolean) => `${session ? 'session' : 'local'}:${key}`
const ARCHIVE_IDENTITY = 'local:aics_chat_archive_v1'

function isSessionDraftKey(key: string): boolean {
  return !key.startsWith('aics_chat_draft_v1:')
    && !key.startsWith('aics-model-draft-')
    && key !== 'aics_pb_last_draft'
}

function makeWriteHandle(key: string, promise: Promise<void>, alreadyConfirmed = false): ProfileWritePromise {
  let state: 'queued' | 'confirmed' | 'failed' = alreadyConfirmed ? 'confirmed' : 'queued'
  let writeError: unknown = null
  const listeners = new Set<() => void>()
  const settle = (next: 'confirmed' | 'failed', err: unknown = null) => {
    state = next
    writeError = err
    for (const listener of listeners) {
      queueMicrotask(() => {
        if (listeners.delete(listener)) listener()
      })
    }
  }
  if (!alreadyConfirmed) {
    void promise.then(() => settle('confirmed'), err => settle('failed', err))
  }
  const handle = promise as ProfileWritePromise
  Object.defineProperties(handle, {
    key: { get: () => key, enumerable: true },
    state: { get: () => state, enumerable: true },
    error: { get: () => writeError, enumerable: true },
    retired: { get: () => state === 'failed', enumerable: true },
    confirm: { value: () => promise, enumerable: true },
    onSettled: {
      value: (listener: () => void) => {
        if (state !== 'queued') {
          queueMicrotask(listener)
          return () => {}
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      enumerable: true,
    },
  })
  return handle
}

function take(snapshot: ProfileSnapshot, session = false) {
  for (const record of snapshot.records) {
    const id = cacheKey(record.key, session)
    query.setConfirmed(id, record)
    revisions.set(id, record.revision)
  }
  resetRevision = snapshot.resetRevision
}

async function installProfilePort(next: ProfilePort, id: string): Promise<void> {
  if (inFlightCount > 0) throw new Error(tPlatformCore('psUnconfirmedWrites'))
  const current = ++generation
  const epoch = next.cacheEpoch?.() ?? ''
  const [settings, chat, drafts] = await Promise.all([
    next.readSettings(),
    next.readChat(undefined, undefined, 'bootstrap'),
    next.readDrafts(id),
  ])
  if (current !== generation || epoch !== (next.cacheEpoch?.() ?? '')) throw new Error(tPlatformCore('psProfileChanged'))
  if (settings.resetRevision !== chat.resetRevision || drafts.resetRevision !== chat.resetRevision) {
    throw new Error(tPlatformCore('psChatClearedDuringSync'))
  }
  values.clear()
  query.confirmed.clear()
  revisions.clear()
  take(settings)
  take(chat)
  for (const record of drafts.records) {
    const key = cacheKey(record.key, isSessionDraftKey(record.key))
    query.setConfirmed(key, record)
    revisions.set(key, record.revision)
  }
  resetRevision = chat.resetRevision
  historyLoaded = false
  archiveLoaded = false
  historyFlight = undefined
  chatProjection = 'bootstrap'
  archiveVersion = chat.archiveVersion
  snapshotVersions = { settings: settings.version, chat: chat.version, draft: drafts.version }
  port = next
  windowId = id
  cacheEpoch = epoch
  failure = null
  latestWrites.clear()
}

export function profileRuntimeActive(): boolean { return port !== null }

export function assertProfileChatVersion(key: string, current: number): boolean {
  if (!port || profileDomainForKey(key) !== 'chat') return false
  if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
  const record = values.get(cacheKey(key, false))
  if (!record || checkedChatVersions.get(record) === current) return true
  assertChatVersion(query.json(cacheKey(key, false)), current)
  checkedChatVersions.set(record, current)
  return true
}

export function setProfileConnectionBlocked(blocked: boolean): void {
  if (connectionBlocked === blocked) return
  connectionBlocked = blocked
  if (!port) query.notifySubscribers()
}

export function setProfileLegacyImportIncomplete(_incomplete: boolean): void {}
export function hasPendingProfileWrites(): boolean { return inFlightCount > 0 }
export function profileWriteStatus(): { blocked: boolean; pending: boolean; error: string } {
  return {
    blocked: connectionBlocked,
    pending: inFlightCount > 0,
    error: failure instanceof Error ? failure.message : failure ? tPlatformCore('psNotSaved') : '',
  }
}
function assertProfileWritable() {
  assertMaintenanceWritable()
  if (connectionBlocked) throw new Error(tPlatformCore('psConnBlockedPause'))
}

export async function flushProfileWrites(): Promise<void> {
  await pending
}

function publishError(error: unknown) {
  failure = error
  window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: tPlatformCore('psNotSavedReconnect') }))
}

function saveToPort(
  domain: ProfileDomain,
  key: string,
  value: unknown,
  session: boolean,
  changedCharacters?: readonly string[],
  historyCommit?: { value: unknown },
): ProfileWritePromise {
  if ((key === 'aics_chat_v1' && !historyLoaded) || (key === 'aics_chat_archive_v1' && !archiveLoaded)) {
    throw new Error(tPlatformCore('psChatUnloadedKeep'))
  }
  assertProfileWritable()
  const identity = cacheKey(key, session)
  const selected = port!
  const epoch = generation
  const previous = values.get(identity)
  const optimistic: ProfileRecord = { key, value, revision: previous?.revision ?? 0 }
  writeVersion++
  snapshotVersions = { ...snapshotVersions, [domain]: undefined }
  values.set(identity, optimistic)
  query.notify([identity])

  const sendValue: unknown = typeof value === 'string' || value === null ? value : JSON.parse(JSON.stringify(value))
  const chars = changedCharacters ? [...changedCharacters] : undefined

  inFlightCount++
  const run = pending.catch(() => {}).then(async () => {
    try {
      assertProfileWritable()
      if (epoch !== generation) throw new Error(tPlatformCore('psProfileChanged'))
      const expectedRevision = revisions.get(identity) ?? null
      const baseInput = {
        operationId: crypto.randomUUID(),
        key,
        value: sendValue as string | null,
        expectedRevision,
      }
      const saved = domain === 'settings'
        ? await selected.saveSetting(baseInput)
        : domain === 'chat'
          ? await selected.saveChatRecord({ ...baseInput, changedCharacters: chars, expectedReset: resetRevision })
          : await selected.saveDraft({ ...baseInput, ...(session ? { windowId } : {}), expectedReset: resetRevision })
      if (historyCommit) historyCommit.value = saved.value
      revisions.set(identity, saved.revision)
      const confirmed = structuredClone(saved)
      query.confirmed.set(identity, confirmed)
      if (values.get(identity) === optimistic) {
        values.set(identity, confirmed)
      }
      failure = null
    } catch (error) {
      if (values.get(identity) === optimistic) {
        query.rollback(identity)
        dispatchStorageChange(key)
      }
      publishError(error)
      throw error
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1)
    }
  })
  pending = run.catch(() => {})
  latestWrites.set(identity, run)
  return makeWriteHandle(key, run)
}

export async function activateProfileStorage(next: ProfilePort, id: string): Promise<void> {
  await installProfilePort(next, id)
  connectionBlocked = false
  query.notifySubscribers()
}

export function refreshProfileStorage(domains: readonly ProfileDomain[] = ['settings', 'chat', 'draft']): Promise<void> {
  const current = refreshTail.catch(() => {}).then(() => readProfileStorage(domains))
  refreshTail = current
  return current
}

async function readProfileStorage(domains: readonly ProfileDomain[]): Promise<void> {
  if (!port) return
  await flushProfileWrites()
  const current = generation
  const writes = writeVersion
  const known = snapshotVersions
  const projection = chatProjection
  const epoch = port.cacheEpoch?.() ?? ''
  const sameEpoch = epoch === cacheEpoch
  if (!sameEpoch) domains = ['settings', 'chat', 'draft']
  const unchanged = (domain: ProfileDomain): ProfileSnapshot => ({
    records: [], revision: 0, resetRevision, version: known[domain], unchanged: true,
  })
  const [settings, chat, drafts] = await Promise.all([
    domains.includes('settings') ? port.readSettings(known.settings) : unchanged('settings'),
    domains.includes('chat') ? port.readChat(known.chat, undefined, projection) : unchanged('chat'),
    domains.includes('draft') ? port.readDrafts(windowId, known.draft) : unchanged('draft'),
  ])
  if (current !== generation || epoch !== (port.cacheEpoch?.() ?? '')) throw new Error(tPlatformCore('psSourceChangedRead'))
  if (writes !== writeVersion || known !== snapshotVersions || inFlightCount > 0) return readProfileStorage(domains)
  if (settings.resetRevision !== chat.resetRevision || drafts.resetRevision !== chat.resetRevision) {
    throw new Error(tPlatformCore('psChatClearedDuringSync'))
  }
  if (settings.unchanged && chat.unchanged && drafts.unchanged) return

  const staleArchive = chat.archiveVersion !== undefined
    && chat.archiveVersion !== (values.get(ARCHIVE_IDENTITY)?.version ?? archiveVersion)
  if (chat.resetRevision !== resetRevision || staleArchive) {
    values.delete(ARCHIVE_IDENTITY)
    query.confirmed.delete(ARCHIVE_IDENTITY)
    revisions.delete(ARCHIVE_IDENTITY)
    archiveLoaded = false
  }
  if (chat.archiveVersion !== undefined) archiveVersion = chat.archiveVersion

  const snapshots = { settings, chat, draft: drafts }
  const changedDomain = (record: ProfileRecord) => {
    const domain = profileDomainForKey(record.key)
    if (record.key === 'aics_chat_archive_v1'
      || (projection === 'bootstrap' && ['aics_chat_v1', 'aics_retired_companion_chat_v1'].includes(record.key))) {
      return false
    }
    return domain !== null && !snapshots[domain].unchanged
  }

  const before = new Map(values)
  for (const [identity, record] of values) {
    if (changedDomain(record)) {
      values.delete(identity)
      query.confirmed.delete(identity)
      revisions.delete(identity)
    }
  }
  if (!settings.unchanged) take(settings)
  if (!chat.unchanged) take(chat)
  if (!drafts.unchanged) {
    for (const record of drafts.records) {
      const id = cacheKey(record.key, isSessionDraftKey(record.key))
      query.setConfirmed(id, record)
      revisions.set(id, record.revision)
    }
  }
  resetRevision = chat.resetRevision
  if (projection === 'history' && domains.includes('chat')) historyLoaded = true

  const changed = new Map<string, string>()
  for (const [identity, record] of values) {
    if (!changedDomain(record)) continue
    revisions.set(identity, record.revision)
    const previous = before.get(identity)
    if (sameEpoch && previous && sameProfileRevision(previous, record)) {
      query.setConfirmed(identity, previous)
    } else {
      changed.set(identity, record.key)
    }
  }
  for (const [identity, record] of before) {
    if (changedDomain(record) && !values.has(identity)) changed.set(identity, record.key)
  }
  cacheEpoch = epoch
  snapshotVersions = { settings: settings.version, chat: chat.version, draft: drafts.version }
  if (staleArchive) changed.set(ARCHIVE_IDENTITY, 'aics_chat_archive_v1')
  query.notify(changed.keys())
  for (const key of new Set(changed.values())) dispatchStorageChange(key)
}

export async function ensureProfileChatHistory(): Promise<void> {
  if (!port || historyLoaded) return
  if (historyFlight) return historyFlight
  chatProjection = 'history'
  snapshotVersions = { ...snapshotVersions, chat: undefined }
  const current = generation
  const loading = refreshProfileStorage(['chat']).then(() => {
    if (current !== generation || !historyLoaded) throw new Error(tPlatformCore('psChatChangedLoad'))
  }).finally(() => { if (historyFlight === loading) historyFlight = undefined })
  historyFlight = loading
  return loading
}

function writeBrowserProfile(key: string, value: string | null, session: boolean) {
  assertProfileWritable()
  const storage = session ? globalThis.sessionStorage : globalThis.localStorage
  if (value === null) storage.removeItem(key)
  else storage.setItem(key, value)
  query.notify([cacheKey(key, session)])
}

function createStorage(session: boolean): Storage {
  const native = () => (session ? globalThis.sessionStorage : globalThis.localStorage)
  const currentKeys = () => [
    ...new Set([
      ...Array.from({ length: native().length }, (_, index) => native().key(index)!)
        .filter(key => key && !profileDomainForKey(key)),
      ...[...values.keys()]
        .filter(key => key.startsWith(session ? 'session:' : 'local:'))
        .map(key => key.slice(session ? 8 : 6)),
    ]),
  ]
  return {
    get length() { return port ? currentKeys().length : native().length },
    key(index) { return port ? currentKeys()[index] ?? null : native().key(index) },
    getItem(key) {
      if (!port && connectionBlocked && !session && isProfileSelectionKey(key)) return null
      if (!port || !profileDomainForKey(key)) return native().getItem(key)
      if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
      return query.text(cacheKey(key, session))
    },
    setItem(key, value) {
      const domain = profileDomainForKey(key)
      if (!port || !domain) { writeBrowserProfile(key, String(value), session); return }
      void saveToPort(domain, key, String(value), session).catch(() => {})
    },
    removeItem(key) {
      const domain = profileDomainForKey(key)
      if (!port || !domain) { writeBrowserProfile(key, null, session); return }
      void saveToPort(domain, key, null, session).catch(() => {})
    },
    clear() {
      assertProfileWritable()
      if (port) throw new Error(tPlatformCore('psUseDomainClear'))
      native().clear()
      query.notifySubscribers()
    },
  }
}

export const profileLocalStorage = createStorage(false)
export const profileDraftStorage = createStorage(true)

const virtualEvents = new WeakSet<StorageEvent>()
function dispatchStorageChange(key: string) {
  const event = new StorageEvent('storage', { key })
  virtualEvents.add(event)
  window.dispatchEvent(event)
}

export function subscribeProfileKey(key: string, changed: () => void): () => void {
  const unsubscribe = query.subscribe(cacheKey(key, false), changed)
  const listener = (event: StorageEvent) => {
    if (!port && !virtualEvents.has(event) && (event.key === key || event.key === null)) changed()
  }
  window.addEventListener('storage', listener)
  return () => { unsubscribe(); window.removeEventListener('storage', listener) }
}

export function readProfileJson(key: string): unknown {
  if (!port || !profileDomainForKey(key)) return JSON.parse(globalThis.localStorage.getItem(key) || 'null')
  if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
  return query.json(cacheKey(key, false))
}

function writeProfileValue(key: string, value: string | null, session = false): ProfileWritePromise {
  const domain = profileDomainForKey(key)
  if (port && domain) return saveToPort(domain, key, value, session)
  writeBrowserProfile(key, value, session)
  return makeWriteHandle(key, Promise.resolve(), true)
}

export const writeProfileLocal = (key: string, value: string | null) => writeProfileValue(key, value)
export const writeProfileDraft = (key: string, value: string | null) => writeProfileValue(key, value, true)

export function writeProfileChatHistory(
  value: string,
  characters?: readonly string[],
  commit?: { value: unknown },
): ProfileWritePromise {
  if (port) return saveToPort('chat', 'aics_chat_v1', value, false, characters, commit)
  const handle = writeProfileLocal('aics_chat_v1', value)
  if (commit) commit.value = value
  return handle
}

export async function confirmProfileKeys(keys: readonly string[], session = false): Promise<void> {
  await Promise.all(keys.map(key => latestWrites.get(cacheKey(key, session))))
}

export async function readProfileChatArchive(): Promise<unknown> {
  if (!port) throw new Error('Profile runtime is not active')
  await flushProfileWrites()
  const cached = values.get(ARCHIVE_IDENTITY)
  const known = cached?.version ?? (archiveLoaded ? archiveVersion : undefined)
  const snapshot = await port.readChatArchive(known)
  const record = snapshot.unchanged
    ? cached
    : snapshot.records.find(item => item.key === 'aics_chat_archive_v1')
  if (!snapshot.unchanged) {
    if (record) {
      query.setConfirmed(ARCHIVE_IDENTITY, structuredClone(record))
      revisions.set(ARCHIVE_IDENTITY, record.revision)
    } else {
      values.delete(ARCHIVE_IDENTITY)
      query.confirmed.delete(ARCHIVE_IDENTITY)
      revisions.delete(ARCHIVE_IDENTITY)
    }
  }
  archiveLoaded = true
  archiveVersion = snapshot.version
  const value = record?.value ?? null
  return typeof value === 'string'
    ? JSON.parse(value) as unknown
    : snapshot.unchanged ? structuredClone(value) : value
}

export async function writeProfileChatArchive(value: unknown): Promise<void> {
  if (!port) throw new Error('Profile runtime is not active')
  if (!archiveLoaded) await readProfileChatArchive()
  await saveToPort('chat', 'aics_chat_archive_v1', value, false)
}

export async function resetProfileChat(): Promise<void> {
  if (!port) throw new Error('Profile runtime is not active')
  assertProfileWritable()
  await flushProfileWrites()
  const snapshot = await port.resetChat({ operationId: crypto.randomUUID(), expectedReset: resetRevision })
  writeVersion++
  snapshotVersions = { ...snapshotVersions, chat: undefined, draft: undefined }
  const removed: string[] = []
  for (const [identity, record] of [...values]) {
    if (profileDomainForKey(record.key) === 'chat'
      || record.key.startsWith('aics_chat_draft_v1:')
      || record.key === 'aics_chat_story_summary_v1'
      || record.key === 'aics_chat_scene_state_v1') {
      values.delete(identity)
      query.confirmed.delete(identity)
      revisions.delete(identity)
      removed.push(identity)
    }
  }
  take(snapshot)
  historyLoaded = true
  archiveLoaded = true
  archiveVersion = values.get(ARCHIVE_IDENTITY)?.version
  query.notify([...removed, ...snapshot.records.map(record => cacheKey(record.key, false))])
}
