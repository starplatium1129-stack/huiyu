/** AICGImageStore 的 TypeScript 替代：IndexedDB 图片 Blob 存储 */
import { withMigrationWrite, assertWebArtworkWritable } from './migrationBarrier.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'

export const studioStores = ['studioProjects', 'studioAssets', 'studioVersions', 'studioShots'] as const
export type StudioStore = typeof studioStores[number]
export const studioMediaPrefix = 'studio-media-'
// The next lexicographic prefix bounds all studio aliases in the shared image store.
const studioMediaEnd = 'studio-media.'

function createStudioStores(db: IDBDatabase) {
  for (const name of studioStores) {
    const store = db.createObjectStore(name, { keyPath: 'id' })
    if (name === 'studioVersions') store.createIndex('assetNumber', ['assetId', 'number'], { unique: true })
    if (name === 'studioShots') store.createIndex('projectPosition', ['projectId', 'position'], { unique: true })
  }
}

const DB_NAME = 'aics_image_store'
const DB_VERSION = 2
const STORE_NAME = 'images'

let dbPromise: Promise<IDBDatabase> | null = null

export interface StoredImageRecord {
  id: string
  blob: Blob
  name: string
  type: string
  size: number
  created_at: number
}

export interface ImageRecordInput {
  id: string
  blob: Blob
  name?: string
  type?: string
  created_at?: number
}

function blobName(blob: Blob): string {
  return 'name' in blob && typeof blob.name === 'string' ? blob.name : ''
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const idb = globalThis.indexedDB
    if (!idb) { reject(new Error(tPlatformCore('noIndexedDb'))); return }
    const req = idb.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = event => {
      if (!req.result.objectStoreNames.contains(STORE_NAME))
        req.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
      if (event.oldVersion < 2) createStudioStores(req.result)
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => { db.close(); dbPromise = null }
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error(tPlatformCore('imageDbOpenFailed')))
  }).catch(error => {
    dbPromise = null
    throw error
  })
  return dbPromise
}
export { openDb as openImageDatabase }

function createId(): string {
  if (globalThis.crypto?.randomUUID) return 'img_' + globalThis.crypto.randomUUID()
  return 'img_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2)
}

function tx<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => void): Promise<T | undefined> {
  if (mode === 'readwrite') assertWebArtworkWritable()
  const run = () => transact<T>(mode, action)
  return mode === 'readwrite' ? withMigrationWrite(run) : run()
}
function transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => void): Promise<T | undefined> {
  return openDb().then(db => new Promise((resolve, reject) => {
    let transaction: IDBTransaction
    try { transaction = db.transaction(STORE_NAME, mode) } catch (e) { reject(e); return }
    const store = transaction.objectStore(STORE_NAME)
    let result: IDBRequest | undefined
    try { action(store) } catch (e) { transaction.abort(); reject(e); return }
    transaction.oncomplete = () => resolve(result?.result as T | undefined)
    transaction.onerror   = () => reject(transaction.error ?? new Error(tPlatformCore('imageTxFailed')))
    transaction.onabort   = () => reject(transaction.error ?? new Error(tPlatformCore('imageTxAborted')))
  }))
}

export async function imgPut(file: Blob): Promise<string> {
  if (!(file instanceof Blob) || !file.size) throw new Error(tPlatformCore('imageFileEmpty'))
  const id = createId()
  await tx('readwrite', store => store.put({
    id,
    blob: file,
    name: blobName(file),
    type: file.type,
    size: file.size,
    created_at: Date.now(),
  } satisfies StoredImageRecord))
  return id
}

export async function imgPutRecord(record: ImageRecordInput, check?: () => void): Promise<string> {
  if (!record?.id?.trim()) throw new Error(tPlatformCore('imageMissingId'))
  if (record.id.trim().startsWith(studioMediaPrefix)) throw new Error(tPlatformCore('studioAssetManaged'))
  if (!(record.blob instanceof Blob) || !record.blob.size) throw new Error(tPlatformCore('imageRecordEmpty'))
  const n = { id: record.id.trim(), blob: record.blob, name: record.name ?? '', type: record.type ?? record.blob.type, size: record.blob.size, created_at: record.created_at ?? Date.now() }
  // A source-bound import may invalidate while the database/lock is opening.
  await tx('readwrite', store => { check?.(); store.put(n) })
  return n.id
}

export async function imgGetRecord(id: string): Promise<StoredImageRecord | null> {
  if (!id?.trim()) return null
  const db = await openDb()
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction
    try { transaction = db.transaction(STORE_NAME, 'readonly') } catch (e) { reject(e); return }
    const req = transaction.objectStore(STORE_NAME).get(id.trim())
    req.onsuccess = () => resolve(req.result?.blob instanceof Blob ? req.result as StoredImageRecord : null)
    req.onerror   = () => reject(req.error ?? new Error(tPlatformCore('imageReadFailed')))
  })
}

export async function imgGet(id: string): Promise<Blob | null> {
  return (await imgGetRecord(id))?.blob ?? null
}

export async function imgDeleteMany(ids: string[], check?: () => void): Promise<void> {
  const unique = [...new Set(ids.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()).filter(id => !id.startsWith(studioMediaPrefix)))]
  if (!unique.length) return
  await tx('readwrite', store => { check?.(); unique.forEach(id => store.delete(id)) })
}

export async function imgList(): Promise<StoredImageRecord[]> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction
    try { transaction = db.transaction(STORE_NAME, 'readonly') } catch (e) { reject(e); return }
    // Portable Web artwork exports predate creative projects. Keep large video/audio assets
    // out of those image-only flows. Workspace migration below explicitly includes every alias.
    const store = transaction.objectStore(STORE_NAME)
    const before = store.getAll(IDBKeyRange.upperBound(studioMediaPrefix,true))
    const after = store.getAll(IDBKeyRange.lowerBound(studioMediaEnd))
    transaction.oncomplete = () => resolve([...before.result,...after.result])
    transaction.onabort = () => reject(transaction.error ?? new Error(tPlatformCore('imageListFailed')))
  })
}

/** Includes temporary and trash media; migration must never infer the set from history. */
export async function imgPage(after?: string, limit = 20, includeStudio = false): Promise<{ entries: StoredImageRecord[]; nextCursor: string | null }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error(tPlatformCore('invalidImagePageSize'))
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const entries: StoredImageRecord[] = []
    const request = db.transaction(STORE_NAME).objectStore(STORE_NAME).openCursor(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true))
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve({ entries, nextCursor: null }); return }
      if (!includeStudio && String(cursor.key).startsWith(studioMediaPrefix)) { cursor.continue(studioMediaEnd); return }
      if (entries.length === limit) { resolve({ entries, nextCursor: entries.at(-1)!.id }); return }
      entries.push(cursor.value as StoredImageRecord); cursor.continue()
    }
  })
}

/** 只数记录数（不拉 Blob），供陪伴事件检测器等轻量轮询使用。 */
export async function imgCount(): Promise<number> {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction
    try { transaction = db.transaction(STORE_NAME, 'readonly') } catch (e) { reject(e); return }
    const store = transaction.objectStore(STORE_NAME)
    const total = store.count(), studio = store.count(IDBKeyRange.bound(studioMediaPrefix,studioMediaEnd,false,true))
    transaction.oncomplete = () => resolve(total.result - studio.result)
    transaction.onabort = () => reject(transaction.error ?? new Error(tPlatformCore('imageCountFailed')))
  })
}
