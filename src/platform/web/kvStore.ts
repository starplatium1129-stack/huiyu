/** AICKVStore 的 TypeScript 替代：IndexedDB KV 存储（history / projects 等） */
import { tPlatformCore } from '../../i18n/platformCore.ts'

const DB_NAME = 'aics_kv_store'
const DB_VERSION = 1
const STORE_NAME = 'kv'

let dbPromise: Promise<IDBDatabase> | null = null
let cachedDb: IDBDatabase | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) { reject(new Error(tPlatformCore('noIndexedDb'))); return }
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME))
        req.result.createObjectStore(STORE_NAME, { keyPath: 'key' })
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
