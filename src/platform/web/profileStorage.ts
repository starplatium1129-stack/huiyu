import { isDesktopHost } from '../desktop/hostApi.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import type { ProfileDomain, ProfilePort, ProfileRecord, ProfileSnapshot } from '../../../types/profile'
import { createProfileWriteReceipt, type ProfileWriteReceipt } from './profileWriteReceipt.ts'
export type { ProfileWriteReceipt } from './profileWriteReceipt.ts'
import { createProfileQueryCache, isDefinitiveProfileWriteRejection, sameProfileRevision } from '../desktop/profileQueryCache.ts'
import { CHAT_LOREBOOKS_KEY, CHAT_PREFERENCES_KEY, CHAT_ROOM_BG_KEY, CHAT_RP_SETTINGS_KEY, CHAT_SCENE_STATE_KEY, CHAT_STORY_SUMMARY_KEY, DRAWING_ATMOSPHERE_BOOSTS_KEY, FEATURED_ARTISTS_KEY, STAGE_FRAMING_KEY, assertChatVersion, isProfileSelectionKey } from '../../utils/storageKeys.ts'
import { classifyMigrationKey } from './migrationClassification.ts'
const profileDomainForKey = (key: string): ProfileDomain | null => {
  const domain = classifyMigrationKey('local', key)
  return domain === 'settings' || domain === 'chat' || domain === 'draft' ? domain : null
}
import { assertMigrationWritable } from './migrationBarrier.ts'
import { assertMaintenanceWritable } from '../maintenanceParticipants.ts'

export type { ProfilePort } from '../../../types/profile'
let port: ProfilePort | null = null
let windowId = ''
let generation = 0
let cacheEpoch = ''
let writeVersion = 0
let refreshTail = Promise.resolve()
let resetRevision = ''
let historyLoaded = false, archiveLoaded = false
let archiveVersion: string | undefined
let historyFlight: Promise<void> | undefined
let chatProjection: 'bootstrap' | 'history' = 'bootstrap'
// Replace this object on every invalidation, even if the token was already
// absent: a partial archive read must supersede an in-flight full refresh.
let snapshotVersions: Partial<Record<ProfileDomain, string>> = {}
const query = createProfileQueryCache()
const values = query.records
const optimisticRecords = new WeakSet<ProfileRecord>()
const checkedChatVersions = new WeakMap<ProfileRecord, number>()
let pending = Promise.resolve()
let failure: unknown = null
const outbox: Array<{
  identity: string
  operation: import('./profileOperations').ProfileWriteOperation
  run: () => ReturnType<typeof import('./profileOperations').runProfileWrite>
  delivery: ReturnType<typeof createProfileWriteReceipt>
}> = []
const latestWrites = new Map<string, ProfileWriteReceipt>()
let draining = false
// A native renderer must never briefly admit browser writes during module startup.
let connectionBlocked = isDesktopHost()
let legacyImportIncomplete = false
const recovery = new Map<string, { key: string; value: unknown; reason: 'chat-reset' | 'queue-conflict' | 'write-rejected' }>()
// Only the exact rejected settings receipt may release its own recovery copy.
// Never discard an uncertain delivery, a newer edit or another domain's draft.
const rejectedSettings = new WeakMap<ProfileWriteReceipt, () => void>()
export function getRejectedSettingDiscard(receipt: ProfileWriteReceipt) {
  return rejectedSettings.get(receipt)
}
const queueConflictError = () => Object.assign(
  new Error(tPlatformCore('psQueueConflict')),
  { code: 'REVISION_CONFLICT' },
)
const cacheKey = (key: string, session: boolean) => `${session ? 'session' : 'local'}:${key}`

function take(snapshot: ProfileSnapshot, session = false) {
  for (const record of snapshot.records) query.setConfirmed(cacheKey(record.key, session), record)
  resetRevision = snapshot.resetRevision
}
/** Bootstrap hydrates small records before mounting; once selected, runtime failures
 * never select the old browser records as an alternate writable authority. */
async function installProfilePort(next: ProfilePort, id: string): Promise<void> {
  if (outbox.length) throw new Error(tPlatformCore('psUnconfirmedWrites'))
  const current = ++generation, epoch = next.cacheEpoch?.() ?? ''
  const [settings, chat, drafts] = await Promise.all([next.readSettings(), next.readChat(undefined, undefined, 'bootstrap'), next.readDrafts(id)])
  if (current !== generation || epoch !== (next.cacheEpoch?.() ?? '')) throw new Error(tPlatformCore('psProfileChanged'))
  if (settings.resetRevision !== chat.resetRevision || drafts.resetRevision !== chat.resetRevision) throw new Error(tPlatformCore('psChatClearedDuringSync'))
  values.clear(); query.confirmed.clear(); take(settings); take(chat)
  for (const record of drafts.records) query.setConfirmed(cacheKey(record.key, !record.key.startsWith('aics_chat_draft_v1:') && !record.key.startsWith('aics-model-draft-') && record.key !== 'aics_pb_last_draft'), record)
  resetRevision = chat.resetRevision
  historyLoaded = false; archiveLoaded = false; historyFlight = undefined; chatProjection = 'bootstrap'
  archiveVersion = chat.archiveVersion
  snapshotVersions = { settings: settings.version, chat: chat.version, draft: drafts.version }
  port = next; windowId = id; cacheEpoch = epoch; failure = null; latestWrites.clear()
}
export function profileRuntimeActive(): boolean { return port !== null }
/** Confirmed chat records are private clones. Cache only a successful check,
 * never serialized archives or checks of caller-owned optimistic values. */
export function assertProfileChatVersion(key: string, current: number): boolean {
  if (!port || profileDomainForKey(key) !== 'chat') return false
  if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
  const record = values.get(cacheKey(key, false))
  if (!record || checkedChatVersions.get(record) === current) return true
  assertChatVersion(query.json(cacheKey(key, false)), current)
  if (!optimisticRecords.has(record) || typeof record.value === 'string') checkedChatVersions.set(record, current)
  return true
}
export function setProfileConnectionBlocked(blocked: boolean): void {
  if (connectionBlocked === blocked) return
  connectionBlocked = blocked
  if (!port) query.notifySubscribers()
}
export function setProfileLegacyImportIncomplete(incomplete: boolean): void { legacyImportIncomplete = incomplete }
export function profileLegacyImportNotice(): string {
  return legacyImportIncomplete ? tPlatformCore('psLegacyIncomplete') : ''
}
export function hasPendingProfileWrites(): boolean { return outbox.length > 0 || draining }
export function profileWriteStatus(): { blocked: boolean; pending: boolean; error: string } {
  return { blocked: connectionBlocked, pending: hasPendingProfileWrites(), error: failure instanceof Error ? failure.message : failure ? tPlatformCore('psNotSaved') : '' }
}
export function profileRecoveryReason(): 'writeRejected' | 'queueConflict' | 'chatCleared' | null {
  if ([...recovery.values()].some(entry => entry.reason === 'write-rejected')) return 'writeRejected'
  if ([...recovery.values()].some(entry => entry.reason === 'queue-conflict')) return 'queueConflict'
  return recovery.size ? 'chatCleared' : null
}
export function profileRecoveryMessage(): string {
  const reason = profileRecoveryReason()
  if (reason === 'writeRejected') return tPlatformCore('psWriteRejected')
  if (reason === 'queueConflict') return tPlatformCore('psQueueConflictPartial')
  return reason ? tPlatformCore('psChatClearedOther') : ''
}
export function hasProfileRecoveryData(): boolean { return recovery.size > 0 }
export function exportProfileRecovery(): Blob { return new Blob([JSON.stringify({ format: 'huiyu-unsaved-profile', version: 1, records: [...recovery.values()] }, null, 2)], { type: 'application/json' }) }
function assertProfileWritable() {
  assertMaintenanceWritable()
  if (connectionBlocked) throw new Error(tPlatformCore('psConnBlockedPause'))
  assertMigrationWritable()
}
export async function flushProfileWrites(): Promise<void> {
  if (connectionBlocked && outbox.length) throw new Error(tPlatformCore('psConnBlockedKeep'))
  resumeWrites()
  await pending
  if (failure) throw failure
}
function resumeWrites() {
  if (failure && draining) { for (const entry of outbox) entry.delivery.block(failure); return }
  if (connectionBlocked) {
    const error = new Error(tPlatformCore('psConnBlockedKeep'))
    for (const entry of outbox) entry.delivery.block(error)
    return
  }
  if (!draining && outbox.length) { failure = null; outbox[0].delivery.queued(); drain() }
}
function publishError(error: unknown) {
  failure = error
  window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: tPlatformCore('psNotSavedReconnect') }))
}
function queueWrite(domain: ProfileDomain, key: string, value: unknown, session: boolean,
  changedCharacters?: readonly string[], historyCommit?: { value: unknown }): ProfileWriteReceipt {
  if (key === 'aics_chat_v1' && !historyLoaded || key === 'aics_chat_archive_v1' && !archiveLoaded) throw new Error(tPlatformCore('psChatUnloadedKeep'))
  changedCharacters = changedCharacters && [...changedCharacters]
  assertMaintenanceWritable()
  // Confirmed runtime authority can retain offline edits in memory. Unknown
  // startup authority still cannot write to the old browser source.
  assertMigrationWritable()
  const identity = cacheKey(key, session), selected = port!, epoch = generation
  // Even after a profile refresh, this page may still hold a stale queue in
  // its own editor. Only a new page can resume mutations after a conflict.
  if (recovery.get(identity)?.reason === 'queue-conflict') throw queueConflictError()
  const previous = values.get(identity)
  const queuedPredecessor = previous && optimisticRecords.has(previous)
  const mergedSetting = domain === 'settings' && (key === 'aics_scene_favorites' || key === 'aics_hidden_scenes'
    || key === FEATURED_ARTISTS_KEY || key === DRAWING_ATMOSPHERE_BOOSTS_KEY || key === CHAT_PREFERENCES_KEY
    || key === CHAT_STORY_SUMMARY_KEY || key === CHAT_LOREBOOKS_KEY || key === CHAT_RP_SETTINGS_KEY
    || key === CHAT_SCENE_STATE_KEY || key === CHAT_ROOM_BG_KEY || key === STAGE_FRAMING_KEY || key === 'atelier-desktop-appearance-v1')
  const optimistic = { key, value, revision: previous?.revision ?? 0 }
  optimisticRecords.add(optimistic)
  writeVersion++
  snapshotVersions = { ...snapshotVersions, [domain]: undefined }
  values.set(identity, optimistic)
  query.notify([identity])
  // Confirmed chat records are private snapshots; conflict merges only read
  // their baseline. Optimistic values can still be edited by their caller.
  const baseValue: unknown = domain === 'chat' && previous && !optimisticRecords.has(previous)
    ? previous.value ?? null : structuredClone(previous?.value ?? null)
  // Strings/null already have JSON value semantics and cannot share mutable state.
  const sendValue: unknown = typeof value === 'string' || value === null ? value : JSON.parse(JSON.stringify(value))
  const operation: import('./profileOperations').ProfileWriteOperation = {
    domain, key, session, operationId: crypto.randomUUID(), expectedReset: resetRevision,
    baseValue, sendValue, changedCharacters, previous, queuedPredecessor: Boolean(queuedPredecessor), mergedSetting,
  }
  const delivery = createProfileWriteReceipt(key, resumeWrites)
  latestWrites.set(identity, delivery.receipt)
  outbox.push({ identity, operation, delivery, run: async () => {
    const { runProfileWrite } = await import('./profileOperations')
    return runProfileWrite(operation, {
      port: selected, windowId,
      check: () => { if (epoch !== generation) throw new Error('Profile authority changed') },
      revision: () => revisions.get(identity) ?? null,
      saved: saved => {
        // A conflict may rebase the history onto a different branch or a clear.
        // Capture this operation's acknowledged body, never a later optimistic write.
        if (historyCommit) historyCommit.value = saved.value
        revisions.set(identity, saved.revision)
        // Successors retain this exact node. Publish the merged body along with
        // its revision before the queue advances, so their original delta is
        // rebased onto the committed predecessor rather than an old snapshot.
        if (mergedSetting || domain === 'chat') {
          Object.assign(optimistic, structuredClone(saved))
          checkedChatVersions.delete(optimistic)
        }
        const confirmed = structuredClone(saved)
        query.confirmed.set(identity, confirmed)
        if (values.get(identity) === optimistic) {
          values.set(identity, confirmed)
          if (mergedSetting || domain === 'chat') query.notify([identity])
        }
        if (recovery.get(identity)?.reason === 'write-rejected') recovery.delete(identity)
      },
      recovered: chat => {
        recovery.set(identity, { key, value, reason: 'chat-reset' })
        const removed: string[] = []
        for (const [entryId, record] of values) if (profileDomainForKey(record.key) === 'chat' || record.key.startsWith('aics_chat_draft_v1:')) {
          values.delete(entryId); query.confirmed.delete(entryId); revisions.delete(entryId); removed.push(entryId)
        }
        take(chat)
        historyLoaded = true; archiveLoaded = true; archiveVersion = values.get('local:aics_chat_archive_v1')?.version
        snapshotVersions = { ...snapshotVersions, chat: undefined, draft: undefined }
        for (const record of chat.records) revisions.set(cacheKey(record.key, false), record.revision)
        query.notify([...removed, ...values.keys()])
        dispatchStorageChange('aics_chat_v1')
        window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: '另一窗口已清空聊天，旧内容未重新写入；可导出本页未保存草稿。' }))
      },
    })
  } })
  drain()
  return delivery.receipt
}
function drain() {
  if (draining || failure || connectionBlocked) return
  draining = true
  pending = (async () => {
    try {
      while (outbox.length) {
        assertProfileWritable()
        const entry = outbox[0]
        let outcome: Awaited<ReturnType<typeof entry.run>>
        try { outcome = await entry.run() }
        catch (error) {
          if (!isDefinitiveProfileWriteRejection(error)) throw error
          const retired = outbox.filter(item => item.identity === entry.identity)
          for (let index = outbox.length - 1; index >= 0; index--) if (outbox[index].identity === entry.identity) outbox.splice(index, 1)
          const { operation: { key, sendValue }, delivery } = retired[retired.length - 1]
          const record = { key, value: sendValue, reason: 'write-rejected' as const }
          recovery.set(entry.identity, record)
          if (entry.operation.domain === 'settings') {
            const { identity } = entry
            rejectedSettings.set(delivery.receipt, () => {
              if (recovery.get(identity) === record) recovery.delete(identity)
            })
          }
          for (const item of retired) item.delivery.failed(error, true)
          latestWrites.delete(entry.identity)
          query.rollback(entry.identity)
          dispatchStorageChange(key)
          window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: profileRecoveryMessage() }))
          continue
        }
        outbox.shift()
        if (outcome === 'confirmed') entry.delivery.confirmed()
        else if (outcome === 'recovered') entry.delivery.failed(new Error(tPlatformCore('psChatClearedRecover')), true)
        else {
          // The server definitively rejected this queue revision. No queued
          // successor for this key may dispatch against the superseded body.
          // All are full snapshots, so preserve the latest intended body.
          const retired = [entry]
          for (let i = 0; i < outbox.length;) {
            if (outbox[i].identity === entry.identity) retired.push(...outbox.splice(i, 1))
            else i++
          }
          const { key, sendValue } = retired[retired.length - 1].operation
          recovery.set(entry.identity, { key, value: sendValue, reason: 'queue-conflict' })
          const error = queueConflictError()
          for (const discarded of retired) discarded.delivery.failed(error, true)
          window.dispatchEvent(new CustomEvent('huiyu:profile-write-error', { detail: error.message }))
        }
      }
    }
    catch (error) {
      outbox[0]?.delivery.failed(error)
      for (const entry of outbox) entry.delivery.block(error)
      publishError(error)
    }
    finally { draining = false }
  })()
}
const revisions = new Map<string, number>()
export async function activateProfileStorage(next: ProfilePort, id: string): Promise<void> {
  await installProfilePort(next, id)
  connectionBlocked = false
  revisions.clear()
  for (const [key, record] of values) revisions.set(key, record.revision)
  // An absent key must also retire a projection from a previous browser or workspace.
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
  const current = generation, writes = writeVersion, known = snapshotVersions, projection = chatProjection
  const epoch = port.cacheEpoch?.() ?? '', sameEpoch = epoch === cacheEpoch
  if (!sameEpoch) domains = ['settings', 'chat', 'draft']
  const unchanged = (domain: ProfileDomain): ProfileSnapshot => ({ records: [], revision: 0, resetRevision, version: known[domain], unchanged: true })
  const [settings, chat, drafts] = await Promise.all([
    domains.includes('settings') ? port.readSettings(known.settings) : unchanged('settings'),
    domains.includes('chat') ? port.readChat(known.chat, undefined, projection) : unchanged('chat'),
    domains.includes('draft') ? port.readDrafts(windowId, known.draft) : unchanged('draft'),
  ])
  if (current !== generation || epoch !== (port.cacheEpoch?.() ?? '')) throw new Error(tPlatformCore('psSourceChangedRead'))
  // Only an actual concurrent write invalidates this read. Catch up after that
  // write instead of discarding another consumer's history admission silently.
  if (writes !== writeVersion || known !== snapshotVersions || outbox.length) return readProfileStorage(domains)
  // Never pair pre-reset chat drafts with a newer chat reset fence. Explicit
  // reconciliation reads the whole snapshot without publishing partial data.
  if (settings.resetRevision !== chat.resetRevision || drafts.resetRevision !== chat.resetRevision) throw new Error(tPlatformCore('psChatClearedDuringSync'))
  if (settings.unchanged && chat.unchanged && drafts.unchanged) return
  const archiveIdentity = cacheKey('aics_chat_archive_v1',false)
  const staleArchive = chat.archiveVersion !== undefined && chat.archiveVersion !== (values.get(archiveIdentity)?.version ?? archiveVersion)
  if (chat.resetRevision !== resetRevision || staleArchive) {
    values.delete(archiveIdentity); query.confirmed.delete(archiveIdentity); revisions.delete(archiveIdentity); archiveLoaded = false
  }
  if (chat.archiveVersion !== undefined) archiveVersion = chat.archiveVersion
  const snapshots = { settings, chat, draft: drafts }
  const changedDomain = (record: ProfileRecord) => {
    const domain = profileDomainForKey(record.key)
    // Retain both the confirmed record and its CAS revision. This also skips
    // serializing the large archive again in the change-notification pass.
    if (record.key === 'aics_chat_archive_v1' || projection === 'bootstrap' && ['aics_chat_v1', 'aics_retired_companion_chat_v1'].includes(record.key)) return false
    return domain !== null && !snapshots[domain].unchanged
  }
  const before = new Map(values)
  for (const [identity, record] of values) if (changedDomain(record)) {
    values.delete(identity); query.confirmed.delete(identity); revisions.delete(identity)
  }
  if (!settings.unchanged) take(settings)
  if (!chat.unchanged) take(chat)
  for (const record of drafts.unchanged ? [] : drafts.records) {
    const session = !record.key.startsWith('aics_chat_draft_v1:') && !record.key.startsWith('aics-model-draft-') && record.key !== 'aics_pb_last_draft'
    query.setConfirmed(cacheKey(record.key, session), record)
  }
  // A reset between these three reads must not give old chat data a newer
  // reset fence. As before, the chat snapshot alone owns this token.
  resetRevision = chat.resetRevision
  if (projection === 'history' && domains.includes('chat')) historyLoaded = true
  const changed = new Map<string, string>()
  for (const [identity, record] of values) {
    if (!changedDomain(record)) continue
    revisions.set(identity, record.revision)
    const previous = before.get(identity)
    if (sameEpoch && previous && !optimisticRecords.has(previous) && sameProfileRevision(previous, record)) {
      query.setConfirmed(identity, previous)
    } else changed.set(identity, record.key)
  }
  for (const [identity, record] of before) {
    if (changedDomain(record) && !values.has(identity)) changed.set(identity, record.key)
  }
  // Listeners can synchronously queue writes; publish all CAS revisions and
  // versions first so their new invalidations are never overwritten.
  cacheEpoch = epoch
  snapshotVersions = { settings: settings.version, chat: chat.version, draft: drafts.version }
  if (staleArchive) changed.set(archiveIdentity, 'aics_chat_archive_v1')
  query.notify(changed.keys())
  for (const key of new Set(changed.values())) dispatchStorageChange(key)
}
/** Coalesce consumer admission; never expose an unloaded history as an empty one. */
export async function ensureProfileChatHistory(): Promise<void> {
  if (!port || historyLoaded) return
  if (historyFlight) return historyFlight
  chatProjection = 'history'; snapshotVersions = { ...snapshotVersions, chat: undefined }
  const current = generation
  const loading = refreshProfileStorage(['chat']).then(() => {
    if (current !== generation || !historyLoaded) throw new Error(tPlatformCore('psChatChangedLoad'))
  }).finally(() => { if (historyFlight === loading) historyFlight = undefined })
  historyFlight = loading
  return loading
}
// Native storage events reach other web tabs, never the document that made the
// change. Notify its subscribed projections too (including backup restore/undo).
function writeBrowserProfile(key: string, value: string | null, session: boolean) {
  assertProfileWritable()
  const storage = session ? globalThis.sessionStorage : globalThis.localStorage
  if (value === null) storage.removeItem(key)
  else storage.setItem(key, value)
  query.notify([cacheKey(key, session)])
}

function createStorage(session: boolean): Storage {
  const native = () => session ? globalThis.sessionStorage : globalThis.localStorage
  const currentKeys = () => [...new Set([...Array.from({ length: native().length }, (_, index) => native().key(index)!).filter(key => key && !profileDomainForKey(key)),
    ...[...values.keys()].filter(key => key.startsWith(session ? 'session:' : 'local:')).map(key => key.slice(session ? 8 : 6))])]
  return {
    get length() { return port ? currentKeys().length : native().length },
    key(index) { return port ? currentKeys()[index] ?? null : native().key(index) },
    getItem(key) {
      // During a cold desktop outage the old web source belongs only to the importer,
      // not to model routing or an on-screen preference. A confirmed legacy web host may read it.
      if (!port && connectionBlocked && !session && isProfileSelectionKey(key)) return null
      if (!port || !profileDomainForKey(key)) return native().getItem(key)
      if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
      return query.text(cacheKey(key, session))
    },
    setItem(key, value) {
      const domain = profileDomainForKey(key)
      if (!port || !domain) { writeBrowserProfile(key, String(value), session); return }
      queueWrite(domain, key, String(value), session)
    },
    removeItem(key) {
      const domain = profileDomainForKey(key)
      if (!port || !domain) { writeBrowserProfile(key, null, session); return }
      queueWrite(domain, key, null, session)
    },
    clear() { assertProfileWritable(); if (port) throw new Error(tPlatformCore('psUseDomainClear')); native().clear(); query.notifySubscribers() },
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

/** Consumers react per key without exposing runtime bodies on a window event.
 * Pure web still receives the native cross-tab storage notification. */
export function subscribeProfileKey(key: string, changed: () => void): () => void {
  const unsubscribe = query.subscribe(cacheKey(key, false), changed)
  const listener = (event: StorageEvent) => {
    if (!port && !virtualEvents.has(event) && (event.key === key || event.key === null)) changed()
  }
  window.addEventListener('storage', listener)
  return () => { unsubscribe(); window.removeEventListener('storage', listener) }
}

/** Read-only cache object. The desktop UI need not serialize/parse the entire
 * history to retrieve the current snapshot or notice its revision changed. */
export function readProfileJson(key: string): unknown {
  if (!port || !profileDomainForKey(key)) return JSON.parse(globalThis.localStorage.getItem(key) || 'null')
  if (key === 'aics_chat_v1' && !historyLoaded) throw new Error(tPlatformCore('psChatNotLoaded'))
  return query.json(cacheKey(key, false))
}

/** Explicit mutations for new consumers. Storage setters above remain optimistic compatibility reads/writes. */
function writeProfileValue(key: string, value: string | null, session = false): ProfileWriteReceipt {
  const domain = profileDomainForKey(key)
  if (port && domain) return queueWrite(domain, key, value, session)
  writeBrowserProfile(key, value, session)
  const delivery = createProfileWriteReceipt(key, () => {})
  delivery.confirmed()
  return delivery.receipt
}
export const writeProfileLocal = (key: string, value: string | null) => writeProfileValue(key, value)
export const writeProfileDraft = (key: string, value: string | null) => writeProfileValue(key, value, true)
/** The history snapshot carries unchanged characters from the original cached baseline. */
export function writeProfileChatHistory(value: string, characters?: readonly string[], commit?: { value: unknown }): ProfileWriteReceipt {
  if (port) return queueWrite('chat', 'aics_chat_v1', value, false, characters, commit)
  const receipt = writeProfileLocal('aics_chat_v1', value)
  if (commit) commit.value = value
  return receipt
}
/** Capture the current operations for these keys; preserve FIFO without waiting for unrelated successors. */
export async function confirmProfileKeys(keys: readonly string[], session = false): Promise<void> {
  await Promise.all(keys.map(key => latestWrites.get(cacheKey(key, session))?.confirm()))
}

function chatActions(): import('./profileOperations').ChatActions {
  if (!port) throw new Error('Profile runtime is not active')
  return {
    port, values, revisions, optimistic: optimisticRecords,
    state: () => ({ epoch: generation, writes: writeVersion, reset: resetRevision, pending: outbox.length > 0, archiveLoaded, archiveVersion }),
    flush: flushProfileWrites,
    ready: version => { archiveLoaded = true; archiveVersion = version },
    write: value => queueWrite('chat','aics_chat_archive_v1',value,false).confirm(),
    writable: assertProfileWritable,
    isChat: key => profileDomainForKey(key) === 'chat',
    reset: snapshot => {
      writeVersion++; snapshotVersions = { ...snapshotVersions, chat: undefined, draft: undefined }
      const removed: string[] = []
      for (const [identity, record] of query.confirmed)
        if (profileDomainForKey(record.key) === 'chat' || record.key.startsWith('aics_chat_draft_v1:')) {
          removed.push(identity); query.confirmed.delete(identity)
        }
      take(snapshot); historyLoaded = true; archiveLoaded = true; archiveVersion = values.get('local:aics_chat_archive_v1')?.version
      query.notify([...removed, ...snapshot.records.map(record => cacheKey(record.key, false))])
    },
  }
}
export async function readProfileChatArchive(): Promise<unknown> { return (await import('./profileOperations')).readArchive(chatActions()) }
export async function writeProfileChatArchive(value: unknown): Promise<void> { return (await import('./profileOperations')).writeArchive(chatActions(),value) }
export async function resetProfileChat(): Promise<void> { return (await import('./profileOperations')).resetChat(chatActions()) }
