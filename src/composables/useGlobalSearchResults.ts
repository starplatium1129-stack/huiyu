import { catalogApi, type CatalogKind, type CatalogSummary } from '@/api/catalogApi'
import { computed, nextTick, onMounted, onScopeDispose, onUnmounted, ref, shallowRef, watch, type Ref } from 'vue'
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
const labels = { character: '角色', outfit: '服装', scene: '场景', blueprint: '蓝图' }
const pageSize = 8
interface CatalogSearchGroup {
  id: SearchCatalogKind
  name: string
  label: string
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
  return `${labels[kind]} · ${shown < total ? `${shown} / ${total}` : total}`
}
function useCatalogSearch(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>, version: () => number) {
  const groups = shallowRef<CatalogSearchGroup[]>([])
  const loading = ref(false), error = ref(''), moreError = ref('')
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
            error.value = '目录在搜索期间更新，请重新读取。'
            return
          }
          revision = page.version
          if (!page.items.length) return
          const items = page.items.map(result)
          const group: CatalogSearchGroup = { id, name: labels[id], items, label: label(id, items.length, page.total),
            total: page.total, page: page.page, version: page.version, loadingMore: false }
          // Preserve an already published group's pagination and stable order.
          groups.value = [...groups.value, group].sort((a, b) => kinds.indexOf(a.id) - kinds.indexOf(b.id))
        }))
        if (request !== controller || controller.signal.aborted) return
        error.value = pages.some(page => page.status === 'rejected') ? '部分内容目录暂不可读，已显示其余结果。' : ''
      } catch (cause) { if (request === controller && !controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '内容目录暂不可读。' }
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
        error.value = '内容目录已更新，请重新读取。'
        return
      }
      groups.value = groups.value.map(item => {
        if (item.id !== kind) return item
        const items = [...item.items, ...page.items.map(result)]
        return { ...item, items, label: label(kind, items.length, page.total), total: page.total, page: page.page }
      })
    } catch {
      if (moreRequests.get(kind) === controller && !controller.signal.aborted) moreError.value = `${labels[kind]}的更多结果暂未读取，请重试。`
    } finally {
      if (moreRequests.get(kind) === controller) {
        moreRequests.delete(kind)
        groups.value = groups.value.map(item => item.id === kind ? { ...item, loadingMore: false } : item)
      }
    }
  }
  watch([open, query, version, runtimeResourceIdentity], search, { flush: 'sync' })
  onScopeDispose(reset)
  return { groups, loading, error: computed(() => [error.value, moreError.value].filter(Boolean).join(' ')), search, loadMore }
}

function indexArtworkSearch(records: readonly ArtworkSearchSummary[]) {
  return records.map(item => ({
    id: String(item.id),
    title: String(item.sceneTitle || item.title || item.scene || '未命名作品'),
    size: item.size,
    timestamp: artworkTimestamp(item),
  })).sort((a, b) => b.timestamp - a.timestamp)
}

function useGlobalSearchWorks(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>) {
  const works = shallowRef<ReturnType<typeof indexArtworkSearch> | null>(null)
  const controller = shallowRef<AbortController | null>(null)
  const worksError = shallowRef('')
  const worksLoading = computed(() => controller.value !== null)
  let timer: ReturnType<typeof setTimeout> | undefined

  function resetWorks() {
    clearTimeout(timer)
    controller.value?.abort()
    controller.value = null
    works.value = null
    worksError.value = ''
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
        if (!request.signal.aborted) worksError.value = '作品暂时无法读取。'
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
        if (!artwork) { toast.error('作品已移除或暂时无法读取。'); await restoreFocus(); return }
        target = artworkContinueTarget(artwork).to
      } catch {
        if (current()) { toast.error('作品读取失败，请重试。'); await restoreFocus() }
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
  label: string
  icon: ArchiveIconName
  path: string
  hint?: string
  keywords: string
}
interface SceneItem { path: string; id: string; title: string; meta: string; keywords: string }
type GlobalSearchResult = {
  key: string
  icon: ArchiveIconName
  meta?: string
  label: string
} & ({ path: string } | { artworkId: string })

const PAGES: SearchItem[] = [
  { id: 'home', label: '首页', icon: 'spark', path: '/', keywords: '首页 home 绘遇' },
  { id: 'director', label: '开始绘制', icon: 'spark', path: '/prompt-builder', keywords: '绘制 导演台 prompt 出图' },
  { id: 'studio-projects', label: '创作项目 · 素材与关键帧', icon: 'folder', path: '/studio-projects', keywords: '资产 素材 角色 差分 首尾帧 分镜 时间线 项目 关键帧' },
  { id: 'video', label: '故事短片', icon: 'play', path: '/video-studio', keywords: 'AI 视频创作 视频工作台 视频 动画 本地模型 wan comfyui' },
  { id: 'scene', label: '灵感场景', icon: 'scene', path: '/scene-explorer', keywords: '场景 灵感 库' },
  { id: 'popular-scenes', label: '角色场景', icon: 'scene', path: '/popular-scenes', keywords: '热门角色场景 热门 角色 蓝图 雷电将军 芙莉莲' },
  { id: 'chat', label: '角色房间', icon: 'chat', path: '/chat', keywords: '聊天 角色 宁宁 夏目' },
  { id: 'showcase', label: '参考画册', icon: 'image', path: '/showcase', keywords: '参考画册 CG 画册 样张 展示 定稿 gallery showcase' },
  { id: 'gallery', label: '我的作品', icon: 'gallery', path: '/gallery', keywords: '我的作品 作品册 作品 图库 收藏' },
  { id: 'backup', label: '数据与备份 · 备份、恢复和导出作品', icon: 'download', path: '/gallery?panel=backup', keywords: '备份 恢复 导出 数据 工作区 原图 backup restore export' },
  { id: 'character', label: '角色档案', icon: 'character', path: '/character', keywords: '角色 档案 人设' },
  { id: 'style', label: '画风', icon: 'palette', path: '/style', keywords: '画师风格 画风 色彩 色板' },
  { id: 'lora', label: '模型资料', icon: 'model', path: '/lora', keywords: '角色 LoRA 模型 lora 权重' },
  { id: 'scenario', label: '剧本模式', icon: 'book', path: '/scenario', keywords: '剧本 分幕 剧情' },
  // 显示名与页面 h1 统一为「色彩情绪」（2026-08-30 UX 审计 P1）。keywords 里
  // 保留全部旧叫法：改名之后，按老名字找它的用户不应该什么都搜不到。
  { id: 'color-script', label: '色彩情绪', icon: 'palette', path: '/color-script', keywords: '色彩 情绪 色调 脚本 剧本 配色 对照' },
  { id: 'manager', label: '内容维护', icon: 'manager', path: '/scene-manager', keywords: '管理 编辑 维护' },
  { id: 'control', label: '控制面板', icon: 'gear', path: '/control', keywords: '控制 服务 设置' },
  { id: 'guide', label: '使用指南', icon: 'book', path: '/guide', keywords: '入门 帮助 使用说明 guide help' },
]

const ACTIONS: SearchItem[] = [
  { id: 'draw', label: '开始一幅新的绘制', icon: 'spark', path: '/prompt-builder', keywords: '绘制 开始' },
  { id: 'video-create', label: '开始一段分镜视频', icon: 'play', path: '/studio-projects?tool=video', keywords: '视频 动画 开始 首尾帧 分镜 Wan' },
  { id: 'browse', label: '逛一逛灵感场景', icon: 'scene', path: '/scene-explorer', keywords: '场景 逛' },
  { id: 'popular', label: '浏览热门角色蓝图', icon: 'scene', path: '/popular-scenes', keywords: '热门 角色 蓝图' },
  { id: 'works', label: '打开我的作品', icon: 'gallery', path: '/gallery', keywords: '作品' },
]

for (const page of PAGES) page.keywords = (page.label + ' ' + page.keywords).toLowerCase()
for (const action of ACTIONS) action.keywords = action.keywords.toLowerCase()

/** Search data and request ownership are independent of listbox focus and navigation. */
export function useGlobalSearchResults(open: Readonly<Ref<boolean>>, query: Readonly<Ref<string>>) {
  const sceneStore = useSceneStore()
  const local = isLocalStudioHost()
  const catalog = useCatalogSearch(computed(() => local && open.value), query, () => sceneStore.version)
  const scenes = shallowRef<SceneItem[]>([])
  const scenesLoading = ref(false), scenesError = ref('')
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

  const filteredPages = computed(() => PAGES.filter(p => match(p.keywords)))
  const filteredActions = computed(() => {
    const terms = queryTerms.value
    if (!terms.length) return ACTIONS
    return ACTIONS.filter(action => {
      // Prefer an existing page result for the same destination. A tool query
      // (e.g. ?tool=video) is a different destination from its parent page.
      if (filteredPages.value.some(page => page.path === action.path)) return false
      const aliases = action.keywords.split(' ')
      // Only explicit aliases like “逛” match a single character, not “一” or “的”.
      return terms.every(term => aliases.includes(term) || (term.length > 1 && action.label.includes(term)))
    })
  })
  const filteredScenes = computed(() => takeMatches(scenes.value, 8))
  const filteredWorks = computed(() => (works.value ?? []).map(item => ({
    ...item,
    meta: [item.timestamp ? new Date(item.timestamp).toLocaleDateString() : '', item.size].filter(Boolean).join(' · '),
  })))

  const resultGroups = computed<{ id: string; label: string; items: GlobalSearchResult[] }[]>(() => {
    const pages = { id: 'pages', label: '页面', items: filteredPages.value.map(item => ({
      key: `page:${item.id}`, path: item.path, label: item.label, icon: item.icon,
    })) }
    const actions = { id: 'actions', label: '快捷操作', items: filteredActions.value.map(item => ({
      key: `action:${item.id}`, path: item.path, label: item.label, icon: item.icon, meta: item.hint,
    })) }
    if (!queryTerms.value.length) return [actions, pages]
    const groups = [pages, actions, ...(local ? catalog.groups.value : [
      { id: 'scenes', label: `灵感场景 · ${filteredScenes.value.length}`, items: filteredScenes.value.map(item => ({
        key: `scene:${item.id}`, path: item.path, label: item.title, icon: 'scene' as const, meta: item.meta,
      })) }]),
      { id: 'works', label: `作品 · ${filteredWorks.value.length}`, items: filteredWorks.value.map(item => ({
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
    scenesRequest++; scenesLoading.value = false; scenesError.value = ''
  }
  async function loadScenes() {
    if (local) return
    if (scenesReady || scenesLoading.value || scenesError.value || !open.value || !queryTerms.value.length) return
    const request = ++scenesRequest
    scenesLoading.value = true; scenesError.value = ''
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
      if (request === scenesRequest && open.value) scenesError.value = '场景目录暂未读取，页面与作品仍可搜索。'
    } finally { if (request === scenesRequest) scenesLoading.value = false }
  }

  function retryScenes() { if (local) catalog.search(); else { scenesError.value = ''; void loadScenes() } }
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
