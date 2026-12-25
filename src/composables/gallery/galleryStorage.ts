import { artworkRepository } from '@/storage/artworkRepository'
import type { useGalleryWorkspace } from './useGalleryWorkspace'
import { parseSmartAlbumRule, type SmartAlbumRule } from '@/application/artwork/smartAlbums'
import { toRaw } from 'vue'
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
    return [{
      id: String(project.id),
      recordId: project.id,
      title: String(project.title || project.name || project.id),
      history_ids: Array.isArray(project.history_ids)
        ? project.history_ids.filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
        : [],
      ...(smartRule ? { smartRule } : {}),
    }]
  })
}

const loadVersions = new WeakMap<object, number>()
const loadControllers = new WeakMap<object, AbortController>()
export function cancelGalleryStorageLoad(history: object) {
  loadControllers.get(history)?.abort()
  loadControllers.delete(history)
}

function unchangedRecords(current: object[], incoming: object[]): boolean {
  return current.length === incoming.length && toRaw(current).every((record, index) => {
    const previous = toRaw(record) as Record<string, unknown>, next = incoming[index] as Record<string, unknown>
    const keys = Object.keys(previous)
    return keys.length === Object.keys(next).length && keys.every(key => {
      const left = previous[key], right = next[key]
      return Object.hasOwn(next, key) && (Object.is(left, right) || (left !== null && right !== null
        && typeof left === 'object' && typeof right === 'object' && JSON.stringify(toRaw(left)) === JSON.stringify(right)))
    })
  })
}

export async function loadGalleryStorageAction({
  galleryLoading,
  galleryIndexLoading,
  galleryError,
  history,
  projects,
}: Pick<ReturnType<typeof useGalleryWorkspace>, 'galleryLoading' | 'galleryIndexLoading' | 'galleryError' | 'history' | 'projects'>): Promise<void> {
  cancelGalleryStorageLoad(history)
  const controller = new AbortController()
  loadControllers.set(history, controller)
  const version = (loadVersions.get(history) || 0) + 1
  loadVersions.set(history, version)
  const isCurrent = () => !controller.signal.aborted && loadVersions.get(history) === version
  galleryLoading.value = !history.value.length && !projects.value.length
  galleryError.value = ''
  galleryIndexLoading.value = true
  function publish(snapshot: ArtworkLibrarySnapshot) {
    if (!isCurrent()) return
    if (!unchangedRecords(history.value, snapshot.history)) history.value = snapshot.history
    const nextProjects = galleryProjects(snapshot.projects)
    if (!unchangedRecords(projects.value, nextProjects)) projects.value = nextProjects
    galleryLoading.value = false
  }
  try {
    const snapshot = await artworkRepository.readLibrarySnapshot()
    publish(snapshot)
  } catch (error) {
    if (isCurrent()) galleryError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (loadVersions.get(history) === version) {
      galleryLoading.value = false
      galleryIndexLoading.value = false
      if (loadControllers.get(history) === controller) loadControllers.delete(history)
    }
  }
}
