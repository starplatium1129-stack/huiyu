import type { GalleryCatalog, GalleryCounts, GalleryCursor, GalleryPage, GalleryQuery } from '../../application/artwork/galleryQuery.ts'
import type { ArtworkImportAccess, ArtworkImportCommand, ArtworkImportInput, ArtworkImportOutcome } from '../../application/artwork/localImageImport.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import { artworkTimestamp } from '../../application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '../../types/artwork.ts'
import { imageBlobDigest } from '../../utils/imageMedia.ts'
import { compareArtworkKeys, parseArtworkRecentIndex, parseArtworkRow } from './artworkCommands.ts'
import { getDesktopRuntime } from './runtime.ts'

type Request = <T>(command: Record<string, unknown>, signal?: AbortSignal) => Promise<T>

/** Both media-only uploads and atomic artwork saves use the same bounded chunks. */
async function uploadArtworkChunks(
  blob: Blob,
  writtenBytes: number,
  operationId: string,
  kind: 'uploadMediaChunk' | 'uploadChunk',
  request: (command: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  if (!Number.isSafeInteger(writtenBytes) || writtenBytes < 0 || writtenBytes > blob.size) {
    throw new Error(tPlatformRuntime('trUploadOffsetInvalid'))
  }
  for (let offset = writtenBytes; offset < blob.size; offset += 1024 * 1024) {
    await request({ kind, operationId, offset, data: blob.slice(offset, offset + 1024 * 1024) })
  }
}

/** Browsing owns summaries; recipe/original consumers still read full records. */
export function createDesktopGalleryReads(
  request: Request,
  session: () => string,
  historyCache: () => ArtworkRecord[] | null,
  mutationVersion: () => number,
) {
  let recent: { session: string; version: number; history: ArtworkRecord[] } | undefined
  function record(raw: unknown): ArtworkRecord {
    const id = (raw as { id?: unknown })?.id
    if (typeof id !== 'string' && typeof id !== 'number') throw new Error(tPlatformRuntime('trSummaryInvalid'))
    const row = parseArtworkRow(raw, id)
    if (!row || row.deletedAt !== null) throw new Error(tPlatformRuntime('trSummaryInvalid'))
    return { ...row.body, _galleryRevision: row.revision }
  }
  async function read<T>(command: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    const value = await request<T>(command, signal)
    signal.throwIfAborted()
    return value
  }
  function version(value: { revision: number; projectsVersion: string }) {
    if (!Number.isSafeInteger(value.revision) || value.revision < 0 || typeof value.projectsVersion !== 'string') {
      throw new Error(tPlatformRuntime('repoRevisionInvalid'))
    }
  }
  async function readGalleryPage(query: GalleryQuery, cursor: GalleryCursor | null, signal: AbortSignal, limit = 24): Promise<GalleryPage> {
    const page = await read<Omit<GalleryPage, 'items'> & { items: unknown[] }>({ kind: 'readGalleryPage', query, cursor, limit }, signal)
    version(page)
    if (!Array.isArray(page.items) || page.items.length > limit || !Number.isSafeInteger(page.total) || page.total < 0) {
      throw new Error(tPlatformRuntime('trPageInvalid'))
    }
    const next = page.nextCursor
    if (next !== null && (!next || typeof next.key !== 'string' || !Number.isFinite(next.time) || next.revision !== page.revision
      || next.projects !== page.projectsVersion || typeof next.query !== 'string' || (cursor && next.query !== cursor.query)
      || (cursor && !(next.time < cursor.time || (next.time === cursor.time && compareArtworkKeys(next.key, cursor.key) > 0))))) {
      throw new Error(tPlatformRuntime('trPageCursorInvalid'))
    }
    if (cursor && (cursor.revision !== page.revision || cursor.projects !== page.projectsVersion)) {
      throw new Error(tPlatformRuntime('trPageChanged'))
    }
    const items = page.items.map(record)
    if (new Set(items.map(item => String(item.id).trim())).size !== items.length) {
      throw new Error(tPlatformRuntime('trPageDuplicate'))
    }
    return { ...page, items }
  }
  async function readGalleryCounts(signal: AbortSignal): Promise<GalleryCounts> {
    const { total, characters } = await read<GalleryCounts>({ kind: 'readGalleryCatalog', projection: 'counts' }, signal)
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(characters)
      || characters.some(row => typeof row?.id !== 'string' || !Number.isSafeInteger(row.count) || row.count < 0)) {
      throw new Error(tPlatformRuntime('trStatsInvalid'))
    }
    return { total, characters }
  }
  async function readGalleryCatalog(signal: AbortSignal, projection?: 'filters'): Promise<GalleryCatalog> {
    const catalog = await read<Omit<GalleryCatalog, 'covers'> & { covers: unknown[] }>({ kind: 'readGalleryCatalog', projection }, signal)
    version(catalog)
    const buckets = [catalog.tags, ...Object.values(catalog.generation)]
    if (![catalog.total, catalog.favoriteCount].every(n => Number.isSafeInteger(n) && n >= 0)
      || buckets.some(items => !Array.isArray(items) || items.some(item => typeof item.value !== 'string' || !Number.isSafeInteger(item.count) || item.count < 0))
      || [catalog.albums, catalog.characters].some(items => !Array.isArray(items) || items.some(item => typeof item.id !== 'string'
        || !Number.isSafeInteger(item.count) || item.count < 0 || !Array.isArray(item.coverIds) || item.coverIds.length > 3
        || item.coverIds.some(id => typeof id !== 'string' && typeof id !== 'number')))) {
      throw new Error(tPlatformRuntime('trCatalogStatsInvalid'))
    }
    return { ...catalog, covers: catalog.covers.map(record) }
  }
  async function readRecentHistory(signal?: AbortSignal, limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error(tPlatformRuntime('trRecentCountInvalid'))
    signal?.throwIfAborted()
    const identity = session(), ver = mutationVersion()
    const offline = recent?.session === identity && recent.version === ver ? recent.history : historyCache()
    if (getDesktopRuntime().connection !== 'ready' && offline) return structuredClone(offline.slice(0, limit))
    const result = await request<unknown>({ kind: 'readArtworkRecentIndex', candidateLimit: limit, projection: 'records' }, signal)
    signal?.throwIfAborted()
    const selected = parseArtworkRecentIndex(result).sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a)).slice(0, limit)
    const items = (result as { items: Array<{ id: unknown }> }).items
    const byId = new Map(items.map(row => [String(row.id).trim(), row]))
    const combined = selected.map(row => byId.get(String(row.id).trim()))
    const rows = combined.every(row => row && Object.hasOwn(row, 'body'))
      ? combined : await request<unknown>({ kind: 'getArtworks', ids: selected.map(row => row.id) }, signal)
    signal?.throwIfAborted()
    if (!Array.isArray(rows) || rows.length !== selected.length) throw new Error(tPlatformRuntime('trRecentRespInvalid'))
    const parsed = rows.map((row, index) => parseArtworkRow(row, selected[index].id))
    if (parsed.some((row, index) => !row || row.deletedAt !== null || row.revision !== selected[index].revision)) {
      throw new Error(tPlatformRuntime('repoLibraryChangedRead'))
    }
    const history = parsed.map(row => row!.body)
    if (ver === mutationVersion()) recent = { session: identity, version: ver, history }
    return structuredClone(history)
  }
  async function getPreview(id: string, width: number, signal?: AbortSignal) {
    const preview = await request<string | null>({ kind: 'readThumbnail', alias: id, width }, signal)
    signal?.throwIfAborted()
    return preview
  }
  return { readGalleryPage, readGalleryCatalog, readGalleryCounts, readRecentHistory, getPreview }
}

interface ImportOperation {
  operationId: string
  kind: string
  state: 'prepared' | 'committed' | 'aborted'
  media: ArtworkImportInput['media'] & { writtenBytes: number }
}

/** Direct single-pass desktop artwork import: prepare -> upload chunks -> commit. */
export async function importDesktopArtwork(
  input: ArtworkImportInput,
  command: ArtworkImportCommand,
  access: ArtworkImportAccess,
  request: <T>(command: Record<string, unknown>) => Promise<T>,
): Promise<ArtworkImportOutcome> {
  access.check()
  if (command.kind === 'abort') {
    await request({ kind: 'abortSave', operationId: input.operationId })
    return 'aborted'
  }
  const state = await request<ImportOperation>({
    kind: 'prepareSave',
    operationId: input.operationId,
    media: structuredClone(input.media),
    artwork: structuredClone(input.artwork),
  })
  if (state.state === 'aborted') return 'aborted'
  if (state.state !== 'committed') {
    if (command.blob) {
      await uploadArtworkChunks(command.blob, state.media.writtenBytes, input.operationId, 'uploadChunk', request)
    }
    await request({ kind: 'commitSave', operationId: input.operationId })
  }
  return 'saved'
}

interface UploadOperation {
  operationId: string
  kind: string
  state: string
  media?: { alias: string; sha256: string; bytes: number; mime: string; writtenBytes: number }
}

/** Direct media upload to workspace: prepare -> upload chunks -> commit. */
export async function putDesktopArtworkImage(
  blob: Blob,
  request: <T>(command: Record<string, unknown>) => Promise<T>,
): Promise<string> {
  const { sha256 } = await imageBlobDigest(blob, () => {})
  const operationId = crypto.randomUUID()
  const imageId = `image-${crypto.randomUUID()}`
  const media = { alias: imageId, sha256, bytes: blob.size, mime: blob.type }
  const state = await request<UploadOperation>({ kind: 'prepareMedia', operationId, media })
  if (state.state !== 'committed') {
    await uploadArtworkChunks(blob, state.media?.writtenBytes ?? 0, operationId, 'uploadMediaChunk', request)
    await request({ kind: 'commitMedia', operationId })
  }
  return imageId
}
