import type { GalleryCatalog, GalleryCounts, GalleryCursor, GalleryPage, GalleryQuery } from '../../application/artwork/galleryQuery.ts'
import type { ArtworkImportAccess, ArtworkImportCommand, ArtworkImportInput, ArtworkImportOutcome } from '../../application/artwork/localImageImport.ts'
import { PendingMediaUploadError } from '../../application/artwork/mediaUpload.ts'
import { WorkspaceRequestError } from '../../api/workspace.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'
import { artworkTimestamp } from '../../application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '../../types/artwork.ts'
import { imageBlobDigest } from '../../utils/imageMedia.ts'
import { WORKSPACE_MEDIA_PENDING_PREFIX } from '../../utils/storageKeys.ts'
import { compareArtworkKeys, parseArtworkRecentIndex, parseArtworkRow } from './artworkCommands.ts'
import { getDesktopRuntime, onDesktopRuntime } from './runtime.ts'
import { assertWorkspaceMediaAuthority, rememberWorkspaceMedia, workspaceMediaAuthority } from './workspaceMediaSource.ts'

type Request = <T>(command: Record<string, unknown>, signal?: AbortSignal) => Promise<T>

/** Both media-only uploads and atomic artwork saves use the same bounded chunks. */
async function uploadArtworkChunks(blob: Blob, writtenBytes: number, operationId: string,
  kind: 'uploadMediaChunk' | 'uploadChunk', request: (command: Record<string, unknown>) => Promise<unknown>, check: () => void): Promise<void> {
  if (!Number.isSafeInteger(writtenBytes) || writtenBytes < 0 || writtenBytes > blob.size) throw new Error(tPlatformRuntime('trUploadOffsetInvalid'))
  for (let offset = writtenBytes; offset < blob.size; offset += 1024 * 1024) {
    check()
    await request({ kind, operationId, offset, data: blob.slice(offset, offset + 1024 * 1024) })
    check()
  }
}

/** Browsing owns summaries; recipe/original consumers still read full records. */
export function createDesktopGalleryReads(request: Request, session: () => string,
  historyCache: () => ArtworkRecord[] | null, mutationVersion: () => number) {
  let recent: { session: string; version: number; history: ArtworkRecord[] } | undefined
  function record(raw: unknown): ArtworkRecord {
    const id = (raw as { id?: unknown })?.id
    if (typeof id !== 'string' && typeof id !== 'number') throw new Error(tPlatformRuntime('trSummaryInvalid'))
    const row = parseArtworkRow(raw, id)
    if (!row || row.deletedAt !== null) throw new Error(tPlatformRuntime('trSummaryInvalid'))
    return { ...row.body, _galleryRevision: row.revision }
  }
  async function read<T>(command: Record<string, unknown>, signal: AbortSignal): Promise<T> {
    const identity = session(), value = await request<T>(command, signal)
    signal.throwIfAborted()
    if (session() !== identity) throw new Error(tPlatformRuntime('mediaConnChanged'))
    return value
  }
  function version(value: { revision: number; projectsVersion: string }) {
    if (!Number.isSafeInteger(value.revision) || value.revision < 0 || typeof value.projectsVersion !== 'string') throw new Error(tPlatformRuntime('repoRevisionInvalid'))
  }
  async function readGalleryPage(query: GalleryQuery, cursor: GalleryCursor | null, signal: AbortSignal, limit = 24): Promise<GalleryPage> {
    const page = await read<Omit<GalleryPage, 'items'> & { items: unknown[] }>({ kind: 'readGalleryPage', query, cursor, limit }, signal)
    version(page)
    if (!Array.isArray(page.items) || page.items.length > limit || !Number.isSafeInteger(page.total) || page.total < 0) throw new Error(tPlatformRuntime('trPageInvalid'))
    const next = page.nextCursor
    if (next !== null && (!next || typeof next.key !== 'string' || !Number.isFinite(next.time) || next.revision !== page.revision
      || next.projects !== page.projectsVersion || typeof next.query !== 'string' || cursor && next.query !== cursor.query || cursor && !(next.time < cursor.time || next.time === cursor.time && compareArtworkKeys(next.key, cursor.key) > 0))) throw new Error(tPlatformRuntime('trPageCursorInvalid'))
    if (cursor && (cursor.revision !== page.revision || cursor.projects !== page.projectsVersion)) throw new Error(tPlatformRuntime('trPageChanged'))
    const items = page.items.map(record)
    if (new Set(items.map(item => String(item.id).trim())).size !== items.length) throw new Error(tPlatformRuntime('trPageDuplicate'))
    return { ...page, items }
  }
  async function readGalleryCounts(signal: AbortSignal): Promise<GalleryCounts> {
    const { total, characters } = await read<GalleryCounts>({ kind: 'readGalleryCatalog', projection: 'counts' }, signal)
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(characters)
      || characters.some(row => typeof row?.id !== 'string' || !Number.isSafeInteger(row.count) || row.count < 0)) throw new Error(tPlatformRuntime('trStatsInvalid'))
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
        || item.coverIds.some(id => typeof id !== 'string' && typeof id !== 'number')))) throw new Error(tPlatformRuntime('trCatalogStatsInvalid'))
    return { ...catalog, covers: catalog.covers.map(record) }
  }
  async function readRecentHistory(signal?: AbortSignal, limit = 3) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error(tPlatformRuntime('trRecentCountInvalid'))
    signal?.throwIfAborted()
    const identity = session(), version = mutationVersion()
    const offline = recent?.session === identity && recent.version === version ? recent.history : historyCache()
    if (getDesktopRuntime().connection !== 'ready' && offline) return structuredClone(offline.slice(0, limit))
    const result = await request<unknown>({ kind: 'readArtworkRecentIndex', candidateLimit: limit, projection: 'records' }, signal)
    signal?.throwIfAborted()
    const selected = parseArtworkRecentIndex(result).sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a)).slice(0, limit)
    const items = (result as { items: Array<{ id: unknown }> }).items
    const byId = new Map(items.map(row => [String(row.id).trim(), row]))
    // A bundled gateway returns the complete rows in this read. Retain the
    // older two-request projection only for an attached runtime without it.
    const combined = selected.map(row => byId.get(String(row.id).trim()))
    const rows = combined.every(row => row && Object.hasOwn(row, 'body'))
      ? combined : await request<unknown>({ kind: 'getArtworks', ids: selected.map(row => row.id) }, signal)
    signal?.throwIfAborted()
    if (!Array.isArray(rows) || rows.length !== selected.length) throw new Error(tPlatformRuntime('trRecentRespInvalid'))
    const parsed = rows.map((row, index) => parseArtworkRow(row, selected[index].id))
    if (parsed.some((row, index) => !row || row.deletedAt !== null || row.revision !== selected[index].revision)) throw new Error(tPlatformRuntime('repoLibraryChangedRead'))
    if (session() !== identity) throw new Error(tPlatformRuntime('mediaConnChanged'))
    const history = parsed.map(row => row!.body)
    if (version === mutationVersion()) recent = { session: identity, version, history }
    return structuredClone(history)
  }
  async function getPreview(id: string, width: number, signal?: AbortSignal) {
    const identity = session()
    const preview = await request<string | null>({ kind: 'readThumbnail', alias: id, width }, signal)
    signal?.throwIfAborted()
    if (session() !== identity) throw new Error(tPlatformRuntime('mediaConnChanged'))
    return preview
  }
  return { readGalleryPage, readGalleryCatalog, readGalleryCounts, readRecentHistory, getPreview }
}

interface ImportOperation {
  operationId: string; kind: string; state: 'prepared' | 'committed' | 'aborted'
  media: ArtworkImportInput['media'] & { writtenBytes: number }
  receipt?: { operationId: string; kind: string; revision: number; artwork: unknown }
}

/** The persisted save owns publication and its staging lease, never a temporary alias. */
export async function importDesktopArtwork(input: ArtworkImportInput, command: ArtworkImportCommand,
  access: ArtworkImportAccess, request: <T>(command: Record<string, unknown>) => Promise<T>): Promise<ArtworkImportOutcome> {
  const { check } = access
  check()
  const authority = workspaceMediaAuthority()
  const blob = command.kind === 'save' ? command.blob : undefined
  let verifiedBlob = false, prepared = false
  const send = async <T,>(command: Record<string, unknown>): Promise<T> => { check(); const result = await request<T>(command); check(); return result }
  function validate(raw: ImportOperation) {
    if (!raw || raw.operationId !== input.operationId || raw.kind !== 'saveArtwork'
      || !['prepared', 'committed', 'aborted'].includes(raw.state) || !raw.media
      || Object.entries(input.media).some(([key, value]) => raw.media[key as keyof typeof raw.media] !== value)
      || !Number.isSafeInteger(raw.media.writtenBytes) || raw.media.writtenBytes < 0 || raw.media.writtenBytes > input.media.bytes) {
      throw new Error(tPlatformRuntime('trImportRecoveryInvalid'))
    }
    if (raw.state === 'committed') {
      const receipt = raw.receipt
      const row = receipt && parseArtworkRow(receipt.artwork, input.artwork.id)
      if (!receipt || receipt.operationId !== input.operationId || receipt.kind !== 'saveArtwork'
        || !Number.isSafeInteger(receipt.revision) || receipt.revision < 0 || !row
        || row.body.image_id !== input.media.alias || row.deletedAt !== null) throw new Error(tPlatformRuntime('trImportReceiptInvalid'))
    }
    return raw
  }
  async function committed(): Promise<ArtworkImportOutcome> {
    const row = parseArtworkRow(await send({ kind: 'getArtwork', id: input.artwork.id }), input.artwork.id)
    if (!row || row.deletedAt !== null) return 'not-live'
    if (row.body.image_id !== input.media.alias) throw new Error(tPlatformRuntime('trImportIdConflict'))
    if (blob && verifiedBlob) rememberWorkspaceMedia(blob, input.media, authority)
    return 'saved'
  }
  try {
    const state = validate(await send<ImportOperation>({ kind: 'prepareSave', operationId: input.operationId,
      media: structuredClone(input.media), artwork: structuredClone(input.artwork) }))
    prepared = true
    if (state.state === 'committed') return committed()
    if (state.state === 'aborted') return 'aborted'
    if (command.kind === 'abort') {
      const ended = validate(await send<ImportOperation>({ kind: 'abortSave', operationId: input.operationId }))
      if (ended.state === 'committed') return committed()
      if (ended.state === 'aborted') return 'aborted'
      throw new Error(tPlatformRuntime('trImportNotSettled'))
    }
    if (blob) {
      const digest = await imageBlobDigest(blob, check)
      if (digest.sha256 !== input.media.sha256 || blob.size !== input.media.bytes || blob.type !== input.media.mime)
        throw new Error(tPlatformRuntime('trImportWrongFile'))
      verifiedBlob = true
    }
    if (blob) await uploadArtworkChunks(blob, state.media.writtenBytes, input.operationId, 'uploadChunk', send, check)
    await send({ kind: 'commitSave', operationId: input.operationId })
    const confirmed = await send<ImportOperation | null>({ kind: 'getOperation', operationId: input.operationId })
    if (!confirmed || validate(confirmed).state !== 'committed') throw new Error(tPlatformRuntime('trImportPending'))
    return committed()
  } catch (error) {
    check()
    if (!prepared || error instanceof WorkspaceRequestError && error.status >= 400 && error.status < 500 && error.code !== 'COMMIT_UNKNOWN') throw error
    const confirmed = await send<ImportOperation | null>({ kind: 'getOperation', operationId: input.operationId }).catch(() => null)
    check()
    if (confirmed) {
      const terminal = validate(confirmed).state
      if (terminal === 'committed') return committed()
      if (terminal === 'aborted') return 'aborted'
    }
    throw error
  }
}

interface PendingUpload { operationId: string; imageId: string }
interface UploadReceipt { operationId: string; kind: string; revision: number }
interface UploadOperation {
  operationId: string; kind: string; state: string; receipt?: UploadReceipt
  media?: { alias: string; sha256: string; bytes: number; mime: string; writtenBytes: number }
}

/** Local intent markers only; runtime operations/receipts remain the durable authority. */
export async function putDesktopArtworkImage(blob: Blob, request: <T>(command: Record<string, unknown>) => Promise<T>): Promise<string> {
  const authority = workspaceMediaAuthority()
  const { workspaceId, principalId } = getDesktopRuntime().bootstrap!.runtime!.workspace!
  const controller = new AbortController()
  const assertCurrent = () => {
    controller.signal.throwIfAborted()
    assertWorkspaceMediaAuthority(authority)
  }
  const stopRuntime = onDesktopRuntime(() => { try { assertCurrent() } catch { controller.abort() } })
  try {
    const send = async <T,>(command: Record<string, unknown>): Promise<T> => { assertCurrent(); return request<T>(command) }
    const { sha256 } = await imageBlobDigest(blob, assertCurrent)
    const key = WORKSPACE_MEDIA_PENDING_PREFIX + JSON.stringify([workspaceId, principalId, sha256, blob.size, blob.type])
    if (!navigator.locks?.request) throw new Error(tPlatformRuntime('trNoCrossWindowUpload'))
    return await navigator.locks.request(key, { signal: controller.signal }, async () => {
      assertCurrent()
      const stored = localStorage.getItem(key)
      let pending: PendingUpload
      try {
        pending = stored === null ? { operationId: crypto.randomUUID(), imageId: `image-${crypto.randomUUID()}` } : JSON.parse(stored)
        if (!pending || typeof pending.operationId !== 'string' || !/^[0-9a-f-]{36}$/.test(pending.operationId)
          || typeof pending.imageId !== 'string' || !/^image-[0-9a-f-]{36}$/.test(pending.imageId)) throw new Error('invalid marker')
      } catch { throw new Error(tPlatformRuntime('trUploadMarkerCorrupt')) }
      const marker = JSON.stringify(pending)
      if (stored === null) localStorage.setItem(key, marker)
      const { operationId, imageId } = pending
      const media = { alias: imageId, sha256, bytes: blob.size, mime: blob.type }
      const validReceipt = (receipt?: UploadReceipt) => receipt?.operationId === operationId && receipt.kind === 'commitMedia'
        && Number.isSafeInteger(receipt.revision) && receipt.revision >= 0
      const validOperation = (operation: UploadOperation) => operation.operationId === operationId && operation.kind === 'prepareMedia'
        && ['prepared', 'committed'].includes(operation.state)
      const handoff = () => {
        assertCurrent()
        if (localStorage.getItem(key) !== (stored ?? marker)) throw new Error(tPlatformRuntime('trUploadMarkerChanged'))
        localStorage.removeItem(key)
        rememberWorkspaceMedia(blob, media, authority)
        return imageId
      }
      let prepared = false
      try {
        const state = await send<UploadOperation>({ kind: 'prepareMedia', operationId, media })
        if (!state || !validOperation(state) || !state.media
          || Object.entries(media).some(([field, value]) => state.media![field as keyof typeof media] !== value)
          || !Number.isSafeInteger(state.media.writtenBytes) || state.media.writtenBytes < 0 || state.media.writtenBytes > blob.size) {
          throw new Error(tPlatformRuntime('trUploadRecoveryInvalid'))
        }
        prepared = true
        if (state.state === 'committed') {
          if (!validReceipt(state.receipt)) throw new Error(tPlatformRuntime('trUploadReceiptInvalid'))
        } else {
          await uploadArtworkChunks(blob, state.media.writtenBytes, operationId, 'uploadMediaChunk', send, assertCurrent)
          const receipt = await send<UploadReceipt>({ kind: 'commitMedia', operationId })
          if (!validReceipt(receipt)) throw new Error(tPlatformRuntime('trUploadReceiptInvalid'))
        }
        return handoff()
      } catch (error) {
        const operation = await send<UploadOperation | null>({ kind: 'getOperation', operationId }).catch(() => null)
        if (prepared && operation && validOperation(operation) && operation.state === 'committed' && validReceipt(operation.receipt)) {
          try { return handoff() } catch { /* Keep the pending identity until handoff can finish. */ }
        }
        throw new PendingMediaUploadError({ operationId, imageId, workspaceId, principalId }, error)
      }
    })
  } finally { stopRuntime() }
}
