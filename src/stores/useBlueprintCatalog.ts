import { computed, shallowReactive } from 'vue'
import { catalogApi } from '../api/catalogApi'
import { parseSceneBlueprints, parseSceneBlueprintsAsync, type SceneBlueprint } from '../utils/popularContent.ts'
import { requireDataCollection } from '../utils/dataRecords.ts'
import { isLocalStudioHost } from '../platform/desktop/hostApi'
import {
  canUseCatalogWorker,
  fetchAndGroupBlueprintsInWorker,
  groupBlueprintsInWorker,
} from '../utils/catalogWorker.ts'

const CACHE_DB_NAME = 'aics_catalog_cache_v1'
const CACHE_STORE_NAME = 'blueprints'
const CACHE_META_KEY = '__meta__'

interface BlueprintCacheMeta {
  version: string
  populated: boolean
}

function openCatalogCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      const request = indexedDB.open(CACHE_DB_NAME, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
          db.createObjectStore(CACHE_STORE_NAME)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function readCachedCharacterBlueprints(version: string, id: string): Promise<SceneBlueprint[] | undefined> {
  const db = await openCatalogCacheDb()
  if (!db) return undefined
  let stale = false
  try {
    const result = await new Promise<SceneBlueprint[] | undefined>(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE_NAME, 'readonly')
        const store = tx.objectStore(CACHE_STORE_NAME)
        const metaReq = store.get(CACHE_META_KEY)
        let entryReq: IDBRequest<unknown> | null = null
        metaReq.onsuccess = () => {
          const meta = metaReq.result as BlueprintCacheMeta | undefined
          if (!meta || !meta.populated) { resolve(undefined); return }
          if (meta.version !== version) { stale = true; resolve(undefined); return }
          entryReq = store.get(`char:${id}`)
          entryReq.onsuccess = () => {
            const value = entryReq?.result
            resolve(Array.isArray(value) ? value as SceneBlueprint[] : [])
          }
          entryReq.onerror = () => resolve(undefined)
        }
        metaReq.onerror = () => resolve(undefined)
        tx.onerror = () => resolve(undefined)
        tx.onabort = () => resolve(undefined)
      } catch {
        resolve(undefined)
      }
    })
    if (stale) {
      void clearCachedBlueprints(db)
      return undefined
    }
    return result
  } finally {
    if (!stale) db.close()
  }
}

function clearCachedBlueprints(existingDb?: IDBDatabase, ids?: ReadonlySet<string>): Promise<void> {
  const dbPromise = existingDb ? Promise.resolve(existingDb) : openCatalogCacheDb()
  return dbPromise.then(db => {
    if (!db) return
    return new Promise<void>(resolve => {
      try {
        const tx = db.transaction(CACHE_STORE_NAME, 'readwrite')
        const store = tx.objectStore(CACHE_STORE_NAME)
        if (!ids) store.clear()
        else for (const id of ids) store.delete(`char:${id}`)
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); resolve() }
        tx.onabort = () => { db.close(); resolve() }
      } catch {
        db.close()
        resolve()
      }
    })
  })
}

async function writeCachedBlueprintGroups(version: string, groups: Map<string, SceneBlueprint[]>): Promise<void> {
  const db = await openCatalogCacheDb()
  if (!db) return
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(CACHE_STORE_NAME, 'readwrite')
      const store = tx.objectStore(CACHE_STORE_NAME)
      store.clear()
      for (const [charId, list] of groups) {
        store.put(list, `char:${charId}`)
      }
      store.put({ version, populated: true } satisfies BlueprintCacheMeta, CACHE_META_KEY)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); resolve() }
    } catch {
      db.close()
      resolve()
    }
  })
}

interface BlueprintCatalogOptions {
  getVersion?: () => number | string
  getFallbackUrl?: () => string | null
}

/** Only requested characters enter reactive state; remote fallback shares in-flight parsing. */
export function useBlueprintCatalog(
  fetchFallback: (signal?: AbortSignal) => Promise<unknown>,
  options: BlueprintCatalogOptions = {},
) {
  const byCharacter = shallowReactive(new Map<string, SceneBlueprint[]>())
  const sceneBlueprints = computed(() => Array.from(byCharacter.values()).flat())
  let epoch = 0
  const requests = new Map<string, Promise<void>>()
  let fallback: Promise<Map<string, SceneBlueprint[]>> | null = null
  let fallbackVersion: string | null = null
  let fallbackController: AbortController | null = null

  const currentVersion = () => String(options.getVersion?.() ?? '0')

  async function groupFallbackMainThread(raw: unknown): Promise<Map<string, SceneBlueprint[]>> {
    const groups = new Map<string, SceneBlueprint[]>()
    for (const blueprint of await parseSceneBlueprintsAsync(requireDataCollection(raw, 'blueprints'))) {
      const id = blueprint.characterId ?? ''
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id)!.push(blueprint)
    }
    return groups
  }

  function fallbackGroups(versionKey: string) {
    if (fallback && fallbackVersion === versionKey) return fallback
    fallbackController?.abort()
    const controller = new AbortController()
    fallbackController = controller
    const selectedEpoch = epoch
    const request = (async () => {
      const fallbackUrl = options.getFallbackUrl?.()
      let groups: Map<string, SceneBlueprint[]> | null = null
      if (fallbackUrl && canUseCatalogWorker()) {
        try {
          const outcome = await fetchAndGroupBlueprintsInWorker(fallbackUrl, {
            signal: controller.signal,
            cache: 'force-cache',
          })
          if (outcome.ok) groups = outcome.data
          else throw new Error(`scene-blueprints.json HTTP ${outcome.status}`)
        } catch (error) {
          if (controller.signal.aborted) throw error
          // Fall back to fetchFallback on worker failure.
        }
      }
      if (!groups) {
        const raw = await fetchFallback(controller.signal)
        if (canUseCatalogWorker()) {
          try {
            groups = await groupBlueprintsInWorker({ raw }, controller.signal)
          } catch (error) {
            if (controller.signal.aborted) throw error
            groups = await groupFallbackMainThread(raw)
          }
        } else {
          groups = await groupFallbackMainThread(raw)
        }
      }
      if (epoch === selectedEpoch && !controller.signal.aborted) {
        void writeCachedBlueprintGroups(versionKey, groups)
      }
      return groups
    })().catch(error => {
      if (fallback === request) {
        fallback = null
        fallbackVersion = null
      }
      throw error
    })
    fallback = request
    fallbackVersion = versionKey
    return request
  }

  function loadBlueprintCharacter(id: string): Promise<void> {
    if (byCharacter.has(id)) return Promise.resolve()
    const existing = requests.get(id)
    if (existing) return existing
    const selectedEpoch = epoch
    const versionKey = currentVersion()
    const request = (async () => {
      let parsed: SceneBlueprint[]
      if (isLocalStudioHost()) {
        parsed = parseSceneBlueprints((await catalogApi.blueprints(id)).blueprints)
      } else if (fallback && fallbackVersion === versionKey) {
        parsed = (await fallbackGroups(versionKey)).get(id) ?? []
      } else {
        const cached = await readCachedCharacterBlueprints(versionKey, id)
        if (cached !== undefined) {
          parsed = cached
        } else {
          parsed = (await fallbackGroups(versionKey)).get(id) ?? []
        }
      }
      if (epoch === selectedEpoch) {
        byCharacter.set(id, parsed.filter(item => item.characterId === id))
      }
    })().finally(() => { if (requests.get(id) === request) requests.delete(id) })
    requests.set(id, request)
    return request
  }

  function invalidate(ids?: ReadonlySet<string>) {
    ++epoch
    requests.clear()
    fallbackController?.abort()
    fallbackController = null
    fallback = null
    fallbackVersion = null
    if (!ids) {
      byCharacter.clear()
      void clearCachedBlueprints()
    } else {
      for (const id of ids) byCharacter.delete(id)
      void clearCachedBlueprints(undefined, ids)
    }
  }
  return { sceneBlueprints, loadBlueprintCharacter, hasBlueprintCharacter: (id: string) => byCharacter.has(id),
    blueprintsForCharacter: (id: string) => byCharacter.get(id) ?? [], invalidate }
}
