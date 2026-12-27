import type { ArtworkProjectRecord, TrashEntry } from '../../application/artwork/artworkRepository.ts'
import type { ArtworkImportAccess, ArtworkImportCommand, ArtworkImportInput, ArtworkImportOutcome } from '../../application/artwork/localImageImport.ts'
import { ARTWORK_ORGANIZATION_RECEIPT_LIMIT, COLLECTION_TAG_LIMIT, collectionTags, normalizeArtworkOrganization,
  type ArtworkOrganizationRequest, type ArtworkOrganizationReceipt, type ArtworkOrganizationState,
  type ArtworkOrganizationId, type ArtworkOrganizationUndoResult } from '../../application/artwork/organization.ts'
import { normalizeNewArtworkProject, type ArtworkProjectDraft } from '../../application/artwork/projects.ts'
import { normalizeSmartAlbumDraft, normalizeSmartAlbumRemoval, shouldDeleteSmartAlbum, shouldWriteSmartAlbum, type SmartAlbumDraft, type SmartAlbumRemoval } from '../../application/artwork/smartAlbums.ts'
import { assertArtworkCleanupCurrent, readArtworkCleanupImageReferences } from '../../storage/artworkSession.ts'
import { imageBlobDigest } from '../../utils/imageMedia.ts'
import {
  thumbKey, ARTWORK_HISTORY_QUARANTINE_KEY, LOCAL_IMAGE_IMPORT_RECEIPT_PREFIX,
} from '../../utils/storageKeys.ts'
import { collectImageReferences } from '../../storage/artworkMutation.ts'
import { ARTWORK_PROJECTS_KEY, ARTWORK_TRASH_KEY, ArtworkDeletionError, arrayValue, callSafely, comparableId, imageId, imageRecordInput, record, recordId, unique, type ArtworkImageAdapter, type ArtworkKvAdapter } from './artworkStorage.ts'
import { imgGetRecord, imgPutRecord } from './imageStore.ts'
import {
  artworkRowFromRecord, artworksGet, artworksGetAll, ensureArtworksMigrated,
  kvGet, kvSetMany, putArtworkSafe, putKvSafe, runKvArtworksTx, type StoredArtworkRow,
} from './kvStore.ts'
import { tPlatformRuntime } from '../../i18n/platformRuntime.ts'

interface Dependencies {
  kv: ArtworkKvAdapter
  enqueue: <T>(work: () => Promise<T>) => Promise<T>
}
const field = (source: Record<string, unknown>, name: string) => ({ present: Object.hasOwn(source, name),
  ...(Object.hasOwn(source, name) ? { value: structuredClone(source[name]) } : {}) })
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export function createArtworkOrganization({ enqueue }: Dependencies) {
  const receipts = new Map<string, ArtworkOrganizationReceipt>()
  function memberships(projects: unknown[], target: string) {
    return projects.flatMap(value => {
      const project = record(value)
      if (!project || Object.hasOwn(project, 'smartRule') || !comparableId(project.id) || !Array.isArray(project.history_ids)) return []
      const position = project.history_ids.findIndex(id => comparableId(id) === target)
      return position < 0 ? [] : [{ projectId: project.id as ArtworkOrganizationId, position }]
    })
  }
  function state(source: Record<string, unknown>, projects: unknown[], input: ArtworkOrganizationRequest): ArtworkOrganizationState {
    return { ...(input.projectId !== undefined ? { project: field(source, 'project'), memberships: memberships(projects, comparableId(source.id)!) } : {}),
      ...(input.collectionTags ? { collectionTags: field(source, 'collectionTags') } : {}) }
  }
  function replaceMemberships(projects: unknown[], artworkId: ArtworkOrganizationId, refs: NonNullable<ArtworkOrganizationState['memberships']>) {
    const target = comparableId(artworkId)!
    for (const value of projects) {
      const project = record(value)
      if (!project || Object.hasOwn(project, 'smartRule')) continue
      const ref = refs.find(item => comparableId(item.projectId) === comparableId(project.id))
      const previous = Array.isArray(project.history_ids) ? project.history_ids : []
      const next = previous.filter(id => comparableId(id) !== target)
      if (ref) next.splice(Math.min(ref.position, next.length), 0, artworkId)
      if (ref || next.length !== previous.length) project.history_ids = next
    }
  }
  async function organizeArtworks(input: ArtworkOrganizationRequest): Promise<ArtworkOrganizationReceipt> {
    const request = normalizeArtworkOrganization(structuredClone(input))
    return enqueue(async () => {
      await ensureArtworksMigrated()
      const uniqueIds = unique(request.ids.map(comparableId))
      const receipt = await runKvArtworksTx<ArtworkOrganizationReceipt>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
        let projectsRaw: unknown = null
        const rowsById = new Map<string, StoredArtworkRow>()
        let pending = 1 + uniqueIds.length
        const onReadsDone = () => {
          try {
            const projects: unknown[] = structuredClone(Array.isArray(projectsRaw) ? projectsRaw : [])
            const project = request.projectId == null ? null : projects.map(record).find(value => comparableId(value?.id) === comparableId(request.projectId))
            if (request.projectId != null && !project) { fail(new Error(tPlatformRuntime('wmAlbumMissing'))); return }
            if (project && Object.hasOwn(project, 'smartRule')) { fail(new Error(tPlatformRuntime('wmSmartRuleEdit'))); return }
            const nextReceipt: ArtworkOrganizationReceipt = { operationId: `organize-${crypto.randomUUID()}`, changes: [] }
            const updatedAt = Date.now()
            const dirtyRows = new Map<string, StoredArtworkRow>()
            for (const id of request.ids) {
              const key = comparableId(id)
              const row = key ? rowsById.get(key) : undefined
              const source = row ? record(row.record) : null
              if (!row || !source) { fail(new Error(tPlatformRuntime('repoPartialMissing'))); return }
              const before = state(source, projects, request)
              if (request.projectId !== undefined) {
                if (project) source.project = comparableId(project.id)!
                else delete source.project
                const references = project && Array.isArray(project.history_ids) ? project.history_ids : []
                const existing = references.findIndex(value => comparableId(value) === comparableId(source.id))
                const position = existing >= 0 ? existing : references.length
                replaceMemberships(projects, source.id as ArtworkOrganizationId, project ? [{ projectId: project.id as ArtworkOrganizationId, position }] : [])
              }
              if (request.collectionTags) {
                const remove = new Set(request.collectionTags.remove)
                source.collectionTags = [...new Set([...collectionTags(source.collectionTags).filter(tag => !remove.has(tag)), ...request.collectionTags.add!])]
                if ((source.collectionTags as string[]).length > COLLECTION_TAG_LIMIT) { fail(new Error(tPlatformRuntime('wmTagLimit'))); return }
              }
              const after = state(source, projects, request)
              if (!equal(before, after)) {
                source.updatedAt = updatedAt
                dirtyRows.set(row._key, artworkRowFromRecord(source, row._key, row._order))
                nextReceipt.changes.push({ id: source.id as ArtworkOrganizationId, before, after })
              }
            }
            if (nextReceipt.changes.length) {
              for (const row of dirtyRows.values()) putArtworkSafe(artworks, row)
              if (request.projectId !== undefined) putKvSafe(kvStore, { key: ARTWORK_PROJECTS_KEY, value: projects })
            }
            done(nextReceipt)
          } catch (error) {
            fail(error)
          }
        }
        const tick = () => { if (--pending === 0) onReadsDone() }
        const pReq = kvStore.get(ARTWORK_PROJECTS_KEY)
        pReq.onerror = () => fail(pReq.error)
        pReq.onsuccess = () => { projectsRaw = pReq.result?.value ?? null; tick() }
        for (const id of uniqueIds) {
          const aReq = artworks.get(id)
          aReq.onerror = () => fail(aReq.error)
          aReq.onsuccess = () => {
            const row = aReq.result as StoredArtworkRow | undefined
            if (row) rowsById.set(id, structuredClone(row))
            tick()
          }
        }
      })
      if (receipt.changes.length) {
        receipts.set(receipt.operationId, structuredClone(receipt))
        while (receipts.size > ARTWORK_ORGANIZATION_RECEIPT_LIMIT) receipts.delete(receipts.keys().next().value!)
      }
      return structuredClone(receipt)
    })
  }
  async function undoArtworkOrganization(receipt: ArtworkOrganizationReceipt): Promise<ArtworkOrganizationUndoResult> {
    const operationId = receipt.operationId
    return enqueue(async () => {
      const original = receipts.get(operationId)
      if (!original) throw new Error(tPlatformRuntime('wmUndoUnavailable'))
      await ensureArtworksMigrated()
      const uniqueIds = unique(original.changes.map(change => comparableId(change.id)))
      const outcome = await runKvArtworksTx<ArtworkOrganizationUndoResult>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
        let projectsRaw: unknown = null
        const rowsById = new Map<string, StoredArtworkRow>()
        let pending = 1 + uniqueIds.length
        const onReadsDone = () => {
          try {
            const projects: unknown[] = structuredClone(Array.isArray(projectsRaw) ? projectsRaw : [])
            let restored = 0, skipped = 0, projectsChanged = false
            const updatedAt = Date.now()
            const dirtyRows = new Map<string, StoredArtworkRow>()
            for (const change of original.changes.toReversed()) {
              const key = comparableId(change.id)
              const row = key ? rowsById.get(key) : undefined
              const source = row ? record(row.record) : null
              if (!row || !source) { skipped++; continue }
              const after = change.after
              const sameMemberships = !after.memberships || equal(memberships(projects, comparableId(change.id)!).map(ref => comparableId(ref.projectId)).sort(),
                after.memberships.map(ref => comparableId(ref.projectId)).sort())
              const allAlbumsExist = !change.before.memberships || change.before.memberships.every(ref => projects.some(value => {
                const project = record(value)
                return project && !Object.hasOwn(project, 'smartRule') && comparableId(project.id) === comparableId(ref.projectId)
              }))
              if (!sameMemberships || !allAlbumsExist || (after.project && !equal(field(source, 'project'), after.project))
                || (after.collectionTags && !equal(field(source, 'collectionTags'), after.collectionTags))) { skipped++; continue }
              for (const name of ['project', 'collectionTags'] as const) {
                const previous = change.before[name]
                if (!previous) continue
                if (previous.present) source[name] = structuredClone(previous.value)
                else delete source[name]
              }
              if (change.before.memberships) { replaceMemberships(projects, source.id as ArtworkOrganizationId, change.before.memberships); projectsChanged = true }
              source.updatedAt = updatedAt
              dirtyRows.set(row._key, artworkRowFromRecord(source, row._key, row._order))
              restored++
            }
            if (restored) {
              for (const row of dirtyRows.values()) putArtworkSafe(artworks, row)
              if (projectsChanged) putKvSafe(kvStore, { key: ARTWORK_PROJECTS_KEY, value: projects })
            }
            done({ restored, skipped })
          } catch (error) {
            fail(error)
          }
        }
        const tick = () => { if (--pending === 0) onReadsDone() }
        const pReq = kvStore.get(ARTWORK_PROJECTS_KEY)
        pReq.onerror = () => fail(pReq.error)
        pReq.onsuccess = () => { projectsRaw = pReq.result?.value ?? null; tick() }
        for (const id of uniqueIds) {
          const aReq = artworks.get(id)
          aReq.onerror = () => fail(aReq.error)
          aReq.onsuccess = () => {
            const row = aReq.result as StoredArtworkRow | undefined
            if (row) rowsById.set(id, structuredClone(row))
            tick()
          }
        }
      })
      receipts.delete(operationId)
      return outcome
    })
  }
  return { organizeArtworks, undoArtworkOrganization }
}

export function createArtworkProjects(kv: ArtworkKvAdapter, enqueue: <T>(work: () => Promise<T>) => Promise<T>) {
  async function write(projects: unknown[]) {
    try { await kv.set(ARTWORK_PROJECTS_KEY, projects) }
    catch (error) {
      const saved = await kv.get(ARTWORK_PROJECTS_KEY).catch(() => null)
      if (JSON.stringify(saved) !== JSON.stringify(projects)) throw error
    }
  }
  async function createProject(input: ArtworkProjectDraft): Promise<ArtworkProjectRecord> {
    const project = normalizeNewArtworkProject(input)
    return enqueue(async () => {
      const raw = await kv.get(ARTWORK_PROJECTS_KEY)
      const projects: unknown[] = structuredClone(Array.isArray(raw) ? raw : [])
      const existing = projects.map(record).find(value => comparableId(value?.id) === project.id)
      if (existing) {
        if (Object.hasOwn(existing, 'smartRule') || existing.title !== project.title) throw new Error(tPlatformRuntime('wmAlbumIdUsed'))
        return structuredClone(existing) as ArtworkProjectRecord
      }
      try { await kv.set(ARTWORK_PROJECTS_KEY, [...projects, project]) }
      catch (error) {
        const saved = await kv.get(ARTWORK_PROJECTS_KEY).catch(() => null)
        if (!Array.isArray(saved) || !saved.some(value => {
          const candidate = record(value)
          return candidate?.id === project.id && candidate.title === project.title
        })) throw error
      }
      return structuredClone(project)
    })
  }
  function saveSmartAlbum(input: SmartAlbumDraft): Promise<ArtworkProjectRecord> {
    const draft = normalizeSmartAlbumDraft(input)
    return enqueue(async () => {
      const raw = await kv.get(ARTWORK_PROJECTS_KEY)
      const projects: unknown[] = structuredClone(Array.isArray(raw) ? raw : [])
      const index = projects.findIndex(value => comparableId(record(value)?.id) === draft.id)
      if (projects.filter(value => comparableId(record(value)?.id) === draft.id).length > 1) throw new Error(tPlatformRuntime('wmAlbumIdConflict'))
      const existing = index < 0 ? null : record(projects[index])
      if (!shouldWriteSmartAlbum(existing, draft)) return structuredClone(existing!) as ArtworkProjectRecord
      if (draft.rule.projectId) {
        const manual = projects.map(record).find(value => comparableId(value?.id) === draft.rule.projectId)
        if (!manual || Object.hasOwn(manual, 'smartRule') || draft.rule.projectId === draft.id) throw new Error(tPlatformRuntime('repoSmartManualOnly'))
      }
      const originalId = existing?.id
      const id = typeof originalId === 'string' || (typeof originalId === 'number' && Number.isFinite(originalId)) ? originalId : draft.id
      const project: ArtworkProjectRecord = { ...existing, id, title: draft.title, history_ids: [], smartRule: draft.rule }
      if (index < 0) projects.push(project)
      else projects[index] = project
      await write(projects)
      return structuredClone(project)
    })
  }
  function deleteSmartAlbum(input: SmartAlbumRemoval): Promise<{ deleted: boolean }> {
    const removal = normalizeSmartAlbumRemoval(input)
    return enqueue(async () => {
      const raw = await kv.get(ARTWORK_PROJECTS_KEY)
      const projects: unknown[] = structuredClone(Array.isArray(raw) ? raw : [])
      const matches = projects.map(record).filter(value => comparableId(value?.id) === removal.id)
      if (matches.length > 1) throw new Error(tPlatformRuntime('wmAlbumIdConflict'))
      const existing = matches[0]
      if (!shouldDeleteSmartAlbum(existing, removal)) return { deleted: false }
      await write(projects.filter(value => comparableId(record(value)?.id) !== removal.id))
      return { deleted: true }
    })
  }
  return { createProject, saveSmartAlbum, deleteSmartAlbum }
}

/** Runs inside the existing library lock; history and receipt commit together. */
export async function importWebArtwork(input: ArtworkImportInput, command: ArtworkImportCommand, access: ArtworkImportAccess): Promise<ArtworkImportOutcome> {
  const check = () => { access.check() }
  check()
  const { sha256: inputHash } = await imageBlobDigest(new Blob([JSON.stringify(input)]), check)
  const receiptKey = LOCAL_IMAGE_IMPORT_RECEIPT_PREFIX + input.operationId
  const targetId = String(input.artwork.id)
  try { await ensureArtworksMigrated() } catch { throw new Error(tPlatformRuntime('wmImportReadFailed')) }
  const [existing, trashValue, receipt] = await Promise.all([artworksGet(targetId), kvGet(ARTWORK_TRASH_KEY), kvGet(receiptKey)])
  check()
  const trash = arrayValue(trashValue)
  if (trashValue != null && !trash)
    throw new Error(tPlatformRuntime('wmImportReadFailed'))
  const expectedReceipt = { operationId: input.operationId, id: input.artwork.id, imageId: input.media.alias, inputHash }
  const savedReceipt = record(receipt)
  if (receipt !== null && receipt !== undefined && (!savedReceipt || (savedReceipt.state !== 'committed' && savedReceipt.state !== 'aborted')
    || Object.entries(expectedReceipt).some(([key, value]) => savedReceipt[key] !== value)))
    throw new Error(tPlatformRuntime('wmImportReceiptInvalid'))
  if (existing) {
    if (imageId(existing) !== input.media.alias) {
      if (command.kind === 'abort' && savedReceipt) return 'superseded'
      throw new Error(savedReceipt
        ? tPlatformRuntime('wmImportImageChanged')
        : tPlatformRuntime('trImportIdConflict'))
    }
    if (!receipt) { await kvSetMany([{ key: receiptKey, value: { ...expectedReceipt, state: 'committed' } }], check); check() }
    return 'saved'
  }
  if (savedReceipt?.state === 'committed' || (trash ?? []).some(item => recordId(item) === targetId)) return 'not-live'
  if (savedReceipt?.state === 'aborted') return 'aborted'
  if (command.kind === 'abort') {
    await kvSetMany([{ key: receiptKey, value: { ...expectedReceipt, state: 'aborted' } }], check)
    check()
    return 'aborted'
  }
  const stored = await imgGetRecord(input.media.alias)
  check()
  const original = stored?.blob ?? command.blob
  if (!original) throw new Error(tPlatformRuntime('wmImportUnsaved'))
  const digest = await imageBlobDigest(original, check)
  if (digest.sha256 !== input.media.sha256 || original.size !== input.media.bytes || original.type !== input.media.mime)
    throw new Error(tPlatformRuntime('wmImportMismatch'))
  if (!stored) {
    await imgPutRecord({ id: input.media.alias, blob: original, type: input.media.mime, created_at: Number(input.artwork.timestamp) }, check)
    check()
  }
  const artworkSnapshot = structuredClone(input.artwork)
  await runKvArtworksTx<void>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
    let maxOrder = -1
    const oReq = artworks.index('by_order').openKeyCursor(null, 'prev')
    oReq.onerror = () => fail(oReq.error)
    oReq.onsuccess = () => {
      try {
        if (oReq.result && typeof oReq.result.key === 'number') maxOrder = oReq.result.key
        putArtworkSafe(artworks, artworkRowFromRecord(artworkSnapshot, targetId, maxOrder + 1))
        putKvSafe(kvStore, { key: receiptKey, value: { ...expectedReceipt, state: 'committed' } })
        done(undefined)
      } catch (error) {
        fail(error)
      }
    }
  }, check)
  check()
  return 'saved'
}

/** Called under the same document cleanup lease and library mutation lock. */
export async function purgeWebTrash(kv: ArtworkKvAdapter, images: ArtworkImageAdapter, trash: TrashEntry[], selected: (entry: TrashEntry) => boolean, drafts: unknown[]): Promise<{ purged: number }> {
  const removed = trash.filter(selected)
  if (!removed.length) return { purged: 0 }
  const removedIds = new Set(removed.map(entry => entry.id))
  const surviving = trash.filter(entry => !removedIds.has(entry.id))
  const [history, projects, quarantine] = await Promise.all([
    artworksGetAll(), kv.get(ARTWORK_PROJECTS_KEY), kv.get(ARTWORK_HISTORY_QUARANTINE_KEY),
  ])
  const protectedIds = collectImageReferences([history, projects, quarantine, surviving, ...drafts, ...readArtworkCleanupImageReferences()])
  const removable = unique(removed.flatMap(entry => [
    ...(Array.isArray(entry.imageIds) ? entry.imageIds : []), ...entry.historyEntries.map(imageId),
  ])).filter(id => !protectedIds.has(id))
  const originals = await Promise.all(removable.map(id => images.get(id)))
  const thumbnails = new Map(await Promise.all(removable.map(async id => [id, await kv.get(thumbKey(id))] as const)))
  let imagesAttempted = false, thumbnailsAttempted = false, recordsAttempted = false
  try {
    assertArtworkCleanupCurrent()
    if (removable.length) {
      imagesAttempted = true
      await images.deleteMany(removable)
      thumbnailsAttempted = true
      for (const id of removable) await kv.remove(thumbKey(id))
    }
    assertArtworkCleanupCurrent()
    recordsAttempted = true
    await kv.set(ARTWORK_TRASH_KEY, surviving)
    return { purged: removed.length }
  } catch (error) {
    const failures: unknown[] = []
    if (imagesAttempted) for (const original of originals) {
      if (original) await callSafely(() => images.putRecord(imageRecordInput(original)).then(() => {}), failures)
    }
    if (thumbnailsAttempted) for (const [id, thumbnail] of thumbnails) {
      await callSafely(() => thumbnail == null ? kv.remove(thumbKey(id)) : kv.set(thumbKey(id), thumbnail), failures)
    }
    if (recordsAttempted) await callSafely(() => kv.set(ARTWORK_TRASH_KEY, trash), failures)
    throw new ArtworkDeletionError(error, failures, tPlatformRuntime('wmTrashCleanup'))
  }
}
