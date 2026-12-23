import { VIDEO_CONTEXT_KEY, VIDEO_DRAFT_KEY, VIDEO_SHOTS_DRAFT_KEY, VIDEO_SHOTS_CONTEXT_KEY } from '@/utils/storageKeys'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { ref } from 'vue'
import { profileDraftStorage, writeProfileDraft, flushProfileWrites, confirmProfileKeys, hasPendingProfileWrites, type ProfileWriteReceipt } from '@/platform/web/profileStorage'
import { decodeVideoDraft } from './videoDraftCodec'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { isDefinitiveProfileWriteRejection } from '@/platform/desktop/profileQueryCache'
import { sameTempResultOwner, type TempResultOwner } from '@/utils/tempResult'

interface PendingVideoDraft {
  receipt?: ProfileWriteReceipt
  raw: string
  owner: string
}

function owner() {
  const bootstrap = getDesktopRuntime().bootstrap
  const workspace = bootstrap?.runtime?.workspace
  return JSON.stringify([location.origin, bootstrap?.sourceProfileId, workspace?.workspaceId, workspace?.principalId])
}

/** A disconnect may keep the same logical workspace; the outbox decides whether it can save. */
export function ownsVideoDraft(source: TempResultOwner) {
  if (sameTempResultOwner(source)) return true
  const workspace = getDesktopRuntime().bootstrap?.runtime?.workspace
  return source.kind === 'workspace' && workspace?.workspaceId === source.workspaceId
    && workspace.principalId === source.principalId
}

/** Admit a pending debounce before a native/profile close can discard it. */
export function registerVideoDraftCloseGuard(pending: () => boolean, persist: () => boolean) {
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!pending()) return
    // Browser session storage can finish synchronously. A desktop profile
    // receipt may still be queued after the application-level guard ran.
    if (persist() && !hasPendingProfileWrites()) return
    event.preventDefault()
    event.returnValue = ''
  }
  window.addEventListener('beforeunload', beforeUnload)
  return () => window.removeEventListener('beforeunload', beforeUnload)
}

export function createVideoDraftStorage() {
  const issues = ref<Record<string, string>>({})
  const originals = new Map<string, string>()
  const owners = new Map<string, string>()
  const deletions = new Map<string, ProfileWriteReceipt>()
  const writeErrors = ref<Record<string, string>>({})
  const writes = new Map<string, PendingVideoDraft>()
  // Only an explicit editor retry can replace a retired operation. Handoffs and
  // uncertain deliveries must keep their original receipt and operation identity.
  const editorBase = new Map<string, string | null>()
  const isEditor = (key: string) => key === VIDEO_DRAFT_KEY || key === VIDEO_SHOTS_DRAFT_KEY
  async function confirmWrite(key: string, entry: PendingVideoDraft, retry = false) {
    try {
      if (entry.owner !== owner()) throw new Error(tStorageRuntime('vsWorkspaceChanged'))
      if (!entry.receipt || (retry && isEditor(key) && isDefinitiveProfileWriteRejection(entry.receipt.error))) {
        if (issues.value[key]) throw new Error(issues.value[key])
        if (entry.receipt && editorBase.get(key) !== profileDraftStorage.getItem(key)) {
          throw new Error(tStorageRuntime('vsDraftChangedExport'))
        }
        entry.receipt = writeProfileDraft(key, entry.raw)
      }
      await entry.receipt.confirm()
      if (isEditor(key)) editorBase.set(key, entry.raw)
      if (writes.get(key) === entry) { writes.delete(key); delete writeErrors.value[key] }
    } catch (error) {
      if (writes.get(key) === entry) writeErrors.value[key] = error instanceof Error ? error.message : tStorageRuntime('vsDraftUnsaved')
      throw error
    }
  }
  function pendingDeletion(key: string) {
    const receipt = deletions.get(key)
    if (!isDefinitiveProfileWriteRejection(receipt?.error)) return receipt
    // A rejected clear did not run. Re-read or compare the original bytes again
    // before the user can approve another clear.
    deletions.delete(key)
    return undefined
  }
  function read<T>(key: string, decode: (value: unknown) => T): T | null {
    let raw: string | null = null
    try {
      const deletion = pendingDeletion(key)
      if (deletion && deletion.state !== 'confirmed') throw new Error(tStorageRuntime('vsClearUnconfirmed'))
      if (deletion) deletions.delete(key)
      raw = profileDraftStorage.getItem(key)
      const value = raw === null ? null : decodeVideoDraft(raw, decode)
      if (isEditor(key)) editorBase.set(key, raw)
      delete issues.value[key]; originals.delete(key); owners.delete(key)
      return value
    } catch (error) {
      if (raw !== null) { originals.set(key, raw); owners.set(key, owner()) }
      issues.value[key] = error instanceof Error ? error.message : tStorageRuntime('vsReadFailed')
      return null
    }
  }
  function write<T>(key: string, value: unknown, decode: (value: unknown) => T, retainEditorSnapshot?: (snapshot: T) => void): T | null {
    if (issues.value[key]) return null
    let snapshot: T, raw: string
    try {
      snapshot = decode(value)
      raw = JSON.stringify(Array.isArray(snapshot) ? snapshot : { ...snapshot, _videoDraftVersion: 1 })
    } catch { return null }

    const entry: PendingVideoDraft = { raw, owner: owner() }
    try { entry.receipt = writeProfileDraft(key, raw) }
    catch (error) {
      // Editable drafts may already have changed before admission failed
      // (e.g. session storage quota). Keep those bytes, not failed handoffs.
      if (retainEditorSnapshot) {
        writes.set(key, entry)
        writeErrors.value[key] = error instanceof Error ? error.message : tStorageRuntime('vsDraftUnsaved')
        retainEditorSnapshot(snapshot)
      }
      return null
    }
    writes.set(key, entry)
    void confirmWrite(key, entry).catch(() => { /* Reported separately from malformed records. */ })
    return snapshot
  }
  async function discard() {
    // Only explicitly selected damaged records are removed. Keep original bytes
    // in memory until the deletion acknowledgement arrives.
    const keys = Object.keys(issues.value)
    for (const key of keys) {
      if (!originals.has(key) || owners.get(key) !== owner()) throw new Error(tStorageRuntime('vsOwnerUnknown'))
      if (!pendingDeletion(key) && profileDraftStorage.getItem(key) !== originals.get(key)) throw new Error(tStorageRuntime('vsDraftChangedRecheck'))
    }
    await Promise.all(keys.map(async key => {
      const receipt = deletions.get(key) ?? writeProfileDraft(key, null)
      deletions.set(key, receipt)
      await receipt.confirm()
      if (deletions.get(key) !== receipt) return
      if (owners.get(key) !== owner()) throw new Error(tStorageRuntime('vsWorkspaceChangedClear'))
      if (isEditor(key)) editorBase.set(key, null)
      delete issues.value[key]; originals.delete(key); owners.delete(key); deletions.delete(key)
    }))
  }
  function exportOriginals() {
    return new Blob([JSON.stringify({ format: 'huiyu-video-draft-recovery', records: Object.fromEntries(originals) }, null, 2)], { type: 'application/json' })
  }
  function exportUnsaved() {
    const records: Record<string, string> = {}
    const source = owner()
    for (const [key, entry] of writes) {
      if (key in writeErrors.value && entry.owner === source) records[key] = entry.raw
    }
    if (!Object.keys(records).length) throw new Error(tStorageRuntime('vsNoDraftToExport'))
    return new Blob([JSON.stringify({ format: 'huiyu-video-draft-recovery', records }, null, 2)], { type: 'application/json' })
  }
  async function retryFailedWrites() {
    const failed = [...writes].filter(([key]) => key in writeErrors.value)
    await Promise.all(failed.map(([key, entry]) => confirmWrite(key, entry, true)))
  }
  async function confirm(keys: readonly string[] = [...writes.keys()]) {
    await Promise.all(keys.map(key => {
      const entry = writes.get(key)
      return entry ? confirmWrite(key, entry) : confirmProfileKeys([key], true)
    }))
  }
  return { issues, writeErrors, read, write, confirm, discard, exportOriginals, exportUnsaved, retryFailedWrites }
}

export function readVideoTaskHistory<T>(key: string, validate: (value: unknown) => value is T): { record: T | null; issue: string } {
  try {
    const raw = profileDraftStorage.getItem(key)
    if (!raw) return { record: null, issue: '' }
    const parsed: unknown = JSON.parse(raw)
    if (!validate(parsed)) throw new Error('invalid')
    return { record: parsed, issue: '' }
  } catch { return { record: null, issue: tStorageRuntime('vsLegacyIdUnreadable') } }
}

export function removeVideoTaskHistory(key: string): void {
  try { profileDraftStorage.removeItem(key) } catch { /* 忽略 */ }
}

export const clearImageHandoff = () => writeProfileDraft(VIDEO_CONTEXT_KEY, null)
export const confirmShotDraft = () => confirmProfileKeys([VIDEO_SHOTS_DRAFT_KEY], true)
export const flushVideoWrites = () => flushProfileWrites()
export const confirmShotHandoff = () => confirmProfileKeys([VIDEO_SHOTS_CONTEXT_KEY], true)
