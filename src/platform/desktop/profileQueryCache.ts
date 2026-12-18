import type { ProfileRecord } from '../../../types/profile'

/** One cache for the SQLite read model, not another persistence layer. */
export function createProfileQueryCache() {
  const records = new Map<string, ProfileRecord>()
  const confirmed = new Map<string, ProfileRecord>()
  const listeners = new Map<string, Set<() => void>>()
  const queued = new Set<string>()
  const texts = new WeakMap<ProfileRecord, string>()
  const parsed = new WeakMap<ProfileRecord, unknown>()
  function setConfirmed(key: string, record: ProfileRecord) {
    confirmed.set(key, record)
    records.set(key, record)
  }
  function rollback(key: string) {
    const previous = confirmed.get(key)
    if (previous) records.set(key, previous)
    else records.delete(key)
    notify([key])
  }
  function text(key: string): string | null {
    const record = records.get(key)
    if (record?.value == null) return null
    if (typeof record.value === 'string') return record.value
    const existing = texts.get(record)
    if (existing !== undefined) return existing
    const value = JSON.stringify(record.value)
    texts.set(record, value)
    return value
  }
  function json(key: string): unknown {
    const record = records.get(key)
    if (record?.value == null) return null
    if (typeof record.value !== 'string') return record.value
    if (parsed.has(record)) return parsed.get(record)
    const value: unknown = JSON.parse(record.value)
    parsed.set(record, value)
    return value
  }
  function notify(keys: Iterable<string>) {
    const pending = queued.size > 0
    for (const key of keys) if (listeners.has(key)) queued.add(key)
    if (pending || !queued.size) return
    queueMicrotask(() => {
      const keys = [...queued]; queued.clear()
      for (const key of keys) for (const listener of listeners.get(key) ?? []) listener()
    })
  }
  function subscribe(key: string, listener: () => void) {
    const group = listeners.get(key) ?? new Set()
    group.add(listener); listeners.set(key, group)
    return () => {
      group.delete(listener)
      if (!group.size) listeners.delete(key)
    }
  }
  return { records, confirmed, setConfirmed, rollback, text, json, notify, notifySubscribers: () => notify(listeners.keys()), subscribe }
}

export function sameProfileRevision(previous: ProfileRecord | undefined, next: ProfileRecord | undefined) {
  return previous === next || !!previous && !!next && previous.revision === next.revision && previous.version === next.version
}

/** Unknown transport outcomes never roll back or change the operation ID. */
export function isDefinitiveProfileWriteRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error) || !('code' in error)) return false
  return error.status === 400 && (error.code === 'INVALID_COMMAND' || error.code === 'INVALID_REQUEST')
}
