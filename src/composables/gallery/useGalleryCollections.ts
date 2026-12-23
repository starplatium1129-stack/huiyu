import { galleryText as g } from '@/i18n/gallery'
import { computed, nextTick, onDeactivated, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { GalleryCatalog } from '@/application/artwork/galleryQuery'
import { normalizeSmartAlbumRule, parseSmartAlbumRule, SmartAlbumConflictError, type SmartAlbumDraft, type SmartAlbumFields, type SmartAlbumRule } from '@/application/artwork/smartAlbums'
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkRecord } from '@/types/artwork'
import { confirmAction } from '@/composables/useConfirm'
import { registerMaintenanceParticipant } from '@/platform/maintenanceParticipants'
import { storageWriteMessage } from '@/utils/storageKeys'
import { useAlbumNavigation } from './useAlbumNavigation'
import {
  artworkCharacterIds,
  beginGalleryProjectRead,
  captureGallerySource,
  createSmartAlbumMatcher,
  galleryProjects,
  publishGalleryProjectChange,
  smartAlbumSummary,
  UNASSIGNED_CHARACTER_ID,
  type GalleryProject,
} from './galleryStorage'
import { artworkIdKey, characterName as artworkCharacterName, safeImageUrl, searchHaystack } from './galleryHelpers'
import type { useGalleryWorkspace } from './useGalleryWorkspace'
import { tComposablesGallery } from '@/i18n/composablesGallery'

export interface GalleryProjectAlbum {
  id: string
  title: string
  count: number
  countPending: boolean
  covers: { id: string | number; src: string }[]
  kind: 'manual' | 'smart' | 'character'
  characterId?: string
  ruleSummary?: string
}

interface AlbumMembership extends Omit<GalleryProjectAlbum, 'count' | 'countPending' | 'covers'> {
  count?: number
  items: ArtworkRecord[]
}

function useGalleryRulePreview(enabled: () => boolean, open: Ref<boolean>, rule: Ref<SmartAlbumRule>, revision: () => unknown) {
  const items = shallowRef<ArtworkRecord[]>([]), total = ref(0), loading = ref(false), error = ref('')
  let controller: AbortController | null = null, timer: ReturnType<typeof setTimeout> | undefined, version = 0
  function stop() { version++; clearTimeout(timer); controller?.abort(); controller = null; loading.value = false }
  watch(() => [enabled(), open.value, JSON.stringify(rule.value), revision()], () => {
    stop(); items.value = []; total.value = 0; error.value = ''
    if (!enabled() || !open.value) return
    loading.value = true
    timer = setTimeout(() => {
      const source = captureGallerySource(), current = version, abort = new AbortController(); controller = abort
      void source.repository.readGalleryPage!({ rule: JSON.parse(JSON.stringify(rule.value)) }, null, abort.signal, 3).then(page => {
        if (current === version && source.isCurrent()) { items.value = page.items; total.value = page.total }
      }).catch(cause => {
        if (current === version && source.isCurrent()) error.value = cause instanceof Error ? cause.message : String(cause)
      }).finally(() => { source.release(); if (current === version) { loading.value = false; controller = null } })
    }, 180)
  }, { immediate: true })
  onDeactivated(stop); onScopeDispose(stop)
  return { items, total, loading, error }
}

/** Project covers only borrow the workspace's cache; it owns loading and Blob URL disposal. */
function useGalleryProjectAlbums(options: {
  projects: Readonly<Ref<readonly GalleryProject[]>>
  history: Readonly<Ref<readonly ArtworkRecord[]>>
  indexComplete: Readonly<Ref<boolean>>
  thumbUrls: ReadonlyMap<string, string>
  cardUrls: ReadonlyMap<string, string>
  catalog?: Readonly<Ref<GalleryCatalog | null>>
  characterName?: (id: string) => string
}) {
  const records = computed(() => new Map(options.history.value.map(item => [artworkIdKey(item.id), item])))
  const sortedHistory = computed(() => [...records.value.values()]
    .sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a)))
  const smartRules = computed(() => {
    const rules = new Map<GalleryProject, SmartAlbumRule>()
    for (const project of options.projects.value) {
      if (!Object.hasOwn(project, 'smartRule')) continue
      const rule = parseSmartAlbumRule(project.smartRule)
      if (rule) rules.set(project, rule)
    }
    return rules
  })
  const searching = computed(() => [...smartRules.value.values()].some(rule => Boolean(rule.search)))
  const searchIndex = computed(() => searching.value
    ? new Map(options.history.value.map(item => [item, searchHaystack(item)])) : null)
  const catalogRecords = computed(() => new Map(options.catalog?.value?.covers.map(item => [artworkIdKey(item.id), item])))
  const projectsById = computed(() => {
    const index = new Map<string, GalleryProject>()
    for (const project of options.projects.value) if (!index.has(project.id)) index.set(project.id, project)
    return index
  })

  function catalogItems(ids: Array<string | number>) {
    const records = catalogRecords.value
    return ids.flatMap(id => { const record = records.get(artworkIdKey(id)); return record ? [record] : [] })
  }
  // Membership only tracks library metadata; thumbnail arrival cannot rescan prompt bodies.
  const projectMembers = computed<AlbumMembership[]>(() => {
    const projects = options.projects.value
    if (options.catalog?.value) return options.catalog.value.albums.flatMap(album => {
      const project = projectsById.value.get(album.id)
      if (!project || !album.count && !project.smartRule) return []
      return [{ id: project.id, title: project.title, kind: project.smartRule ? 'smart' as const : 'manual' as const, count: album.count,
        ...(project.smartRule ? { ruleSummary: smartAlbumSummary(project.smartRule, options.characterName) } : {}), items: catalogItems(album.coverIds) }]
    }).sort((a, b) => (b.items[0] ? artworkTimestamp(b.items[0]) : 0) - (a.items[0] ? artworkTimestamp(a.items[0]) : 0))
    const index = searchIndex.value
    return projects.flatMap((project): AlbumMembership[] => {
      const rule = smartRules.value.get(project)
      if (Object.hasOwn(project, 'smartRule')) {
        if (!rule) return []
        const matches = createSmartAlbumMatcher(rule, projects)
        return [{ id: project.id, title: project.title, kind: 'smart',
          ruleSummary: smartAlbumSummary(rule, options.characterName),
          items: sortedHistory.value.filter(item => matches(item, index?.get(item))) }]
      }
      // Missing members are only stale once the complete library has arrived.
      const items = [...new Set(project.history_ids.map(artworkIdKey))]
        .map(id => records.value.get(id))
        .filter((item): item is ArtworkRecord => Boolean(item))
        .sort((a, b) => artworkTimestamp(b) - artworkTimestamp(a))
      if (!items.length && (options.indexComplete.value || !project.history_ids.length)) return []
      return [{ id: project.id, title: project.title, kind: 'manual', items }]
    }).sort((a, b) => (b.items[0] ? artworkTimestamp(b.items[0]) : 0) - (a.items[0] ? artworkTimestamp(a.items[0]) : 0))
  })
  const characterMembers = computed<AlbumMembership[]>(() => {
    if (options.catalog?.value) return options.catalog.value.characters.map<AlbumMembership>(album => ({ id: `character:${encodeURIComponent(album.id)}`,
      title: album.id === UNASSIGNED_CHARACTER_ID ? tComposablesGallery('gsUnassigned') : options.characterName?.(album.id) || artworkCharacterName(album.id, undefined, []),
      kind: 'character', characterId: album.id, count: album.count, items: catalogItems(album.coverIds) })).sort((a, b) => (b.items[0] ? artworkTimestamp(b.items[0]) : 0) - (a.items[0] ? artworkTimestamp(a.items[0]) : 0))
    const groups = new Map<string, ArtworkRecord[]>()
    for (const item of sortedHistory.value) {
      const identities = artworkCharacterIds(item)
      for (const id of identities.length ? identities : [UNASSIGNED_CHARACTER_ID]) {
        const items = groups.get(id) || []
        items.push(item)
        groups.set(id, items)
      }
    }
    return [...groups].map(([id, items]): AlbumMembership => ({ id: `character:${encodeURIComponent(id)}`,
      title: id === UNASSIGNED_CHARACTER_ID ? tComposablesGallery('gsUnassigned')
        : options.characterName?.(id) || artworkCharacterName(id, undefined, []),
      kind: 'character', characterId: id, items }))
  })
  // Thumbnail demand depends on membership, never on arrivals in the borrowed cache.
  function resolvePreviewItems(section: 'characters' | 'albums', visibleIds: readonly string[]) {
    const visible = new Set(visibleIds)
    const ids = new Set((section === 'characters' ? characterMembers.value : projectMembers.value)
      .filter(album => visible.has(album.id)).flatMap(album => album.items.slice(0, 3).map(item => item.id)))
    return (options.catalog?.value?.covers || options.history.value).filter(item => ids.has(item.id))
  }
  function decorate(album: AlbumMembership): GalleryProjectAlbum {
    const { items, ...metadata } = album
    // Counts and character options do not need covers. Defer cache reads (and
    // their reactive subscriptions) until an album actually renders its covers.
    const covers = computed(() => {
      const result: GalleryProjectAlbum['covers'] = []
      for (const item of items) {
        const cached = options.thumbUrls.get(String(item.id)) || options.cardUrls.get(String(item.id)) || ''
        const src = /^(blob:|data:image\/)/.test(cached) ? cached : safeImageUrl(cached)
        if (src) result.push({ id: item.id, src })
        if (result.length === 3) break
      }
      return result
    })
    return { ...metadata, count: album.count ?? items.length, countPending: !options.indexComplete.value, get covers() { return covers.value } }
  }
  const albums = computed(() => projectMembers.value.map(decorate))
  const characterAlbums = computed(() => characterMembers.value.map(decorate))
  return { albums, characterAlbums, resolvePreviewItems }
}

type Workspace = ReturnType<typeof useGalleryWorkspace>
type Options = Pick<Workspace, 'history' | 'projects' | 'thumbUrls' | 'cardUrls' | 'characterName' | 'characterFilter' | 'projectFilter'
  | 'galleryLoading' | 'galleryIndexLoading' | 'galleryError' | 'tagFilter' | 'searchQuery' | 'favoriteOnly' | 'resetGalleryFilters' | 'collectionPreviewItems' | 'showToast'
  | 'trashMode' | 'selectMode' | 'toggleSelectMode' | 'galleryCatalog'>

export function useGalleryCollections(options: Options) {
  const indexComplete = computed(() => !options.galleryLoading.value && !options.galleryIndexLoading.value && !options.galleryError.value)
  const { albums, characterAlbums, resolvePreviewItems } = useGalleryProjectAlbums({ ...options, catalog: options.galleryCatalog, indexComplete })
  const albumSection = ref<'characters' | 'albums'>('albums')
  const visibleAlbumIds = ref<string[]>([])
  const selection = computed({
    get: () => options.projectFilter.value || (options.characterFilter.value ? `character:${encodeURIComponent(options.characterFilter.value)}` : ''),
    set: (id: string) => {
      options.characterFilter.value = id.startsWith('character:') ? decodeURIComponent(id.slice(10)) : ''
      options.projectFilter.value = id.startsWith('character:') ? '' : id
    },
  })
  const navigation = useAlbumNavigation(selection, albumSection)
  const route = useRoute(), router = useRouter()
  watch(() => route.query.fromArtwork, entry => {
    if (route.path !== '/gallery' || typeof entry !== 'string') return
    navigation.albumsOpen.value = false
    options.trashMode.value = false
    if (options.selectMode.value) options.toggleSelectMode()
    const query = { ...route.query }; delete query.fromArtwork
    void router.replace({ path: route.path, query, hash: route.hash }).catch(() => {})
  }, { immediate: true })
  const selectedProject = computed(() => options.projects.value.find(project => project.id === options.projectFilter.value))
  const collectionTitle = computed(() => selectedProject.value?.title || (options.characterFilter.value === UNASSIGNED_CHARACTER_ID
    // i18n-ignore: internal album title seed preserved verbatim
    ? '未标注角色' : options.characterFilter.value ? options.characterName(options.characterFilter.value) : '作品展墙'))
  // Display-only: the original collectionTitle also seeds new album names.
  const displayCollectionTitle = computed(() => selectedProject.value?.title || (options.characterFilter.value === UNASSIGNED_CHARACTER_ID
    ? g('unassignedCharacter') : options.characterFilter.value ? options.characterName(options.characterFilter.value) : g('galleryWall')))
  const manualProjects = computed(() => options.projects.value.filter(project => !project.smartRule))
  const characterOptions = computed(() => characterAlbums.value.map(album => ({ value: album.characterId!, label: `${album.title} · ${album.countPending ? tComposablesGallery('gcCountPending') : album.count}` })))
  const currentSmartRule = computed(() => selectedProject.value?.smartRule)
  const editorOpen = ref(false), saving = ref(false), error = ref('')
  const editing = ref<GalleryProject | null>(null)
  const editorTitle = ref(''), editorRule = ref<SmartAlbumRule>(blankRule())
  let draftId = ''
  let editorBaseline: SmartAlbumFields | null = null
  let editorSource: ReturnType<typeof captureGallerySource> | null = null
  let disposed = false
  let viewRevision = 0
  const isCurrentView = (revision: number) => !disposed && revision === viewRevision
  function blankRule(): SmartAlbumRule {
    return { characterId: '', tags: [], tagMatch: 'all', favoriteOnly: false, search: '', projectId: '' }
  }
  function releaseEditorSource() { editorSource?.release(); editorSource = null }
  watch(editorOpen, open => { if (!open && !saving.value) releaseEditorSource() }, { flush: 'sync' })
  function newSmartAlbum() {
    if (saving.value) return
    releaseEditorSource(); editorSource = captureGallerySource(); editorBaseline = null
    editing.value = null; draftId = `smart-${crypto.randomUUID()}`; error.value = ''
    editorRule.value = { characterId: options.characterFilter.value, tags: options.tagFilter.value ? [options.tagFilter.value] : [],
      tagMatch: 'all', favoriteOnly: options.favoriteOnly.value, search: options.searchQuery.value,
      projectId: selectedProject.value && !selectedProject.value.smartRule ? selectedProject.value.id : '' }
    // i18n-ignore: default smart album name suffix seed
    editorTitle.value = options.characterFilter.value ? `${collectionTitle.value}${options.tagFilter.value ? ` · ${options.tagFilter.value}` : '精选'}`
      : options.tagFilter.value || ''
    editorOpen.value = true
  }
  function editSmartAlbum(id: string) {
    if (saving.value) return
    const project = options.projects.value.find(value => value.id === id && value.smartRule)
    if (!project?.smartRule) return
    releaseEditorSource(); editorSource = captureGallerySource()
    editorBaseline = { title: project.title, rule: normalizeSmartAlbumRule(project.smartRule) }
    editing.value = project; draftId = project.id; error.value = ''
    editorTitle.value = project.title; editorRule.value = normalizeSmartAlbumRule(project.smartRule)
    editorOpen.value = true
  }
  const previewSearching = computed(() => editorOpen.value && !!editorRule.value.search.trim())
  const previewSearchIndex = computed(() => previewSearching.value
    ? new Map(options.history.value.map(item => [item, searchHaystack(item)])) : null)
  watch(previewSearching, searching => { if (!searching) void previewSearchIndex.value }, { flush: 'sync' })
  const remotePreview = useGalleryRulePreview(() => !!options.galleryCatalog.value, editorOpen, editorRule, () => [options.galleryCatalog.value, options.projects.value]);
  const previewCount = computed(() => options.galleryCatalog.value ? remotePreview.total.value : previewItems.value.length);
  const previewLoading = computed(() => options.galleryCatalog.value ? remotePreview.loading.value : options.galleryLoading.value || options.galleryIndexLoading.value);
  const previewError = computed(() => options.galleryCatalog.value ? remotePreview.error.value : options.galleryError.value);
  const previewItems = computed(() => {
    if (options.galleryCatalog.value) return remotePreview.items.value
    if (!editorOpen.value) return []
    const matches = createSmartAlbumMatcher(editorRule.value, options.projects.value)
    const index = previewSearchIndex.value
    return options.history.value.filter(item => matches(item, index?.get(item)))
  })
  const previewCovers = computed(() => previewItems.value.slice(0, 3).map(item => {
    const cached = options.thumbUrls.get(String(item.id)) || options.cardUrls.get(String(item.id)) || ''
    return { id: item.id, src: /^(blob:|data:image\/)/.test(cached) ? cached : safeImageUrl(cached) }
  }))
  // Read only album representatives while the wall is hidden, through its existing thumbnail owner.
  const albumPreviewItems = computed(() => resolvePreviewItems(albumSection.value, visibleAlbumIds.value))
  const syncPreviews = computed(() => editorOpen.value ? previewItems.value.slice(0, 3) : navigation.albumsOpen.value ? albumPreviewItems.value : null)
  async function openCollection(id: string) {
    options.resetGalleryFilters()
    await navigation.openAlbum(id)
  }
  function showOverview(section: 'characters' | 'albums') {
    albumSection.value = section
    return navigation.showAlbums()
  }
  async function showAllWorks() {
    options.resetGalleryFilters()
    await navigation.showImages()
  }
  async function refreshProjects(source: ReturnType<typeof captureGallerySource>) {
    if (disposed || !source.isCurrent()) return
    const read = beginGalleryProjectRead(options.projects, source, () => !disposed)
    try { read.publish(galleryProjects(await source.repository.readProjects())) }
    finally { read.finish() }
  }
  async function save() {
    if (saving.value || !editorOpen.value || !editorSource) return
    const revision = viewRevision
    const source = editorSource
    if (!source.isCurrent()) {
      error.value = tComposablesGallery('gcConnChangedKeep')
      return
    }
    const ownsView = () => isCurrentView(revision) && source.isCurrent()
    saving.value = true; error.value = ''
    try {
      if (editing.value && !editorBaseline) throw new Error(tComposablesGallery('gcMissingBaseline'))
      const draft: SmartAlbumDraft = { id: draftId, title: editorTitle.value, rule: normalizeSmartAlbumRule(editorRule.value),
        ...(editing.value ? { mode: 'edit', baseline: editorBaseline! } : { mode: 'create' }) }
      const saved = await source.repository.saveSmartAlbum(draft)
      // Publish the authoritative current state, including a no-write equal-state retry.
      const project = galleryProjects([saved])[0]
      if (!project) throw new Error(tComposablesGallery('gcSaveRespInvalid'))
      if (disposed || !source.isCurrent()) return
      publishGalleryProjectChange(options.projects, source, project.id, project)
      // Persistence survives KeepAlive deactivation; old UI work must not navigate a newer visit.
      if (!ownsView()) return
      editorOpen.value = false
      albumSection.value = 'albums'
      await openCollection(project.id)
      if (!ownsView()) return
      options.showToast(tComposablesGallery('gcSmartSynced'), 'success')
    } catch (cause) {
      if (isCurrentView(revision) && editorSource === source) error.value = !source.isCurrent()
        ? tComposablesGallery('gcConnChangedKeep')
        : cause instanceof SmartAlbumConflictError ? cause.message : storageWriteMessage(cause, tComposablesGallery('gcSmartLabel'))
      // Only the list advances: keep this editor's input and opening baseline intact.
      if (cause instanceof SmartAlbumConflictError) await refreshProjects(source).catch(() => {})
    } finally { saving.value = false; if (!editorOpen.value || disposed) releaseEditorSource() }
  }
  async function removeSmartAlbum(id: string) {
    const project = options.projects.value.find(value => value.id === id && value.smartRule)
    if (!project?.smartRule || saving.value) return
    const removal = { id, baseline: { title: project.title, rule: normalizeSmartAlbumRule(project.smartRule) } }
    const revision = viewRevision
    const source = captureGallerySource()
    const ownsView = () => isCurrentView(revision) && source.isCurrent()
    let admitted = false
    try {
      const confirmed = await confirmAction({ title: tComposablesGallery('gcRemoveTitle'), message: tComposablesGallery('gcRemoveMsg', { title: project.title }), confirmLabel: tComposablesGallery('gcRemoveConfirm'), danger: false })
      if (!confirmed || !ownsView() || saving.value) return
      if (options.projects.value.find(value => value.id === id) !== project) {
        options.showToast(tComposablesGallery('gcAlbumChangedRemove'), 'warning')
        return
      }
      admitted = true; saving.value = true
      const result = await source.repository.deleteSmartAlbum(removal)
      if (disposed || !source.isCurrent()) return
      publishGalleryProjectChange(options.projects, source, id, null)
      if (!ownsView()) return
      if (options.projectFilter.value === id) options.resetGalleryFilters()
      options.showToast(result.deleted ? tComposablesGallery('gcRemoved') : tComposablesGallery('gcAlreadyGone'), 'success')
      await nextTick()
      if (ownsView()) navigation.albumRoot.value?.focus({ preventScroll: true })
    } catch (cause) {
      if (ownsView()) options.showToast(cause instanceof SmartAlbumConflictError ? cause.message : storageWriteMessage(cause, tComposablesGallery('gcSmartLabel')), 'error')
      if (admitted) await refreshProjects(source).catch(() => {})
    } finally { source.release(); if (admitted) saving.value = false }
  }
  const releaseMaintenance = registerMaintenanceParticipant(() => {
    if (saving.value || editorOpen.value) throw new Error('OPEN_GALLERY_ALBUM_EDITOR')
  })
  onDeactivated(() => { viewRevision++; editorOpen.value = false })
  onScopeDispose(() => { disposed = true; releaseEditorSource(); releaseMaintenance() })
  return { ...navigation, selection, albums, characterAlbums, albumSection, visibleAlbumIds, collectionTitle: displayCollectionTitle, manualProjects, characterOptions,
    currentSmartRule, previewCount, previewLoading, previewError, editorOpen, editorTitle, editorRule, editing, saving, error, previewItems, previewCovers, syncPreviews,
    newSmartAlbum, editSmartAlbum, removeSmartAlbum, save, openCollection, showOverview, showAllWorks }
}
