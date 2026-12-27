import {
  allocateArtworkRows, artworkDupKeyRange, artworkRowFromRecord, artworksGet, artworksGetMany,
  ensureArtworksMigrated, kvGet, kvSet, kvSetMany, putArtworkSafe, putKvSafe, runKvArtworksTx,
  type StoredArtworkRow,
} from './kvStore.ts'
import { tPlatformCore } from '../../i18n/platformCore.ts'
import { withArtworkMutation, readBrowserImageReferences } from '../../storage/artworkMutation.ts'
import { assertArtworkCleanupCurrent, withArtworkCleanup, withArtworkStaging } from '../../storage/artworkSession.ts'
import { imgDeleteMany, imgGetRecord, imgPutRecord } from './imageStore.ts'
import {
  parseArtworkRecords, ARTWORK_DELETE_BATCH_SIZE, ARTWORK_RESTORE_BATCH_SIZE,
  type ArtworkRepository, type ArtworkSoftDeleteResult, type ArtworkRestoreResult,
  type TrashEntry, type ArtworkTrashSelection,
} from '../../application/artwork/artworkRepository.ts'
import type { ArtworkRecord } from '../../types/artwork.ts'
import { type ArtworkKvAdapter, type ArtworkImageAdapter, ARTWORK_PROJECTS_KEY, ARTWORK_TRASH_KEY, ARTWORK_TRASH_RETENTION_DAYS, record, comparableId, recordId, imageId, unique, arrayValue, createArtworkReads, createArtworkMedia } from './artworkStorage.ts'
import type { createArtworkOrganization, createArtworkProjects } from './artworkMutations.ts'
import { ArtworkTrashConflictError } from '../../application/artwork/artworkMutationOutcome.ts'

export function createWebArtworkRepository(): ArtworkRepository {
  const kv: ArtworkKvAdapter = {
    get: kvGet,
    set: kvSet,
    setMany: kvSetMany,
    remove: key => kvSet(key, null),
  }
  const images: ArtworkImageAdapter = {
    get: imgGetRecord,
    putRecord: imgPutRecord,
    deleteMany: imgDeleteMany,
  }

  // Adapters own their storage isolation; the browser library also serializes across tabs.
  let mutationTail: Promise<void> = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>, cleanup = false): Promise<T> {
    const operation = mutationTail.then(() => cleanup ? withArtworkCleanup(work) : withArtworkMutation(work))
    mutationTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  // Trash snapshots keep the removed rows and references; original images are not copied.

  function parseTrashList(snapshot: unknown): TrashEntry[] {
    const list = arrayValue(snapshot)
    return (list || []).filter((item): item is TrashEntry => {
      const entry = record(item)
      return Boolean(entry && comparableId(entry.id) && Array.isArray(entry.historyEntries))
    })
  }

  async function readTrash(): Promise<TrashEntry[]> {
    return parseTrashList(await kv.get(ARTWORK_TRASH_KEY))
  }

  async function softDeleteArtworksNow(ids: Array<string | number>): Promise<ArtworkSoftDeleteResult[]> {
    if (!ids.length || ids.length > ARTWORK_DELETE_BATCH_SIZE) throw new Error(tPlatformCore('artworkDeleteBatchInvalid'))
    const targetList = [...new Set(ids.map(id => { const key = comparableId(id); if (!key) throw new Error(tPlatformCore('artworkIdInvalid')); return key }))]
    await ensureArtworksMigrated()
    return runKvArtworksTx<ArtworkSoftDeleteResult[]>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
      let projectsSnapshot: unknown = null
      let trashSnapshot: unknown = null
      const rowsByTarget = new Map<string, StoredArtworkRow[]>()
      let pending = 2 + targetList.length * 2

      const onReadsDone = () => {
        try {
          const trash = parseTrashList(trashSnapshot)
          const removed = new Map<string, unknown[]>()
          const deletedRowKeys = new Set<string>()
          for (const key of targetList) {
            const rows = rowsByTarget.get(key)
            if (!rows?.length) continue
            rows.sort((a, b) => a._order - b._order)
            removed.set(key, rows.map(r => r.record))
            for (const row of rows) deletedRowKeys.add(row._key)
          }
          const results = ids.map(id => ({ id, deleted: removed.has(comparableId(id)!) }))
          if (!removed.size) { done(results); return }
          if (trash.some(entry => removed.has(comparableId(entry.id)!))) {
            fail(new ArtworkTrashConflictError())
            return
          }
          const projectRefs = new Map<string, TrashEntry['projectRefs']>()
          let projectsChanged = false
          const nextProjects = (arrayValue(projectsSnapshot) ?? []).map(project => {
            const source = record(project)
            if (!source || !Array.isArray(source.history_ids)) return project
            const matched = new Set<string>()
            const kept = source.history_ids.filter(id => {
              const key = comparableId(id)
              if (!key || !removed.has(key)) return true
              matched.add(key); return false
            })
            for (const key of matched) {
              const refs = projectRefs.get(key) ?? []
              refs.push({ projectId: source.id ?? null, hadReference: true }); projectRefs.set(key, refs)
            }
            if (!matched.size) return project
            projectsChanged = true
            return { ...source, history_ids: kept }
          })

          const candidateImageIds = unique([...removed.values()].flatMap(entries => entries.map(imageId)))
          const commitDelete = (stillReferencedImages: Set<string>) => {
            try {
              const nextTrash = trash.slice()
              const deletedAt = Date.now()
              for (const [id, historyEntries] of removed) {
                nextTrash.push({
                  id, deletedAt, historyEntries, projectRefs: projectRefs.get(id) ?? [],
                  imageIds: unique(historyEntries.map(imageId)).filter(img => !stillReferencedImages.has(img)),
                })
              }
              for (const rowKey of deletedRowKeys) artworks.delete(rowKey)
              if (projectsChanged) putKvSafe(kvStore, { key: ARTWORK_PROJECTS_KEY, value: nextProjects })
              putKvSafe(kvStore, { key: ARTWORK_TRASH_KEY, value: nextTrash })
              done(results)
            } catch (error) {
              fail(error)
            }
          }

          if (!candidateImageIds.length) {
            commitDelete(new Set())
            return
          }
          const stillReferenced = new Set<string>()
          let imgPending = candidateImageIds.length
          const imageIndex = artworks.index('by_image_id')
          for (const img of candidateImageIds) {
            const req = imageIndex.getAllKeys(img)
            req.onerror = () => fail(req.error)
            req.onsuccess = () => {
              const keys = (req.result ?? []) as IDBValidKey[]
              if (keys.some(k => !deletedRowKeys.has(String(k)))) stillReferenced.add(img)
              if (--imgPending === 0) commitDelete(stillReferenced)
            }
          }
        } catch (error) {
          fail(error)
        }
      }

      const tick = () => { if (--pending === 0) onReadsDone() }
      const pReq = kvStore.get(ARTWORK_PROJECTS_KEY)
      pReq.onerror = () => fail(pReq.error)
      pReq.onsuccess = () => { projectsSnapshot = pReq.result?.value ?? null; tick() }
      const tReq = kvStore.get(ARTWORK_TRASH_KEY)
      tReq.onerror = () => fail(tReq.error)
      tReq.onsuccess = () => { trashSnapshot = tReq.result?.value ?? null; tick() }

      for (const key of targetList) {
        const primaryReq = artworks.get(key)
        primaryReq.onerror = () => fail(primaryReq.error)
        primaryReq.onsuccess = () => {
          const row = primaryReq.result as StoredArtworkRow | undefined
          if (row) {
            const list = rowsByTarget.get(key) ?? []
            list.push(row)
            rowsByTarget.set(key, list)
          }
          tick()
        }
        const dupReq = artworks.getAll(artworkDupKeyRange(key))
        dupReq.onerror = () => fail(dupReq.error)
        dupReq.onsuccess = () => {
          const rows = (dupReq.result as StoredArtworkRow[] | undefined) ?? []
          if (rows.length) {
            const list = rowsByTarget.get(key) ?? []
            list.push(...rows)
            rowsByTarget.set(key, list)
          }
          tick()
        }
      }
    })
  }

  async function restoreArtworkNow(id: string | number): Promise<{ restored: boolean; missingImageIds?: string[] }> {
    const targetId = comparableId(id)
    if (!targetId) throw new Error(tPlatformCore('artworkIdInvalid'))
    await ensureArtworksMigrated()

    const [trash, existingArtwork] = await Promise.all([readTrash(), artworksGet(targetId)])
    const entry = trash.find(item => item.id === targetId)
    if (!entry) return { restored: false }
    if (existingArtwork !== null) throw new ArtworkTrashConflictError()

    const requiredImageIds = unique([
      ...(Array.isArray(entry.imageIds) ? entry.imageIds : []),
      ...(Array.isArray(entry.historyEntries) ? entry.historyEntries.map(imageId) : []),
    ])
    const missingImageIds: string[] = []
    for (const image of requiredImageIds) {
      if (!(await images.get(image))) missingImageIds.push(image)
    }
    if (missingImageIds.length) return { restored: false, missingImageIds }
    const restoredId = record(entry.historyEntries.find(item => recordId(item) === targetId))?.id
    if (typeof restoredId !== 'string' && typeof restoredId !== 'number') throw new Error(tPlatformCore('trashIdMissing'))

    return runKvArtworksTx<{ restored: boolean }>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
      let existingRow: StoredArtworkRow | undefined
      let projectsSnapshot: unknown = null
      let trashSnapshot: unknown = null
      let minOrder = 0
      let pending = 4

      const onReadsDone = () => {
        try {
          if (existingRow) { fail(new ArtworkTrashConflictError()); return }
          const liveTrash = parseTrashList(trashSnapshot)
          const liveEntry = liveTrash.find(item => item.id === targetId)
          if (!liveEntry) { done({ restored: false }); return }
          const rows = allocateArtworkRows(liveEntry.historyEntries, minOrder - liveEntry.historyEntries.length)
          for (const row of rows) putArtworkSafe(artworks, row)

          // 项目引用增量补回：只把「快照里有引用、现在没有」的 project 加回该 id，
          // 不整体回写旧快照——恢复期间新建/修改过的 project 不受影响。
          const projects = arrayValue(projectsSnapshot) ?? []
          let refsRestored = 0
          const nextProjects = projects.map(project => {
            const source = record(project)
            const ref = liveEntry.projectRefs.find(r => comparableId(r.projectId) === comparableId(source?.id))
            if (!source || Object.hasOwn(source, 'smartRule') || !ref || !ref.hadReference) return project
            if (!Array.isArray(source.history_ids)) return project
            if (source.history_ids.some(x => comparableId(x) === targetId)) return project
            refsRestored += 1
            return { ...source, history_ids: [...source.history_ids, restoredId] }
          })
          if (refsRestored > 0) putKvSafe(kvStore, { key: ARTWORK_PROJECTS_KEY, value: nextProjects })
          putKvSafe(kvStore, { key: ARTWORK_TRASH_KEY, value: liveTrash.filter(item => item.id !== targetId) })
          done({ restored: true })
        } catch (error) {
          fail(error)
        }
      }

      const tick = () => { if (--pending === 0) onReadsDone() }
      const eReq = artworks.get(targetId)
      eReq.onerror = () => fail(eReq.error)
      eReq.onsuccess = () => { existingRow = eReq.result as StoredArtworkRow | undefined; tick() }
      const pReq = kvStore.get(ARTWORK_PROJECTS_KEY)
      pReq.onerror = () => fail(pReq.error)
      pReq.onsuccess = () => { projectsSnapshot = pReq.result?.value ?? null; tick() }
      const tReq = kvStore.get(ARTWORK_TRASH_KEY)
      tReq.onerror = () => fail(tReq.error)
      tReq.onsuccess = () => { trashSnapshot = tReq.result?.value ?? null; tick() }
      const oReq = artworks.index('by_order').openKeyCursor(null, 'next')
      oReq.onerror = () => fail(oReq.error)
      oReq.onsuccess = () => {
        if (oReq.result && typeof oReq.result.key === 'number') minOrder = oReq.result.key
        tick()
      }
    })
  }

  async function trashDrafts(): Promise<unknown[]> {
    return readBrowserImageReferences(localStorage, sessionStorage, assertArtworkCleanupCurrent)
  }
  async function purgeExpiredTrashNow(): Promise<{ purged: number }> {
    const { purgeWebTrash } = await import('./artworkMutations.ts')
    assertArtworkCleanupCurrent()
    const trash = await readTrash()
    const deadline = Date.now() - ARTWORK_TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
    // 刚好到保留期限仍可恢复；非法时间戳保守地保留，避免清理误删快照。
    return purgeWebTrash(kv, images, trash, entry => {
      const deletedAt = Number(entry.deletedAt)
      return Number.isFinite(deletedAt) && deletedAt < deadline
    }, await trashDrafts())
  }
  function purgeTrash(entries: ArtworkTrashSelection[]): Promise<{ purged: number }> {
    const snapshot = structuredClone(entries)
    return enqueue(async () => {
      const { purgeWebTrash } = await import('./artworkMutations.ts')
      assertArtworkCleanupCurrent()
      let purged = 0
      for (let offset = 0; offset < snapshot.length; offset += ARTWORK_DELETE_BATCH_SIZE) {
        const selected = new Map(snapshot.slice(offset, offset + ARTWORK_DELETE_BATCH_SIZE).map(entry => [entry.id, entry.deletedAt]))
        const result = await purgeWebTrash(kv, images, await readTrash(), entry =>
          selected.has(entry.id) && selected.get(entry.id) === entry.deletedAt, await trashDrafts())
        purged += result.purged
      }
      return { purged }
    }, true)
  }

  function softDeleteArtwork(id: string | number): Promise<{ deleted: boolean }> {
    return enqueue(async () => ({ deleted: (await softDeleteArtworksNow([id]))[0].deleted }))
  }

  function softDeleteArtworks(ids: Array<string | number>): Promise<ArtworkSoftDeleteResult[]> {
    const snapshot = ids.slice()
    return enqueue(() => softDeleteArtworksNow(snapshot))
  }

  function restoreArtwork(id: string | number): Promise<{ restored: boolean; missingImageIds?: string[] }> {
    return enqueue(() => restoreArtworkNow(id))
  }

  function restoreArtworks(ids: Array<string | number>): Promise<ArtworkRestoreResult[]> {
    if (!Array.isArray(ids) || !ids.length || ids.length > ARTWORK_RESTORE_BATCH_SIZE
      || parseArtworkRecords(ids.map(id => ({ id }))).length !== ids.length) throw new Error(tPlatformCore('artworkRestoreBatchInvalid'))
    const snapshot = ids.slice()
    return enqueue(async () => {
      if (snapshot.length === 1) {
        let result: Omit<ArtworkRestoreResult, 'id'>
        try { result = await restoreArtworkNow(snapshot[0]) }
        catch (error) { result = { restored: false, code: error instanceof ArtworkTrashConflictError ? ArtworkTrashConflictError.code : 'RESTORE_UNCONFIRMED' } }
        return [structuredClone({ id: snapshot[0], ...result })]
      }
      await ensureArtworksMigrated()
      const requestedKeys = unique(snapshot.map(comparableId))
      const [trash, existingMap] = await Promise.all([
        readTrash(),
        artworksGetMany(requestedKeys),
      ])
      const trashById = new Map<string, TrashEntry>()
      for (const item of trash) {
        if (!trashById.has(item.id)) trashById.set(item.id, item)
      }
      const historyIds = new Set<string>(existingMap.keys())
      const candidateImages = new Set<string>()
      const seenKeys = new Set<string>()
      for (const id of snapshot) {
        const rawKey = String(id).trim()
        if (seenKeys.has(rawKey)) continue
        seenKeys.add(rawKey)
        const targetId = comparableId(id)
        if (!targetId || historyIds.has(targetId)) continue
        const entry = trashById.get(targetId)
        if (!entry) continue
        if (Array.isArray(entry.imageIds)) for (const img of entry.imageIds) if (typeof img === 'string' && img) candidateImages.add(img)
        if (Array.isArray(entry.historyEntries)) for (const h of entry.historyEntries) { const img = imageId(h); if (img) candidateImages.add(img) }
      }
      const imagePresence = new Map<string, boolean>()
      if (candidateImages.size) {
        const list = [...candidateImages]
        const found = await Promise.all(list.map(img => images.get(img).then(Boolean, () => false)))
        list.forEach((img, index) => imagePresence.set(img, found[index]))
      }
      const outcomes = new Map<string, Omit<ArtworkRestoreResult, 'id'>>()
      const restoredTargets = new Set<string>()
      const restoredPrefixes: unknown[][] = []
      const restoredProjectOps: Array<{ targetId: string; restoredId: string | number; entry: TrashEntry }> = []
      for (const id of snapshot) {
        const rawKey = String(id).trim()
        if (outcomes.has(rawKey)) continue
        const targetId = comparableId(id)
        if (!targetId) {
          outcomes.set(rawKey, { restored: false, code: 'RESTORE_UNCONFIRMED' })
          continue
        }
        const entry = trashById.get(targetId)
        if (!entry) {
          outcomes.set(rawKey, { restored: false })
          continue
        }
        if (historyIds.has(targetId)) {
          outcomes.set(rawKey, { restored: false, code: ArtworkTrashConflictError.code })
          continue
        }
        const requiredImageIds = unique([
          ...(Array.isArray(entry.imageIds) ? entry.imageIds : []),
          ...(Array.isArray(entry.historyEntries) ? entry.historyEntries.map(imageId) : []),
        ])
        const missingImageIds = requiredImageIds.filter(img => !imagePresence.get(img))
        if (missingImageIds.length) {
          outcomes.set(rawKey, { restored: false, missingImageIds })
          continue
        }
        const restoredId = record(entry.historyEntries.find(item => recordId(item) === targetId))?.id
        if (typeof restoredId !== 'string' && typeof restoredId !== 'number') {
          outcomes.set(rawKey, { restored: false, code: 'RESTORE_UNCONFIRMED' })
          continue
        }
        historyIds.add(targetId)
        restoredTargets.add(targetId)
        restoredPrefixes.push(entry.historyEntries)
        restoredProjectOps.push({ targetId, restoredId, entry })
        outcomes.set(rawKey, { restored: true })
      }
      if (restoredTargets.size > 0) {
        const flatEntries = restoredPrefixes.reverse().flat()
        try {
          await runKvArtworksTx<void>('readwrite', ({ kv: kvStore, artworks }, done, fail) => {
            let projectsSnapshot: unknown = null
            let trashSnapshot: unknown = null
            let minOrder = 0
            let pending = 3
            const onReadsDone = () => {
              try {
                const rows = allocateArtworkRows(flatEntries, minOrder - flatEntries.length)
                for (const row of rows) putArtworkSafe(artworks, row)
                const projects = arrayValue(projectsSnapshot) ?? []
                let refsRestored = 0
                const nextProjects = projects.map(project => {
                  const source = record(project)
                  if (!source || Object.hasOwn(source, 'smartRule') || !Array.isArray(source.history_ids)) return project
                  const sourceProjectKey = comparableId(source.id)
                  let existingIds: Set<string> | null = null
                  let addedIds: Array<string | number> | null = null
                  for (const op of restoredProjectOps) {
                    const ref = op.entry.projectRefs.find(r => comparableId(r.projectId) === sourceProjectKey)
                    if (!ref || !ref.hadReference) continue
                    if (!existingIds) {
                      existingIds = new Set<string>()
                      for (const x of source.history_ids) {
                        const k = comparableId(x)
                        if (k) existingIds.add(k)
                      }
                    }
                    if (existingIds.has(op.targetId)) continue
                    existingIds.add(op.targetId)
                    addedIds ??= []
                    addedIds.push(op.restoredId)
                    refsRestored += 1
                  }
                  return addedIds ? { ...source, history_ids: [...source.history_ids, ...addedIds] } : project
                })
                const liveTrash = parseTrashList(trashSnapshot)
                if (refsRestored > 0) putKvSafe(kvStore, { key: ARTWORK_PROJECTS_KEY, value: nextProjects })
                putKvSafe(kvStore, { key: ARTWORK_TRASH_KEY, value: liveTrash.filter(item => !restoredTargets.has(item.id)) })
                done(undefined)
              } catch (error) {
                fail(error)
              }
            }
            const tick = () => { if (--pending === 0) onReadsDone() }
            const pReq = kvStore.get(ARTWORK_PROJECTS_KEY)
            pReq.onerror = () => fail(pReq.error)
            pReq.onsuccess = () => { projectsSnapshot = pReq.result?.value ?? null; tick() }
            const tReq = kvStore.get(ARTWORK_TRASH_KEY)
            tReq.onerror = () => fail(tReq.error)
            tReq.onsuccess = () => { trashSnapshot = tReq.result?.value ?? null; tick() }
            const oReq = artworks.index('by_order').openKeyCursor(null, 'next')
            oReq.onerror = () => fail(oReq.error)
            oReq.onsuccess = () => {
              if (oReq.result && typeof oReq.result.key === 'number') minOrder = oReq.result.key
              tick()
            }
          })
        } catch {
          for (const id of snapshot) {
            const rawKey = String(id).trim()
            if (outcomes.get(rawKey)?.restored) outcomes.set(rawKey, { restored: false, code: 'RESTORE_UNCONFIRMED' })
          }
        }
      }
      return snapshot.map(id => structuredClone({ id, ...(outcomes.get(String(id).trim()) ?? { restored: false }) }))
    })
  }

  function purgeExpiredTrash(): Promise<{ purged: number }> {
    return enqueue(() => purgeExpiredTrashNow(), true)
  }

  function listTrashNow(): Promise<TrashEntry[]> {
    return readTrash().then(entries => structuredClone(entries))
  }

  /** Metadata edits share the library mutation lock with delete and restore. */
  async function patchArtworkNow(
    id: string | number,
    patch: Record<string, unknown>,
  ): Promise<{ updated: boolean }> {
    const targetId = comparableId(id)
    if (!targetId) throw new Error(tPlatformCore('artworkIdInvalid'))
    await ensureArtworksMigrated()
    return runKvArtworksTx<{ updated: boolean }>('readwrite', ({ artworks }, done, fail) => {
      const matched: StoredArtworkRow[] = []
      let pending = 2
      const onReadsDone = () => {
        try {
          if (!matched.length) { done({ updated: false }); return }
          const updatedAt = Date.now()
          let updated = false
          for (const row of matched) {
            const source = record(row.record)
            if (!source) continue
            updated = true
            putArtworkSafe(artworks, artworkRowFromRecord({ ...source, ...patch, updatedAt }, row._key, row._order))
          }
          done({ updated })
        } catch (error) {
          fail(error)
        }
      }
      const tick = () => { if (--pending === 0) onReadsDone() }
      const primaryReq = artworks.get(targetId)
      primaryReq.onerror = () => fail(primaryReq.error)
      primaryReq.onsuccess = () => {
        const row = primaryReq.result as StoredArtworkRow | undefined
        if (row) matched.push(row)
        tick()
      }
      const dupReq = artworks.getAll(artworkDupKeyRange(targetId))
      dupReq.onerror = () => fail(dupReq.error)
      dupReq.onsuccess = () => {
        const rows = (dupReq.result as StoredArtworkRow[] | undefined) ?? []
        matched.push(...rows)
        tick()
      }
    })
  }

  function patchArtwork(id: string | number, patch: Record<string, unknown>): Promise<{ updated: boolean }> {
    const snapshot = structuredClone(patch)
    return enqueue(() => patchArtworkNow(id, snapshot))
  }

  function patchArtworks(patches: Array<{ id: string | number; patch: Record<string, unknown> }>): Promise<void> {
    const snapshots = structuredClone(patches)
    return enqueue(async () => {
      const byId = new Map<string, Record<string, unknown>>()
      for (const item of snapshots) {
        const key = comparableId(item.id)
        if (!key) throw new Error(tPlatformCore('artworkNotInLibrary'))
        byId.set(key, item.patch)
      }
      if (!byId.size) return
      await ensureArtworksMigrated()
      const targetIds = [...byId.keys()]
      await runKvArtworksTx<void>('readwrite', ({ artworks }, done, fail) => {
        const rowsByTarget = new Map<string, StoredArtworkRow[]>()
        let pending = targetIds.length * 2
        const onReadsDone = () => {
          try {
            for (const id of targetIds) {
              if (!rowsByTarget.get(id)?.length) {
                fail(new Error(tPlatformCore('artworkNotInLibrary')))
                return
              }
            }
            const updatedAt = Date.now()
            for (const [id, rows] of rowsByTarget) {
              const patch = byId.get(id)!
              for (const row of rows) {
                const source = record(row.record)
                if (!source) continue
                putArtworkSafe(artworks, artworkRowFromRecord({ ...source, ...patch, updatedAt }, row._key, row._order))
              }
            }
            done(undefined)
          } catch (error) {
            fail(error)
          }
        }
        const tick = () => { if (--pending === 0) onReadsDone() }
        for (const id of targetIds) {
          const primaryReq = artworks.get(id)
          primaryReq.onerror = () => fail(primaryReq.error)
          primaryReq.onsuccess = () => {
            const row = primaryReq.result as StoredArtworkRow | undefined
            if (row) {
              const list = rowsByTarget.get(id) ?? []
              list.push(row)
              rowsByTarget.set(id, list)
            }
            tick()
          }
          const dupReq = artworks.getAll(artworkDupKeyRange(id))
          dupReq.onerror = () => fail(dupReq.error)
          dupReq.onsuccess = () => {
            const rows = (dupReq.result as StoredArtworkRow[] | undefined) ?? []
            if (rows.length) {
              const list = rowsByTarget.get(id) ?? []
              list.push(...rows)
              rowsByTarget.set(id, list)
            }
            tick()
          }
        }
      })
    })
  }

  function appendArtwork(entry: ArtworkRecord): Promise<void> {
    const snapshot = structuredClone(entry)
    return enqueue(async () => {
      const key = comparableId(snapshot.id)
      await ensureArtworksMigrated()
      await runKvArtworksTx<void>('readwrite', ({ artworks }, done, fail) => {
        let existingRow: StoredArtworkRow | undefined
        let maxOrder = -1
        let pending = key ? 2 : 1
        const onReadsDone = () => {
          try {
            if (existingRow) { fail(new Error(tPlatformCore('artworkIdExists'))); return }
            const [row] = allocateArtworkRows([snapshot], maxOrder + 1)
            putArtworkSafe(artworks, row!)
            done(undefined)
          } catch (error) {
            fail(error)
          }
        }
        const tick = () => { if (--pending === 0) onReadsDone() }
        if (key) {
          const eReq = artworks.get(key)
          eReq.onerror = () => fail(eReq.error)
          eReq.onsuccess = () => { existingRow = eReq.result as StoredArtworkRow | undefined; tick() }
        }
        const oReq = artworks.index('by_order').openKeyCursor(null, 'prev')
        oReq.onerror = () => fail(oReq.error)
        oReq.onsuccess = () => {
          if (oReq.result && typeof oReq.result.key === 'number') maxOrder = oReq.result.key
          tick()
        }
      })
    })
  }

  const reads = createArtworkReads(kv, withArtworkMutation)
  const media = createArtworkMedia(kv, images)
  let organization: Promise<ReturnType<typeof createArtworkOrganization>> | undefined
  function loadOrganization() {
    // Both public methods already own enqueue below; keep one undo authority,
    // and do not recursively acquire its library lock after loading.
    return organization ??= import('./artworkMutations.ts')
      .then(({ createArtworkOrganization }) => createArtworkOrganization({ kv, enqueue: work => work() }))
      .catch(error => { organization = undefined; throw error })
  }
  let projects: Promise<ReturnType<typeof createArtworkProjects>> | undefined
  function loadProjects() {
    // Admission precedes loading; the caller already owns the same library lock.
    return projects ??= import('./artworkMutations.ts')
      .then(({ createArtworkProjects }) => createArtworkProjects(kv, work => work()))
      .catch(error => { projects = undefined; throw error })
  }
  return { ...reads, ...media, withStaging: withArtworkStaging, patchArtwork, patchArtworks, appendArtwork,
    createProject: async input => {
      const snapshot = structuredClone(input)
      return enqueue(async () => (await loadProjects()).createProject(snapshot))
    },
    saveSmartAlbum: async input => {
      const snapshot = structuredClone(input)
      return enqueue(async () => (await loadProjects()).saveSmartAlbum(snapshot))
    },
    deleteSmartAlbum: async input => {
      const snapshot = structuredClone(input)
      return enqueue(async () => (await loadProjects()).deleteSmartAlbum(snapshot))
    },
    organizeArtworks: async input => {
      const snapshot = structuredClone(input)
      return enqueue(async () => (await loadOrganization()).organizeArtworks(snapshot))
    },
    undoArtworkOrganization: async receipt => {
      const snapshot = structuredClone(receipt)
      return enqueue(async () => (await loadOrganization()).undoArtworkOrganization(snapshot))
    },
    resolveArtworkImport: (input, command, access) => {
      const snapshot = structuredClone(input), action = { ...command }
      return import('./artworkMutations.ts').then(({ importWebArtwork }) => {
        access.check()
        return enqueue(() => importWebArtwork(snapshot, action, access))
      })
    },
    softDeleteArtwork, softDeleteArtworks, restoreArtwork, restoreArtworks, purgeExpiredTrash, purgeTrash, listTrash: listTrashNow }
}
