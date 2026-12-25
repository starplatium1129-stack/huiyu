import { VIDEO_CONTEXT_KEY, VIDEO_SHOTS_DRAFT_KEY, VIDEO_SHOTS_CONTEXT_KEY } from '@/utils/storageKeys'
import { tStorageRuntime } from '@/i18n/storageRuntime'
import { ref } from 'vue'
import { profileDraftStorage, writeProfileDraft, flushProfileWrites, confirmProfileKeys, hasPendingProfileWrites } from '@/platform/web/profileStorage'
import { decodeVideoDraft } from './videoDraftCodec'
import { getDesktopRuntime } from '@/platform/desktop/runtime'
import { sameTempResultOwner, type TempResultOwner } from '@/utils/tempResult'

interface PendingVideoDraft {
  promise?: Promise<void>
  raw: string
}

/** A disconnect may keep the same logical workspace; the writer decides whether it can save. */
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
  const writeErrors = ref<Record<string, string>>({})
  const writes = new Map<string, PendingVideoDraft>()

  async function confirmWrite(key: string, entry: PendingVideoDraft, retry = false) {
    try {
      if (!entry.promise || retry) {
        if (issues.value[key]) throw new Error(issues.value[key])
        entry.promise = writeProfileDraft(key, entry.raw)
      }
      await entry.promise
      if (writes.get(key) === entry) {
        writes.delete(key)
        delete writeErrors.value[key]
      }
    } catch (error) {
      if (writes.get(key) === entry) {
        writeErrors.value[key] = error instanceof Error ? error.message : tStorageRuntime('vsDraftUnsaved')
      }
      throw error
    }
  }

  function read<T>(key: string, decode: (value: unknown) => T): T | null {
    let raw: string | null = null
    try {
      raw = profileDraftStorage.getItem(key)
      const value = raw === null ? null : decodeVideoDraft(raw, decode)
      delete issues.value[key]
      originals.delete(key)
      return value
    } catch (error) {
      if (raw !== null) originals.set(key, raw)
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

    const entry: PendingVideoDraft = { raw }
    try {
      entry.promise = writeProfileDraft(key, raw)
    } catch (error) {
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
    const keys = Object.keys(issues.value)
    await Promise.all(keys.map(async key => {
      await writeProfileDraft(key, null)
      delete issues.value[key]
      originals.delete(key)
    }))
  }

  function exportOriginals() {
    return new Blob([JSON.stringify({ format: 'huiyu-video-draft-recovery', records: Object.fromEntries(originals) }, null, 2)], { type: 'application/json' })
  }

  function exportUnsaved() {
    const records: Record<string, string> = {}
    for (const [key, entry] of writes) {
      if (key in writeErrors.value) records[key] = entry.raw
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
