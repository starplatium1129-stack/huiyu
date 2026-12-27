import { preferenceHistoryRows } from '../../application/artwork/preferenceHistory.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import { searchArtworkRecords } from '../../application/artwork/searchIndex.ts'
import {
  type ArtworkProjectRecord, artworkTimestamp, parseArtworkRecords,
} from '../../application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '../../types/artwork.ts'
import {
  thumbKey, ARTWORK_HISTORY_KV_KEY, ARTWORK_PROJECTS_KV_KEY, ARTWORK_TRASH_KV_KEY,
} from '../../utils/storageKeys.ts'
import { imgCount, imgGet, imgPut, type ImageRecordInput, type StoredImageRecord } from './imageStore.ts'
import {
  artworksGet, artworksGetAll, artworksGetRecent, ensureArtworksMigrated,
  isIndexedDbAvailable, kvInit,
} from './kvStore.ts'

export const ARTWORK_HISTORY_KEY = ARTWORK_HISTORY_KV_KEY
export const ARTWORK_PROJECTS_KEY = ARTWORK_PROJECTS_KV_KEY
export const ARTWORK_TRASH_KEY = ARTWORK_TRASH_KV_KEY

/** 软删条目保留天数；超期由懒清理（作品册挂载时）真删图片与缩略图。 */
export const ARTWORK_TRASH_RETENTION_DAYS = 30

export interface ArtworkKvAdapter {
  get(key: string): Promise<unknown | null>
  set(key: string, value: unknown): Promise<void>
  setMany(entries: Array<{ key: string; value: unknown }>): Promise<void>
  remove(key: string): Promise<void>
}

export interface ArtworkImageAdapter {
  get(id: string): Promise<StoredImageRecord | null>
  putRecord(record: ImageRecordInput): Promise<string>
  deleteMany(ids: string[]): Promise<void>
}

export class ArtworkDeletionError extends Error {
  readonly originalError: unknown
  readonly rollbackErrors: unknown[]

  constructor(originalError: unknown, rollbackErrors: unknown[] = [], operation = tPlatformCore('opArtworkDelete')) {
    const detail = originalError instanceof Error ? originalError.message : String(originalError)
    super(rollbackErrors.length
      ? tPlatformCore('opRollbackAlsoFailed', { op: operation, detail })
      : tPlatformCore('opRollbackDone', { op: operation, detail }))
    this.name = 'ArtworkDeletionError'
    this.originalError = originalError
    this.rollbackErrors = rollbackErrors
  }
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export function comparableId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

export function recordId(value: unknown): string | null {
  return comparableId(record(value)?.id)
}

export function imageId(value: unknown): string | null {
  const id = record(value)?.image_id
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

export function unique(values: readonly (string | null)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

export function arrayValue(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value.slice() : null
}

export function imageRecordInput(record: StoredImageRecord): ImageRecordInput {
  return {
    id: record.id,
    blob: record.blob,
    name: record.name,
    type: record.type,
    created_at: record.created_at,
  }
}

export async function callSafely(action: () => Promise<void>, errors: unknown[]): Promise<void> {
  try { await action() } catch (error) { errors.push(error) }
}

export function createArtworkMedia(kv: ArtworkKvAdapter, images: ArtworkImageAdapter) {
  async function getThumbnail(id: string): Promise<string | null> {
    const value = await kv.get(thumbKey(id))
    return typeof value === 'string' ? value : null
  }

  const setThumbnail = (id: string, dataUrl: string) => kv.set(thumbKey(id), dataUrl)

  async function cacheThumbnail(id: string, blob: Blob): Promise<void> {
    try {
      const { blobThumbDataUrl } = await import('../../utils/imageThumb.ts')
      const dataUrl = await blobThumbDataUrl(blob)
      if (dataUrl) await setThumbnail(id, dataUrl)
    } catch { /* Thumbnails remain best-effort derived data. */ }
  }

  return {
    getImage: async (id: string, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      const blob = await imgGet(id)
      signal?.throwIfAborted()
      return blob
    },
    putImage: imgPut,
    deleteImage: (id: string) => images.deleteMany([id]),
    countImages: imgCount,
    getThumbnail, setThumbnail, cacheThumbnail,
  }
}

function parseProjects(value: unknown): ArtworkProjectRecord[] {
  return Array.isArray(value) ? value.filter((item): item is ArtworkProjectRecord => {
    const project = record(item)
    return Boolean(project && (typeof project.id === 'string' || typeof project.id === 'number'))
  }) : []
}

/** Legacy read/import policies remain distinct until the supported old sources retire in R11. */
export function createArtworkReads(kv: ArtworkKvAdapter,
  withMutation: <T>(work: () => Promise<T>) => Promise<T>) {
  function readLocal(key: string): unknown {
    try { return JSON.parse(globalThis.localStorage.getItem(key) || 'null') }
    catch { return null }
  }

  function selectRecentFromArray(raw: unknown, limit: number): ArtworkRecord[] {
    const selected: Array<{ item: ArtworkRecord; time: number }> = []
    for (const item of parseArtworkRecords(raw)) {
      const time = artworkTimestamp(item)
      if (selected.length === limit && time <= selected[selected.length - 1].time) continue
      let low = 0, high = selected.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if (selected[middle].time >= time) low = middle + 1
        else high = middle
      }
      selected.splice(low, 0, { item, time })
      if (selected.length > limit) selected.pop()
    }
    return structuredClone(selected.map(({ item }) => item))
  }

  async function readHistory(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const raw = isIndexedDbAvailable() ? await artworksGetAll() : readLocal(ARTWORK_HISTORY_KEY)
    signal?.throwIfAborted()
    return structuredClone(parseArtworkRecords(raw))
  }

  async function readArtwork(id: string | number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const key = comparableId(id)
    if (key === null) throw new Error(tPlatformCore('artworkNumInvalid'))
    let found: unknown
    if (isIndexedDbAvailable()) {
      found = await artworksGet(key)
    } else {
      const raw = readLocal(ARTWORK_HISTORY_KEY)
      found = Array.isArray(raw) ? raw.find(item => recordId(item) === key) : undefined
    }
    signal?.throwIfAborted()
    return found && recordId(found) === key ? structuredClone(found as ArtworkRecord) : null
  }

  async function searchArtworks(query: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const raw = isIndexedDbAvailable() ? await artworksGetAll() : readLocal(ARTWORK_HISTORY_KEY)
    signal?.throwIfAborted()
    return searchArtworkRecords(raw, query)
  }

  async function readProjects() {
    if (!isIndexedDbAvailable()) {
      const local = readLocal(ARTWORK_PROJECTS_KEY) ?? readLocal('aics_projects')
      return structuredClone(parseProjects(local))
    }
    let raw = await kv.get(ARTWORK_PROJECTS_KEY)
    if (!Array.isArray(raw)) raw = await kv.get('aics_projects')
    return structuredClone(parseProjects(raw))
  }

  async function readLibrarySnapshot() {
    if (!isIndexedDbAvailable()) {
      const history = readLocal(ARTWORK_HISTORY_KEY)
      const projects = readLocal(ARTWORK_PROJECTS_KEY) ?? readLocal('aics_projects')
      return structuredClone({ history: parseArtworkRecords(history), projects: parseProjects(projects) })
    }
    await kvInit()
    return withMutation(async () => {
      await ensureArtworksMigrated()
      const history = await artworksGetAll()
      let projects = await kv.get(ARTWORK_PROJECTS_KEY)
      if (!projects) {
        projects = readLocal(ARTWORK_PROJECTS_KEY)
        if (Array.isArray(projects) && projects.length) {
          await kv.set(ARTWORK_PROJECTS_KEY, projects)
          globalThis.localStorage.removeItem(ARTWORK_PROJECTS_KEY)
        }
      }
      if (!projects) {
        let legacy = await kv.get('aics_projects').catch(() => null)
        if (!legacy) legacy = readLocal('aics_projects')
        if (Array.isArray(legacy) && legacy.length) {
          projects = legacy
          await kv.set(ARTWORK_PROJECTS_KEY, legacy)
          globalThis.localStorage.removeItem('aics_projects')
        }
      }
      return structuredClone({ history: parseArtworkRecords(history), projects: parseProjects(projects) })
    })
  }

  async function readRecentHistory(signal?: AbortSignal, limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error(tPlatformCore('recentArtworkCountInvalid'))
    signal?.throwIfAborted()
    if (!isIndexedDbAvailable()) {
      return selectRecentFromArray(readLocal(ARTWORK_HISTORY_KEY), limit)
    }
    const isValid = (item: unknown) => recordId(item) !== null
    const first = await artworksGetRecent(limit, isValid)
    signal?.throwIfAborted()
    if (first.migrated) return structuredClone(first.records as ArtworkRecord[])
    await withMutation(async () => {
      signal?.throwIfAborted()
      await ensureArtworksMigrated()
    })
    signal?.throwIfAborted()
    const second = await artworksGetRecent(limit, isValid)
    signal?.throwIfAborted()
    return structuredClone(second.records as ArtworkRecord[])
  }

  async function readPreferenceHistory(): Promise<unknown[]> {
    try {
      if (isIndexedDbAvailable()) {
        await kvInit()
        const history = await artworksGetAll()
        return preferenceHistoryRows(history)
      }
    } catch { /* This legacy read-only recommendation path permits a local fallback. */ }
    const fallback = readLocal(ARTWORK_HISTORY_KEY)
    return preferenceHistoryRows(fallback)
  }

  return { readHistory, readArtwork, searchArtworks, readProjects, readLibrarySnapshot, readRecentHistory, readPreferenceHistory }
}
