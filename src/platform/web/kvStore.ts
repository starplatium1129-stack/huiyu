/** AICKVStore 的 TypeScript 替代：IndexedDB KV + 作品逐条存储（kv / artworks） */
import { tPlatformCore } from '../../i18n/platformCore.ts'
import { ARTWORK_HISTORY_KV_KEY, ARTWORK_HISTORY_MIGRATED_KEY } from '../../utils/storageKeys.ts'

const DB_NAME = 'aics_kv_store'
const DB_VERSION = 2
const STORE_NAME = 'kv'
export const ARTWORKS_STORE_NAME = 'artworks'

export interface StoredArtworkRow {
  _key: string
  _order: number
  _ts: number
  _updatedAt: number
  _project: string
  _imageId: string
  record: unknown
}

let dbPromise: Promise<IDBDatabase> | null = null
let cachedDb: IDBDatabase | null = null

export function isIndexedDbAvailable(): boolean {
  return Boolean(globalThis.indexedDB)
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error(tPlatformCore('noIndexedDb'))); return }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(ARTWORKS_STORE_NAME)) {
        const store = db.createObjectStore(ARTWORKS_STORE_NAME, { keyPath: '_key' })
        store.createIndex('by_timestamp', '_ts', { unique: false })
        store.createIndex('by_updatedAt', '_updatedAt', { unique: false })
        store.createIndex('by_project', '_project', { unique: false })
        store.createIndex('by_image_id', '_imageId', { unique: false })
        store.createIndex('by_order', '_order', { unique: false })
      }
    }
    req.onsuccess = () => {
      const db = req.result
      cachedDb = db
      db.onversionchange = () => { db.close(); dbPromise = null; cachedDb = null }
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error(tPlatformCore('kvDbOpenFailed')))
  }).catch(error => {
    dbPromise = null
    cachedDb = null
    throw error
  })
  return dbPromise
}

function artworkKeyId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** Build an indexed wrapper row while keeping `record` verbatim (zero unknown-field loss). */
export function artworkRowFromRecord(raw: unknown, key: string, order: number): StoredArtworkRow {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
  let ts = 0
  if (obj) {
    const rawTs = obj.timestamp
    const parsed = typeof rawTs === 'number'
      ? rawTs
      : typeof rawTs === 'string'
        ? new Date(rawTs).getTime()
        : Number.NaN
    if (Number.isFinite(parsed)) ts = parsed
    else {
      const fromId = Number(obj.id)
      if (Number.isFinite(fromId)) ts = fromId
    }
  }
  let updatedAt = 0
  if (obj) {
    const rawUpd = obj.updatedAt
    const parsed = typeof rawUpd === 'number' ? rawUpd : typeof rawUpd === 'string' ? Number(rawUpd) : Number.NaN
    if (Number.isFinite(parsed)) updatedAt = parsed
  }
  const project = obj && (typeof obj.project === 'string' || typeof obj.project === 'number')
    ? String(obj.project).trim()
    : ''
  const imageId = obj && typeof obj.image_id === 'string' ? obj.image_id.trim() : ''
  return { _key: key, _order: order, _ts: ts, _updatedAt: updatedAt, _project: project, _imageId: imageId, record: raw }
}

/** Allocate unique `_key` values for a sequence of records without dropping legacy duplicates or untyped rows. */
export function allocateArtworkRows(
  records: readonly unknown[],
  startOrder = 0,
  existingKeys?: ReadonlySet<string>,
): StoredArtworkRow[] {
  const used = new Set<string>(existingKeys)
  const rows: StoredArtworkRow[] = []
  for (let i = 0; i < records.length; i++) {
    const item = records[i]
    const obj = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const base = artworkKeyId(obj?.id)
    let key: string
    if (base) {
      if (!used.has(base)) {
        key = base
      } else {
        let suffix = 1
        while (used.has(`${base}::dup::${suffix}`)) suffix++
        key = `${base}::dup::${suffix}`
      }
    } else {
      key = `__legacy__:${startOrder + i}`
      let suffix = 1
      while (used.has(key)) {
        key = `__legacy__:${startOrder + i}:${suffix}`
        suffix++
      }
    }
    used.add(key)
    rows.push(artworkRowFromRecord(item, key, startOrder + i))
  }
  return rows
}

export function artworkDupKeyRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound(`${id}::dup::`, `${id}::dup::\uffff`)
}

export function putKvSafe(store: IDBObjectStore, entry: { key: string; value: unknown }): void {
  try {
    store.put(entry)
  } catch {
    store.put(clonePlainValue(entry))
  }
}

export function putArtworkSafe(store: IDBObjectStore, row: StoredArtworkRow): void {
  try {
    store.put(row)
  } catch {
    store.put(clonePlainValue(row))
  }
}

export async function runKvArtworksTx<T>(
  mode: IDBTransactionMode,
  run: (
    stores: { tx: IDBTransaction; kv: IDBObjectStore; artworks: IDBObjectStore },
    done: (value: T) => void,
    fail: (error: unknown) => void,
  ) => void,
  check?: () => void,
): Promise<T> {
  const db = cachedDb ?? await openDb()
  check?.()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, ARTWORKS_STORE_NAME], mode)
    const kv = tx.objectStore(STORE_NAME)
    const artworks = tx.objectStore(ARTWORKS_STORE_NAME)
    let settled = false
    let result: T
    let failure: unknown = null
    let failed = false
    const done = (value: T) => { result = value }
    const fail = (error: unknown) => {
      if (failed) return
      failed = true
      failure = error
      try { tx.abort() } catch { /* Already aborting. */ }
      if (!settled) { settled = true; reject(error) }
    }
    tx.oncomplete = () => {
      if (!settled) { settled = true; resolve(result) }
    }
    tx.onerror = () => {
      if (!settled) { settled = true; reject(failed ? failure : tx.error ?? new Error(tPlatformCore('kvTxAborted'))) }
    }
    tx.onabort = () => {
      if (!settled) { settled = true; reject(failed ? failure : tx.error ?? new Error(tPlatformCore('kvTxAborted'))) }
    }
    try {
      run({ tx, kv, artworks }, done, fail)
    } catch (error) {
      fail(error)
    }
  })
}

function readLegacyLocalHistory(): unknown[] | null {
  try {
    const raw = globalThis.localStorage?.getItem(ARTWORK_HISTORY_KV_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length ? parsed : null
  } catch {
    return null
  }
}

/** Idempotent, atomic lazy migration from legacy `kv['aics_pb_history']` (or `localStorage`) to `artworks`. */
export async function ensureArtworksMigrated(): Promise<void> {
  const already = await kvGet<unknown>(ARTWORK_HISTORY_MIGRATED_KEY)
  if (already === true) return
  let removeLocalAfterCommit = false
  await runKvArtworksTx<void>('readwrite', ({ kv, artworks }, done, fail) => {
    const sentinelReq = kv.get(ARTWORK_HISTORY_MIGRATED_KEY)
    sentinelReq.onerror = () => fail(sentinelReq.error)
    sentinelReq.onsuccess = () => {
      if (sentinelReq.result?.value === true) {
        done(undefined)
        return
      }
      const legacyReq = kv.get(ARTWORK_HISTORY_KV_KEY)
      legacyReq.onerror = () => fail(legacyReq.error)
      legacyReq.onsuccess = () => {
        try {
          const legacyVal: unknown = legacyReq.result?.value ?? null
          if (legacyVal !== null && !Array.isArray(legacyVal)) {
            fail(new Error(tPlatformCore('kvTxAborted')))
            return
          }
          let source: unknown[] = []
          if (Array.isArray(legacyVal)) {
            source = legacyVal
          } else {
            const localLegacy = readLegacyLocalHistory()
            if (localLegacy) {
              source = localLegacy
              removeLocalAfterCommit = true
            }
          }
          const rows = allocateArtworkRows(source, 0)
          for (const row of rows) putArtworkSafe(artworks, row)
          kv.put({ key: ARTWORK_HISTORY_MIGRATED_KEY, value: true })
          kv.delete(ARTWORK_HISTORY_KV_KEY)
          done(undefined)
        } catch (error) {
          fail(error)
        }
      }
    }
  })
  if (removeLocalAfterCommit) {
    try { globalThis.localStorage?.removeItem(ARTWORK_HISTORY_KV_KEY) } catch { /* Private mode fallback. */ }
  }
}

export async function artworksGet(key: string): Promise<unknown | null> {
  const readOnce = () => runKvArtworksTx<{ migrated: boolean; record: unknown | null }>('readonly', ({ kv, artworks }, done, fail) => {
    let migrated = false
    let record: unknown | null = null
    let pending = 2
    const finishOne = () => { if (--pending === 0) done({ migrated, record }) }
    const sReq = kv.get(ARTWORK_HISTORY_MIGRATED_KEY)
    sReq.onerror = () => fail(sReq.error)
    sReq.onsuccess = () => { migrated = sReq.result?.value === true; finishOne() }
    const aReq = artworks.get(key)
    aReq.onerror = () => fail(aReq.error)
    aReq.onsuccess = () => { record = (aReq.result as StoredArtworkRow | undefined)?.record ?? null; finishOne() }
  })
  const first = await readOnce()
  if (first.migrated) return first.record
  await ensureArtworksMigrated()
  return (await readOnce()).record
}

export async function artworksGetMany(keys: readonly string[]): Promise<Map<string, unknown>> {
  const uniqueKeys = [...new Set(keys)]
  if (!uniqueKeys.length) return new Map()
  const readOnce = () => runKvArtworksTx<{ migrated: boolean; map: Map<string, unknown> }>('readonly', ({ kv, artworks }, done, fail) => {
    let migrated = false
    const map = new Map<string, unknown>()
    let pending = uniqueKeys.length + 1
    const finishOne = () => { if (--pending === 0) done({ migrated, map }) }
    const sReq = kv.get(ARTWORK_HISTORY_MIGRATED_KEY)
    sReq.onerror = () => fail(sReq.error)
    sReq.onsuccess = () => { migrated = sReq.result?.value === true; finishOne() }
    for (const key of uniqueKeys) {
      const req = artworks.get(key)
      req.onerror = () => fail(req.error)
      req.onsuccess = () => {
        const row = req.result as StoredArtworkRow | undefined
        if (row !== undefined) map.set(key, row.record)
        finishOne()
      }
    }
  })
  const first = await readOnce()
  if (first.migrated) return first.map
  await ensureArtworksMigrated()
  return (await readOnce()).map
}

export async function artworksGetAll(): Promise<unknown[]> {
  const readOnce = () => runKvArtworksTx<{ migrated: boolean; records: unknown[] }>('readonly', ({ kv, artworks }, done, fail) => {
    let migrated = false
    let records: unknown[] = []
    let pending = 2
    const finishOne = () => { if (--pending === 0) done({ migrated, records }) }
    const sReq = kv.get(ARTWORK_HISTORY_MIGRATED_KEY)
    sReq.onerror = () => fail(sReq.error)
    sReq.onsuccess = () => { migrated = sReq.result?.value === true; finishOne() }
    const aReq = artworks.index('by_order').getAll()
    aReq.onerror = () => fail(aReq.error)
    aReq.onsuccess = () => {
      const rows = (aReq.result as StoredArtworkRow[] | undefined) ?? []
      records = rows.map(row => row.record)
      finishOne()
    }
  })
  const first = await readOnce()
  if (first.migrated) return first.records
  await ensureArtworksMigrated()
  return (await readOnce()).records
}

export async function artworksGetRecent(
  limit: number,
  isValid: (record: unknown) => boolean,
): Promise<{ migrated: boolean; records: unknown[] }> {
  return runKvArtworksTx<{ migrated: boolean; records: unknown[] }>('readonly', ({ kv, artworks }, done, fail) => {
    const sReq = kv.get(ARTWORK_HISTORY_MIGRATED_KEY)
    sReq.onerror = () => fail(sReq.error)
    sReq.onsuccess = () => {
      if (sReq.result?.value !== true) {
        done({ migrated: false, records: [] })
        return
      }
      const records: unknown[] = []
      const cursorReq = artworks.index('by_timestamp').openCursor(null, 'prev')
      cursorReq.onerror = () => fail(cursorReq.error)
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor || records.length >= limit) {
          done({ migrated: true, records })
          return
        }
        const row = cursor.value as StoredArtworkRow | undefined
        if (row && isValid(row.record)) records.push(row.record)
        if (records.length >= limit) {
          done({ migrated: true, records })
          return
        }
        cursor.continue()
      }
    }
  })
}

/** Atomically replace all artwork rows + related KV entries (projects / archive) in one transaction. */
export async function replaceAllArtworksAndKv(
  records: readonly unknown[],
  kvEntries: Array<{ key: string; value: unknown }>,
  check?: () => void,
): Promise<void> {
  const snapshotRecords = clonePlainValue(records)
  const snapshotKv = clonePlainValue(kvEntries)
  const rows = allocateArtworkRows(snapshotRecords, 0)
  await runKvArtworksTx<void>('readwrite', ({ kv, artworks }, done, fail) => {
    const clearReq = artworks.clear()
    clearReq.onerror = () => fail(clearReq.error)
    clearReq.onsuccess = () => {
      try {
        for (const row of rows) putArtworkSafe(artworks, row)
        kv.put({ key: ARTWORK_HISTORY_MIGRATED_KEY, value: true })
        kv.delete(ARTWORK_HISTORY_KV_KEY)
        for (const entry of snapshotKv) putKvSafe(kv, entry)
        done(undefined)
      } catch (error) {
        fail(error)
      }
    }
  }, check)
}

export async function kvGet<T = unknown>(key: string): Promise<T | null> {
  // 不再走内存缓存：memCache 是标签页私有副本，跨标签页写入后另一页会
  // 一直读到旧值（历史/作品册"丢新记录"）。IndexedDB 单键读取是毫秒级，
  // 本项目数据量下直接查库没有可感知的性能代价。
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const req = tx.objectStore(STORE_NAME).get(key)
    req.onsuccess = () => {
      resolve((req.result?.value ?? null) as T | null)
    }
    req.onerror = () => reject(req.error)
  })
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  return kvSetMany([{ key, value }])
}

/** Commit related records together; optional source admission runs after opening
 * the database and before any write. Existing callers retain their own guards. */
export async function kvSetMany(entries: Array<{ key: string; value: unknown }>, check?: () => void): Promise<void> {
  return commitEntries(entries, check)
}
function clonePlainValue<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

async function commitEntries(entries: Array<{ key: string; value: unknown }>, check?: () => void): Promise<void> {
  // When the DB is already open, IDB store.put() synchronously structured-clones
  // each entry before returning — skip the redundant pre-clone unless Vue proxies throw.
  let db = cachedDb
  let snapshot = entries
  if (!db) {
    snapshot = clonePlainValue(entries)
    db = await openDb()
  }
  check?.()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error(tPlatformCore('kvTxAborted')))
    try {
      for (const entry of snapshot) {
        try {
          store.put(entry)
        } catch (putError) {
          if (snapshot === entries) {
            store.put(clonePlainValue(entry))
          } else {
            throw putError
          }
        }
      }
    } catch (error) { tx.abort(); reject(error) }
  })
}

/** Atomic read-modify-write, including browsers without Web Locks. The reducer is synchronous. */
export async function kvUpdate<T>(key: string, update: (current: unknown) => T): Promise<T> {
  return updateEntry(key, update)
}
async function updateEntry<T>(key: string, update: (current: unknown) => T): Promise<T> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    let result: T
    tx.oncomplete = () => resolve(result)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error(tPlatformCore('kvTxAborted')))
    const request = store.get(key)
    request.onsuccess = () => {
      try {
        result = update(request.result?.value ?? null)
        store.put({ key, value: clonePlainValue(result) })
      } catch (error) { tx.abort(); reject(error) }
    }
  })
}

/** 兼容旧版 AICKVStore.init() 调用 */
export const kvInit = openDb
