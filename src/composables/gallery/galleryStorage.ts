import { artworkRepository } from '@/storage/artworkRepository'
import type { useGalleryWorkspace } from './useGalleryWorkspace'
import { parseSmartAlbumRule, type SmartAlbumRule } from '@/application/artwork/smartAlbums'
import { toRaw, watch, type Ref } from 'vue'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'
import type { ArtworkRecord } from '@/types/artwork'
import type { ArtworkLibrarySnapshot, ArtworkProjectRecord } from '@/application/artwork/artworkRepository'
import { artworkIdKey, artworkTags, characterName as artworkCharacterName, searchHaystack } from './galleryHelpers'
import { tComposablesGallery } from '@/i18n/composablesGallery'

export const UNASSIGNED_CHARACTER_ID = '__unassigned__'

function expandCharacterIdentity(id: string): string[] {
  return id === 'triad' || id === 'both' ? ['nene', 'natsume'] : [id]
}

/** Character identities come only from explicit saved metadata, never prompts or pixels. */
export function artworkCharacterIds(item: ArtworkRecord): string[] {
  const primary = typeof item.characterId === 'string' && item.characterId.trim()
    ? item.characterId.trim() : typeof item.character === 'string' ? item.character.trim() : ''
  const additional = Array.isArray(item.characterIds) ? item.characterIds : []
  const identities = [primary, ...additional]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim()).filter(Boolean)
  return [...new Set(identities.flatMap(expandCharacterIdentity))]
}

/** Prepare rule-wide work once per reactive snapshot, not once per artwork. */
export function createSmartAlbumMatcher(rule: SmartAlbumRule, projects: readonly GalleryProject[]) {
  const { characterId, favoriteOnly, projectId, tagMatch } = rule
  const tags = [...rule.tags]
  const project = projectId ? projects.find(candidate => candidate.id === projectId && !Object.hasOwn(candidate, 'smartRule')) : null
  const projectIds = projectId ? new Set(project?.history_ids.map(artworkIdKey) || []) : null
  const terms = rule.search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return (item: ArtworkRecord, preparedSearchText?: string): boolean => {
    if (characterId) {
      const identities = artworkCharacterIds(item)
      if (characterId === UNASSIGNED_CHARACTER_ID ? identities.length > 0 : !identities.includes(characterId)) return false
    }
    if (favoriteOnly && !item.favorite) return false
    if (projectIds && !projectIds.has(artworkIdKey(item.id))) return false
    if (tags.length) {
      const itemTags = artworkTags(item)
      const matchesTag = (tag: string) => itemTags.includes(tag)
      if (tagMatch === 'any' ? !tags.some(matchesTag) : !tags.every(matchesTag)) return false
    }
    if (!terms.length) return true
    const haystack = preparedSearchText ?? searchHaystack(item)
    return terms.every(term => haystack.includes(term))
  }
}

export function smartAlbumSummary(rule: SmartAlbumRule, characterName?: (id: string) => string): string {
  const parts: string[] = []
  if (rule.characterId) {
    const title = rule.characterId === UNASSIGNED_CHARACTER_ID ? tComposablesGallery('gsUnassigned')
      : characterName?.(rule.characterId) || artworkCharacterName(rule.characterId, undefined, [])
    parts.push(tComposablesGallery('gsCharPrefix', { name: title }))
  }
  if (rule.tags.length) parts.push(tComposablesGallery('gsTagsPrefix', { label: rule.tagMatch === 'any' ? tComposablesGallery('gsAnyTag') : tComposablesGallery('gsAllTags'), tags: rule.tags.join('、') }))
  if (rule.favoriteOnly) parts.push(tComposablesGallery('gsFavoriteOnly'))
  if (rule.search) parts.push(tComposablesGallery('gsSearchPrefix', { q: rule.search }))
  if (rule.projectId) parts.push(tComposablesGallery('gsWithinAlbum'))
  return parts.join(' · ') || tComposablesGallery('gsAllAuto')
}

export interface GalleryProject {
  id: string
  recordId?: string | number
  title: string
  history_ids: Array<string | number>
  smartRule?: SmartAlbumRule
}

export function galleryProjects(records: ArtworkProjectRecord[]): GalleryProject[] {
  return records.flatMap(project => {
    const smartRule = Object.hasOwn(project, 'smartRule') ? parseSmartAlbumRule(project.smartRule) : undefined
    // A damaged rule must never turn into a manual album with stale membership.
    if (smartRule === null) return []
    return [{ id: String(project.id), recordId: project.id, title: String(project.title || project.name || project.id),
      history_ids: Array.isArray(project.history_ids) ? project.history_ids.filter((id): id is string | number => typeof id === 'string' || typeof id === 'number') : [],
      ...(smartRule ? { smartRule } : {}) }]
  })
}

/** Keep reads and confirmed project changes on their original gallery authority. */
export function captureGallerySource() {
  const repository = artworkRepository, session = imageMediaSession()
  let current = true
  const isCurrent = () => {
    if (repository !== artworkRepository || session !== imageMediaSession()) current = false
    return current
  }
  const stopRuntime = onRuntimeChange(isCurrent)
  const stopResources = watch(runtimeResourceIdentity, isCurrent, { flush: 'sync' })
  return { repository, session, isCurrent, release: () => { stopRuntime(); stopResources() } }
}

type GallerySource = ReturnType<typeof captureGallerySource>
interface ProjectRead {
  source: GallerySource
  isCurrent: () => boolean
  changes: Map<string, GalleryProject | null>
}
const projectReads = new WeakMap<object, ProjectRead>()

/** Project refreshes may supersede each other without discarding artwork pages. */
export function beginGalleryProjectRead(projects: Ref<GalleryProject[]>, source: GallerySource, current: () => boolean) {
  const owner: ProjectRead = { source, changes: new Map(), isCurrent: () => current() && source.isCurrent() && projectReads.get(projects) === owner }
  projectReads.set(projects, owner)
  return {
    publish(records: GalleryProject[]) {
      if (!owner.isCurrent()) return
      const next = records.flatMap(project => {
        const change = owner.changes.get(project.id)
        return change === undefined ? [project] : change ? [change] : []
      })
      const present = new Set(records.map(project => project.id))
      for (const [id, project] of owner.changes) if (project && !present.has(id)) next.push(project)
      if (!unchangedRecords(projects.value, next)) projects.value = next
    },
    finish() {
      if (projectReads.get(projects) === owner) projectReads.delete(projects)
      owner.changes.clear()
    },
  }
}

/** Only this pending read retains the overlay; future reads consult storage anew. */
export function publishGalleryProjectChange(projects: Ref<GalleryProject[]>, source: GallerySource, id: string, project: GalleryProject | null) {
  if (!source.isCurrent()) return
  const read = projectReads.get(projects)
  if (read?.isCurrent() && read.source.repository === source.repository && read.source.session === source.session) read.changes.set(id, project)
  projects.value = [...projects.value.filter(value => value.id !== id), ...(project ? [project] : [])]
}

const loadVersions = new WeakMap<object, number>()
const loadControllers = new WeakMap<object, AbortController>()
export function cancelGalleryStorageLoad(history: object) {
  loadControllers.get(history)?.abort(); loadControllers.delete(history)
}

type GalleryPatch = Partial<Pick<ArtworkRecord, 'favorite' | 'project' | 'collectionTags'>>
const pendingMutations = new WeakMap<object, Map<string, GalleryPatch | null>>()
interface FavoriteIntent { source: GallerySource; favorite: boolean }
const favoriteIntents = new WeakMap<object, Map<string, FavoriteIntent>>()

/** An unsettled favorite click owns that field, not the rest of a gallery row. */
export function stageGalleryFavorite(history: object, id: string | number, source: GallerySource, favorite: boolean) {
  const intents = favoriteIntents.get(history) ?? new Map<string, FavoriteIntent>()
  favoriteIntents.set(history, intents)
  const key = artworkIdKey(id), intent = { source, favorite }
  intents.set(key, intent)
  return () => {
    if (intents.get(key) === intent) intents.delete(key)
    if (!intents.size && favoriteIntents.get(history) === intents) favoriteIntents.delete(history)
  }
}

/** Overlay confirmed changes onto an outstanding snapshot; null means deleted. */
export function recordGalleryMutation(history: object, id: string | number, patch: GalleryPatch | null): void {
  const pending = pendingMutations.get(history)
  const key = artworkIdKey(id), previous = pending?.get(key)
  if (pending && previous !== null) pending.set(key, patch === null ? null : { ...previous, ...patch })
}

/** Both full and paged snapshots can finish after a favorite click. */
export function beginGalleryArtworkRead(history: object) {
  const changes = new Map<string, GalleryPatch | null>()
  pendingMutations.set(history, changes)
  return {
    apply(records: ArtworkRecord[]) {
      const intents = favoriteIntents.get(history)
      if (!changes.size && !intents?.size) return records
      return records.flatMap(item => {
        const key = artworkIdKey(item.id), patch = changes.get(key), intent = intents?.get(key)
        if (patch === null) return []
        if (intent?.source.isCurrent()) return [{ ...item, ...patch, favorite: intent.favorite }]
        return [patch ? { ...item, ...patch } : item]
      })
    },
    removed: (id: string | number) => changes.get(artworkIdKey(id)) === null,
    finish() {
      if (pendingMutations.get(history) === changes) pendingMutations.delete(history)
    },
  }
}

function unchangedRecords(current: object[], incoming: object[]): boolean {
  return current.length === incoming.length && toRaw(current).every((record, index) => {
    const previous = toRaw(record) as Record<string, unknown>, next = incoming[index] as Record<string, unknown>
    const keys = Object.keys(previous)
    return keys.length === Object.keys(next).length && keys.every(key => {
      const left = previous[key], right = next[key]
      // Compare large legacy image strings directly, without copying them into
      // another full-library JSON string on each navigation.
      return Object.hasOwn(next, key) && (Object.is(left, right) || (left !== null && right !== null
        && typeof left === 'object' && typeof right === 'object' && JSON.stringify(toRaw(left)) === JSON.stringify(right)))
    })
  })
}

export async function loadGalleryStorageAction({ galleryLoading, galleryIndexLoading, galleryError, history, projects }: Pick<ReturnType<typeof useGalleryWorkspace>, 'galleryLoading' | 'galleryIndexLoading' | 'galleryError' | 'history' | 'projects'>): Promise<void> {
  cancelGalleryStorageLoad(history)
  const controller = new AbortController(); loadControllers.set(history, controller)
  const version = (loadVersions.get(history) || 0) + 1
  loadVersions.set(history, version)
  const artworkRead = beginGalleryArtworkRead(history)
  const source = captureGallerySource()
  const isCurrent = () => !controller.signal.aborted && loadVersions.get(history) === version && source.isCurrent()
  const projectRead = beginGalleryProjectRead(projects, source, isCurrent)
  // Only an empty workspace needs a blocking placeholder. Refreshes retain the
  // last snapshot (including empty albums) until the latest read succeeds.
  galleryLoading.value = !history.value.length && !projects.value.length
  galleryError.value = ''
  galleryIndexLoading.value = true
  function publish(snapshot: ArtworkLibrarySnapshot) {
    if (!isCurrent()) return
    // A refresh still reads the authority, but unchanged metadata must not
    // invalidate every filter, album and keyed image card on a cached return.
    const nextHistory = artworkRead.apply(snapshot.history)
    if (!unchangedRecords(history.value, nextHistory)) history.value = nextHistory
    const nextProjects = galleryProjects(snapshot.projects).map(project => ({
      ...project, history_ids: project.history_ids.filter(id => !artworkRead.removed(id)),
    }))
    projectRead.publish(nextProjects)
    galleryLoading.value = false
  }
  try {
    const repository = source.repository
    const snapshot = await repository.readLibrarySnapshot()
    publish(snapshot)
  } catch (error) {
    if (isCurrent()) galleryError.value = error instanceof Error ? error.message : String(error)
  } finally {
    artworkRead.finish(); projectRead.finish(); source.release()
    if (loadVersions.get(history) === version) {
      galleryLoading.value = false; galleryIndexLoading.value = false
      if (loadControllers.get(history) === controller) loadControllers.delete(history)
    }
  }
}
