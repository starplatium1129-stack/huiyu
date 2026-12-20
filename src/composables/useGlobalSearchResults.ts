import { uiNumber } from '@/i18n/uiNumbers'
import { searchText as t, searchAliases, type SearchAliasKey } from '@/i18n/search'
import { shellText } from '@/i18n/shell'
import { uiLocale } from '@/i18n/runtime'
import { catalogApi, type CatalogKind, type CatalogSummary } from '@/api/catalogApi'
import { computed, toValue, nextTick, onMounted, onScopeDispose, onUnmounted, ref, shallowRef, watch, type Ref } from 'vue'
import { isNavigationFailure, NavigationFailureType, useRoute, useRouter } from 'vue-router'
import type { ArchiveIconName } from '@/components/visual/ArchiveIcon.vue'
import { useSceneStore } from '@/stores/sceneStore'
import { useFocusTrap } from '@/composables/useFocusTrap'
import { useGlobalSearchRequest, type SearchOpenSource } from '@/router/navigationRequests'
import { useToast } from '@/composables/useToast'
import { artworkRepository } from '@/storage/artworkRepository'
import { onRuntimeChange } from '@/platform/desktop/connection'
import { imageMediaSession } from '@/platform/imageMediaSession'
import { artworkTimestamp } from '@/application/artwork/artworkRepository'
import type { ArtworkSearchSummary } from '@/types/artwork'
import { artworkContinueTarget } from '@/utils/artworkNavigation'
import { isLocalStudioHost } from '@/platform/desktop/hostApi'
import { runtimeResourceIdentity } from '@/platform/runtimeUrl'

const kinds = ['character', 'outfit', 'scene', 'blueprint'] as const satisfies readonly CatalogKind[]
export type SearchCatalogKind = typeof kinds[number]
const pageSize = 8
interface CatalogSearchGroup {
  id: SearchCatalogKind
  items: GlobalSearchResult[]
  total: number
  page: number
  version: number
  loadingMore: boolean
}
function target(item: CatalogSummary): string {
  const query = new URLSearchParams()
  if (item.kind === 'character') return '/character?' + new URLSearchParams({ character: item.id })
  if (item.kind === 'scene') query.set('scene', item.id)
  else {
    query.set('popular', item.characterId)
    if (item.kind === 'blueprint') query.set('blueprint', item.id)
    if (item.kind === 'outfit') query.set('outfit', item.id.slice(item.characterId.length + 1))
  }
  return '/prompt-builder?' + query
}
function result(item: CatalogSummary): GlobalSearchResult {
  return { key: `${item.kind}:${item.id}`, path: target(item), label: item.title || item.id,
    icon: item.kind === 'character' ? 'character' : 'scene',
    meta: [item.characterId, item.category].filter(Boolean).join(' · ') }
}
function label(kind: SearchCatalogKind, shown: number, total: number) {
  const name = t(kind)
  return shown < total ? t('groupRange', { name, shown: uiNumber(shown), total: uiNumber(total) }) : t('groupCount', { name, count: uiNumber(total) })
}
function useCatalogSearch(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>, version: () => number) {
  const groups = shallowRef<CatalogSearchGroup[]>([])
  const loading = ref(false), error = shallowRef<string | (() => string)>(''), moreError = shallowRef<string | (() => string)>('')
  let request: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined
  const moreRequests = new Map<SearchCatalogKind, AbortController>()
  function reset() {
    clearTimeout(timer); request?.abort(); request = undefined
    for (const controller of moreRequests.values()) controller.abort()
    moreRequests.clear(); loading.value = false; error.value = ''; moreError.value = ''; groups.value = []
  }
  function search() {
    reset()
    const text = query.value.trim()
    if (!open.value || !text) return
    const controller = new AbortController(); request = controller; loading.value = true
    timer = setTimeout(async () => {
      try {
        let revision: number | undefined
        const pages = await Promise.allSettled(kinds.map(async id => {
          const page = await catalogApi.query({ kind: id, search: text, sort: 'relevance', pageSize }, controller.signal)
          if (request !== controller || controller.signal.aborted) return
          if (revision !== undefined && page.version !== revision) {
            // Never leave old and new catalogue revisions selectable together.
            reset()
            error.value = () => t('catalogChanged')
            return
          }
          revision = page.version
          if (!page.items.length) return
          const items = page.items.map(result)
          const group: CatalogSearchGroup = { id, items,
            total: page.total, page: page.page, version: page.version, loadingMore: false }
          // Preserve an already published group's pagination and stable order.
          groups.value = [...groups.value, group].sort((a, b) => kinds.indexOf(a.id) - kinds.indexOf(b.id))
        }))
        if (request !== controller || controller.signal.aborted) return
        error.value = pages.some(page => page.status === 'rejected') ? () => t('catalogPartial') : ''
      } catch (cause) { if (request === controller && !controller.signal.aborted) error.value = cause instanceof Error ? cause.message : () => t('catalogUnavailable') }
      finally { if (request === controller) { request = undefined; loading.value = false } }
    }, 150)
  }
  async function loadMore(kind: SearchCatalogKind) {
    const group = groups.value.find(item => item.id === kind)
    if (!open.value || !group || group.items.length >= group.total || moreRequests.has(kind)) return
    const controller = new AbortController(), text = query.value.trim()
    moreError.value = ''
    moreRequests.set(kind, controller)
    groups.value = groups.value.map(item => item.id === kind ? { ...item, loadingMore: true } : item)
    try {
      const page = await catalogApi.query({ kind, search: text, sort: 'relevance', page: group.page + 1, pageSize }, controller.signal)
      if (moreRequests.get(kind) !== controller || controller.signal.aborted) return
      if (page.version !== group.version) {
        // Other first pages and pagination requests may still carry the old revision.
        reset()
        error.value = () => t('catalogUpdated')
        return
      }
      groups.value = groups.value.map(item => {
        if (item.id !== kind) return item
        const items = [...item.items, ...page.items.map(result)]
        return { ...item, items, total: page.total, page: page.page }
      })
    } catch {
      if (moreRequests.get(kind) === controller && !controller.signal.aborted) moreError.value = () => t('moreFailed', { name: t(kind) })
    } finally {
      if (moreRequests.get(kind) === controller) {
        moreRequests.delete(kind)
        groups.value = groups.value.map(item => item.id === kind ? { ...item, loadingMore: false } : item)
      }
    }
  }
  watch([open, query, version, runtimeResourceIdentity], search, { flush: 'sync' })
  onScopeDispose(reset)
  const localizedGroups = computed(() => groups.value.map(group => ({ ...group, name: t(group.id), label: label(group.id, group.items.length, group.total) })))
  return { groups: localizedGroups, loading, error: computed(() => [toValue(error.value), toValue(moreError.value)].filter(Boolean).join(' ')), search, loadMore }
}

function indexArtworkSearch(records: readonly ArtworkSearchSummary[]) {
  return records.map(item => ({
    id: String(item.id),
    title: String(item.sceneTitle || item.title || item.scene || ''),
    size: item.size,
    timestamp: artworkTimestamp(item),
  })).sort((a, b) => b.timestamp - a.timestamp)
}

function useGlobalSearchWorks(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>) {
  const works = shallowRef<ReturnType<typeof indexArtworkSearch> | null>(null)
  const controller = shallowRef<AbortController | null>(null)
  const readFailed = ref(false)
  const worksError = computed(() => readFailed.value ? t('worksUnavailable') : '')
  const worksLoading = computed(() => controller.value !== null)
  let timer: ReturnType<typeof setTimeout> | undefined

  function resetWorks() {
    clearTimeout(timer)
    controller.value?.abort()
    controller.value = null
    works.value = null
    readFailed.value = false
  }

  function loadWorks() {
    resetWorks()
    if (!open.value || !query.value.trim()) return
    const request = new AbortController()
    controller.value = request
    const text = query.value
    timer = setTimeout(async () => {
      try {
        const raw = await artworkRepository.searchArtworks(text, AbortSignal.any([request.signal, AbortSignal.timeout(35_000)]))
        if (request.signal.aborted) return
        works.value = indexArtworkSearch(raw)
      } catch {
        if (!request.signal.aborted) readFailed.value = true
      } finally {
        if (controller.value === request) controller.value = null
      }
    }, 150)
  }

  const source = shallowRef(imageMediaSession())
  const stopRuntime = onRuntimeChange(() => { source.value = imageMediaSession() })
  watch(imageMediaSession, session => { source.value = session }, { flush: 'sync' })
  watch([open, query, source], loadWorks, { flush: 'sync' })
  onScopeDispose(() => { stopRuntime(); resetWorks() })
  return { works, worksError, worksLoading, retryWorks: loadWorks }
}

interface SearchPanelOptions {
  panelEl: Ref<HTMLElement | null>
  inputEl: Ref<HTMLInputElement | null>
  initial: {
    initialSource?: SearchOpenSource
    initialTrigger?: HTMLElement | null
    initialPath?: string
    initialCloseRequest: number
  }
}

/** Owns the search surface, keyboard requests and asynchronous navigation handoff. */
export function useGlobalSearchPanel(options: SearchPanelOptions) {
  const { panelEl, inputEl } = options
  const router = useRouter(), route = useRoute(), toast = useToast()
  const open = ref(false), query = ref('')
  const triggerSource = ref<SearchOpenSource>('keyboard')
  let previousActiveElement: HTMLElement | null = null
  let navigationRequest = 0

  async function navigate(item: GlobalSearchResult) {
    if (!open.value) return
    const origin = previousActiveElement, path = route.fullPath, request = ++navigationRequest
    const closing = closeRequest.value, session = imageMediaSession()
    close(false)
    async function restoreFocus() {
      await nextTick()
      if (request !== navigationRequest || open.value || route.fullPath !== path || document.activeElement !== document.body
        || !origin?.isConnected || origin.matches(':disabled') || origin.closest('[inert], [hidden]')
        || !origin.getClientRects().length || document.querySelector('dialog:modal')) return
      const visibility = getComputedStyle(origin).visibility
      if (visibility !== 'hidden' && visibility !== 'collapse') origin.focus({ preventScroll: true })
    }
    let target: string
    if ('artworkId' in item) {
      const current = () => request === navigationRequest && closeRequest.value === closing
        && route.fullPath === path && imageMediaSession() === session
      try {
        const artwork = await artworkRepository.readArtwork(item.artworkId, AbortSignal.timeout(35_000))
        if (!current()) return
        if (!artwork) { toast.error(() => t('workRemoved')); await restoreFocus(); return }
        target = artworkContinueTarget(artwork).to
      } catch {
        if (current()) { toast.error(() => t('workFailed')); await restoreFocus() }
        return
      }
    } else target = item.path
    try {
      const failure = await router.push(target)
      if (!isNavigationFailure(failure, NavigationFailureType.aborted | NavigationFailureType.duplicated)) return
      // Release the search/confirmation focus trap before returning to this page.
      await restoreFocus()
    } catch {
      // Router onError already exposes the existing route-recovery banner.
      // A rejected or superseded navigation must not reclaim another surface's focus.
    }
  }

  function openPanel(source: 'keyboard' | 'pointer' = 'keyboard', trigger = document.activeElement as HTMLElement | null) {
    // Global navigation must not open an inert body portal underneath a modal editor.
    if (!open.value && (document.querySelector('dialog:modal') || document.activeElement?.closest('[aria-modal="true"]'))) return
    navigationRequest++
    previousActiveElement = trigger
    triggerSource.value = source
    open.value = true
    query.value = ''
    const path = route.fullPath
    void nextTick(() => { if (open.value && route.fullPath === path) inputEl.value?.focus({ preventScroll: true }) })
  }

  function close(restoreFocus = true) {
    if (!restoreFocus) {
      returnFocus.value = null
      const active = document.activeElement
      if (active instanceof HTMLElement && panelEl.value?.contains(active)) active.blur()
    }
    open.value = false
    const previous = previousActiveElement, path = route.fullPath, closing = panelEl.value
    previousActiveElement = null
    if (restoreFocus && previous) void nextTick(() => {
      const active = document.activeElement
      if (!open.value && route.fullPath === path && previous.isConnected && !document.querySelector('dialog:modal')
        && (active === document.body || closing?.contains(active))) previous.focus({ preventScroll: true })
    })
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
    const target = event.target as HTMLElement | null
    const isInput = /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '') || target?.isContentEditable === true

    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      if (event.repeat) return
      if (open.value) { close() } else { openPanel('keyboard') }
      return
    }

    if (event.key === '/' && !isInput && !open.value) {
      event.preventDefault()
      openPanel('keyboard')
    }
  }

  const { returnFocus } = useFocusTrap(panelEl, () => open.value, {
    onEscape: close,
    initialFocus: inputEl,
    lockScroll: false,
  })

  watch(() => route.fullPath, () => close(false), { flush: 'sync' })
  const { openRequest, openSource, closeRequest } = useGlobalSearchRequest()
  watch(closeRequest, () => close(false), { flush: 'sync' })
  watch(openRequest, () => { if (openRequest.value) openPanel(openSource.value) })

  onMounted(() => {
    document.addEventListener('keydown', onKeydown)
    if (options.initial.initialSource && options.initial.initialCloseRequest === closeRequest.value
      && (!options.initial.initialPath || options.initial.initialPath === route.fullPath)) openPanel(options.initial.initialSource, options.initial.initialTrigger)
  })
  onUnmounted(() => {
    navigationRequest++
    document.removeEventListener('keydown', onKeydown)
  })

  return { open, query, triggerSource, close, navigate }
}

interface SearchItem {
  id: string
  label: () => string
  icon: ArchiveIconName
  path: string
  hint?: string
  aliases: SearchAliasKey
}
interface SceneItem { path: string; id: string; title: string; meta: string; keywords: string }
type GlobalSearchResult = {
  key: string
  icon: ArchiveIconName
  meta?: string
  label: string
} & ({ path: string } | { artworkId: string })

const PAGES: SearchItem[] = [
  { id: 'home', label: () => shellText('navHome'), icon: 'spark', path: '/', aliases: 'aliasHome' },
  { id: 'director', label: () => t('pageDraw'), icon: 'spark', path: '/prompt-builder', aliases: 'aliasDraw' },
  { id: 'studio-projects', label: () => t('pageProjects'), icon: 'folder', path: '/studio-projects', aliases: 'aliasProjects' },
  { id: 'video', label: () => shellText('video'), icon: 'play', path: '/video-studio', aliases: 'aliasVideo' },
  { id: 'scene', label: () => shellText('inspiration'), icon: 'scene', path: '/scene-explorer', aliases: 'aliasScenes' },
  { id: 'popular-scenes', label: () => shellText('characterScenes'), icon: 'scene', path: '/popular-scenes', aliases: 'aliasPopular' },
  { id: 'chat', label: () => shellText('room'), icon: 'chat', path: '/chat', aliases: 'aliasRoom' },
  { id: 'showcase', label: () => shellText('navLookbook'), icon: 'image', path: '/showcase', aliases: 'aliasLookbook' },
  { id: 'gallery', label: () => shellText('navWorks'), icon: 'gallery', path: '/gallery', aliases: 'aliasGallery' },
  { id: 'backup', label: () => t('pageBackup'), icon: 'download', path: '/gallery?panel=backup', aliases: 'aliasBackup' },
  { id: 'character', label: () => shellText('characters'), icon: 'character', path: '/character', aliases: 'aliasProfiles' },
  { id: 'lora', label: () => shellText('models'), icon: 'model', path: '/lora', aliases: 'aliasModels' },
  { id: 'manager', label: () => shellText('manager'), icon: 'manager', path: '/scene-manager', aliases: 'aliasManage' },
  { id: 'control', label: () => shellText('control'), icon: 'gear', path: '/control', aliases: 'aliasControl' },
  { id: 'guide', label: () => shellText('guide'), icon: 'book', path: '/guide', aliases: 'aliasGuide' },
]

const ACTIONS: SearchItem[] = [
  { id: 'draw', label: () => t('actionDraw'), icon: 'spark', path: '/prompt-builder', aliases: 'aliasActionDraw' },
  { id: 'video-create', label: () => t('actionVideo'), icon: 'play', path: '/studio-projects?tool=video', aliases: 'aliasActionVideo' },
  { id: 'browse', label: () => t('actionBrowse'), icon: 'scene', path: '/scene-explorer', aliases: 'aliasActionBrowse' },
  { id: 'popular', label: () => t('actionPopular'), icon: 'scene', path: '/popular-scenes', aliases: 'aliasActionPopular' },
  { id: 'works', label: () => t('actionWorks'), icon: 'gallery', path: '/gallery', aliases: 'aliasActionWorks' },
]

function describe(item: SearchItem) {
  const label = item.label()
  return { ...item, label, keywords: searchAliases(item.aliases).toLowerCase() }
}

/** Search data and request ownership are independent of listbox focus and navigation. */
export function useGlobalSearchResults(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>) {
  const sceneStore = useSceneStore()
  const local = isLocalStudioHost()
  const catalog = useCatalogSearch(computed(() => local && open.value), query, () => sceneStore.version)
  const scenes = shallowRef<SceneItem[]>([])
  const scenesLoading = ref(false), sceneReadFailed = ref(false)
  const scenesError = computed(() => sceneReadFailed.value ? t('sceneUnavailable') : '')
  let scenesReady = false, scenesRequest = 0
  const { works, worksError, worksLoading, retryWorks } = useGlobalSearchWorks(open, query)

  const queryTerms = computed(() => query.value.trim().toLowerCase().split(/\s+/).filter(Boolean))

  function match(keywords: string): boolean {
    return queryTerms.value.every(part => keywords.includes(part))
  }

  function takeMatches<T extends { keywords: string }>(items: readonly T[], limit: number): T[] {
    const terms = queryTerms.value
    if (!open.value || !terms.length) return []
    const result: T[] = []
    for (const item of items) {
      if (!terms.every(part => item.keywords.includes(part))) continue
      result.push(item)
      if (result.length === limit) break
    }
    return result
  }

  const pages = computed(() => PAGES.map(describe))
  const actions = computed(() => ACTIONS.map(describe))
  const filteredPages = computed(() => pages.value.filter(p => match(p.label.toLowerCase() + ' ' + p.keywords)))
  const filteredActions = computed(() => {
    const terms = queryTerms.value
    if (!terms.length) return actions.value
    return actions.value.filter(action => {
      // Prefer an existing page result for the same destination. A tool query
      // (e.g. ?tool=video) is a different destination from its parent page.
      if (filteredPages.value.some(page => page.path === action.path)) return false
      const aliases = action.keywords.split(' ')
      // Only explicit aliases like “逛” match a single character, not “一” or “的”.
      return terms.every(term => aliases.includes(term) || (term.length > 1 && action.label.toLowerCase().includes(term)))
    })
  })
  const filteredScenes = computed(() => takeMatches(scenes.value, 8))
  const filteredWorks = computed(() => (works.value ?? []).map(item => ({
    ...item, title: item.title || t('untitledWork'),
    meta: [item.timestamp ? new Date(item.timestamp).toLocaleDateString(uiLocale.value) : '', item.size].filter(Boolean).join(' · '),
  })))

  const resultGroups = computed<{ id: string; label: string; items: GlobalSearchResult[] }[]>(() => {
    const pages = { id: 'pages', label: t('pages'), items: filteredPages.value.map(item => ({
      key: `page:${item.id}`, path: item.path, label: item.label, icon: item.icon,
    })) }
    const actions = { id: 'actions', label: t('actions'), items: filteredActions.value.map(item => ({
      key: `action:${item.id}`, path: item.path, label: item.label, icon: item.icon, meta: item.hint,
    })) }
    if (!queryTerms.value.length) return [actions, pages]
    const groups = [pages, actions, ...(local ? catalog.groups.value : [
      { id: 'scenes', label: t('groupCount', { name: shellText('inspiration'), count: uiNumber(filteredScenes.value.length) }), items: filteredScenes.value.map(item => ({
        key: `scene:${item.id}`, path: item.path, label: item.title, icon: 'scene' as const, meta: item.meta,
      })) }]),
      { id: 'works', label: t('groupCount', { name: t('works'), count: uiNumber(filteredWorks.value.length) }), items: filteredWorks.value.map(item => ({
        key: `work:${item.id}`, artworkId: item.id, label: item.title, icon: 'gallery' as const, meta: item.meta,
      })) },
    ].filter(group => group.items.length)
    const exact = query.value.trim().toLowerCase()
    return groups.sort((a, b) => Number(b.items.some(item => item.label.trim().toLowerCase() === exact))
      - Number(a.items.some(item => item.label.trim().toLowerCase() === exact)))
  })
  const flat = computed(() => resultGroups.value.flatMap(group => group.items))
  const moreCatalogGroups = computed(() => local ? catalog.groups.value.filter(group => group.items.length < group.total) : [])

  function resetSceneRead() {
    scenesRequest++; scenesLoading.value = false; sceneReadFailed.value = false
  }
  async function loadScenes() {
    if (local) return
    if (scenesReady || scenesLoading.value || scenesError.value || !open.value || !queryTerms.value.length) return
    const request = ++scenesRequest
    scenesLoading.value = true; sceneReadFailed.value = false
    try {
      // Reuse shard caches without taking ownership of another page's scene list/error.
      const catalogue = await sceneStore.loadBrowserScenes('all')
      if (request !== scenesRequest || !open.value) return
      scenes.value = catalogue.scenes.map((scene) => {
        const s = scene as Record<string, unknown>
        return {
          id: String(s.id || ''),
          path: `/prompt-builder?scene=${encodeURIComponent(String(s.id || ''))}`,
          title: String(s.title || s.id || ''),
          meta: [String(s.category || ''), String(s.emotion || '')].filter(Boolean).join(' · '),
          keywords: [
            s.title, s.story, s.category, s.emotion, s.location, s.weather,
            Array.isArray(s.tags) ? (s.tags as string[]).join(' ') : '',
            s.char,
          ].filter(Boolean).join(' ').toLowerCase(),
        } satisfies SceneItem
      })
      scenesReady = true
    } catch {
      if (request === scenesRequest && open.value) sceneReadFailed.value = true
    } finally { if (request === scenesRequest) scenesLoading.value = false }
  }

  function retryScenes() { if (local) catalog.search(); else { sceneReadFailed.value = false; void loadScenes() } }
  watch([() => sceneStore.version, runtimeResourceIdentity], () => { resetSceneRead(); scenesReady = false; scenes.value = []; void loadScenes() }, { flush: 'sync' })
  watch(open, visible => { if (!visible) resetSceneRead() }, { flush: 'sync' })
  watch([query, open], () => {
    if (!open.value) return
    if (!queryTerms.value.length) resetSceneRead()
    else void loadScenes()
  })
  onScopeDispose(resetSceneRead)
  return { queryTerms, resultGroups, flat, moreCatalogGroups, loadMoreCatalog: catalog.loadMore,
    scenesLoading: local ? catalog.loading : scenesLoading,
    scenesError: local ? catalog.error : scenesError, worksLoading, worksError, retryScenes, retryWorks }
}
