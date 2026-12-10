import { ref } from 'vue'
import { profileDraftStorage, writeProfileDraft, confirmProfileKeys, hasPendingProfileWrites, type ProfileWriteReceipt } from '@/platform/web/profileStorage'
import { decodeVideoDraft } from './videoDraftCodec'
import { getDesktopRuntime } from '@/platform/desktop/runtime'

interface PendingVideoDraft {
  receipt: ProfileWriteReceipt
  raw: string
  owner: string
}

function owner() {
  const bootstrap = getDesktopRuntime().bootstrap
  const workspace = bootstrap?.runtime?.workspace
  return JSON.stringify([location.origin, bootstrap?.sourceProfileId, workspace?.workspaceId, workspace?.principalId])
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
  async function confirmWrite(key: string, entry: PendingVideoDraft) {
    if (entry.owner !== owner()) throw new Error('草稿所属工作区已变化，请回到原工作区后重试')
    try {
      await entry.receipt.confirm()
      if (writes.get(key) === entry) { writes.delete(key); delete writeErrors.value[key] }
    } catch (error) {
      if (writes.get(key) === entry) writeErrors.value[key] = error instanceof Error ? error.message : '草稿尚未保存'
      throw error
    }
  }
  function read<T>(key: string, decode: (value: unknown) => T): T | null {
    let raw: string | null = null
    try {
      if (deletions.has(key)) throw new Error('清除回执尚未确认，请重试清除')
      raw = profileDraftStorage.getItem(key)
      const value = raw === null ? null : decodeVideoDraft(raw, decode)
      delete issues.value[key]; originals.delete(key); owners.delete(key)
      return value
    } catch (error) {
      if (raw !== null) { originals.set(key, raw); owners.set(key, owner()) }
      issues.value[key] = error instanceof Error ? error.message : '草稿读取失败'
      return null
    }
  }
  function write<T>(key: string, value: unknown, decode: (value: unknown) => T): T | null {
    if (issues.value[key]) return null
    try {
      const snapshot = decode(value)
      const raw = JSON.stringify(Array.isArray(snapshot) ? snapshot : { ...snapshot, _videoDraftVersion: 1 })
      const saved = { receipt: writeProfileDraft(key, raw), raw, owner: owner() }
      writes.set(key, saved)
      void confirmWrite(key, saved).catch(() => { /* Reported separately from malformed records. */ })
      return snapshot
    } catch { return null }
  }
  async function discard() {
    // Only explicitly selected damaged records are removed. Keep original bytes
    // in memory until the deletion acknowledgement arrives.
    const keys = Object.keys(issues.value)
    for (const key of keys) {
      if (!originals.has(key) || owners.get(key) !== owner()) throw new Error('无法确认原草稿所属工作区，请重新读取')
      if (!deletions.has(key) && profileDraftStorage.getItem(key) !== originals.get(key)) throw new Error('草稿已变化，请重新读取后再决定')
    }
    for (const key of keys) {
      if (deletions.has(key)) continue
      deletions.set(key, writeProfileDraft(key, null))
    }
    await Promise.all(keys.map(key => deletions.get(key)!.confirm()))
    for (const key of keys) {
      if (owners.get(key) !== owner()) throw new Error('工作区已变化，请回到原工作区确认清除')
      delete issues.value[key]; originals.delete(key); owners.delete(key); deletions.delete(key)
    }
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
    if (!Object.keys(records).length) throw new Error('当前工作区没有可导出的待保存草稿')
    return new Blob([JSON.stringify({ format: 'huiyu-video-draft-recovery', records }, null, 2)], { type: 'application/json' })
  }
  async function retryFailedWrites() {
    const failed = [...writes].filter(([key]) => key in writeErrors.value)
    await Promise.all(failed.map(([key, entry]) => confirmWrite(key, entry)))
  }
  async function confirm(keys: readonly string[] = [...writes.keys()]) {
    await Promise.all(keys.map(key => {
      const entry = writes.get(key)
      return entry ? confirmWrite(key, entry) : confirmProfileKeys([key], true)
    }))
  }
  return { issues, writeErrors, read, write, confirm, discard, exportOriginals, exportUnsaved, retryFailedWrites }
}
