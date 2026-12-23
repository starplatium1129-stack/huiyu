import { watchEffect } from 'vue'
import { installNativeRouteTransitions } from './nativeRouteTransition'
import { shellText } from '@/i18n/shell'
import { preloadLocaleBooks, preloadRouteLocales, registerRouteLocalePreloader } from '@/i18n/runtime'
import { routeTitle } from './routeTitle'
import { useTaskCenter, approveTaskReload } from '@/composables/useTaskCenter'
import { closeGlobalSearch } from '@/router/navigationRequests'
import { hasPendingArtworkSource } from '@/platform/web/migrationBarrier'
import { confirmAction } from '@/composables/useConfirm'
import { createRouter, createWebHistory, createWebHashHistory } from 'vue-router'
import { prefersReducedMotion } from '@/utils/motionPreference'
import { hasUnifiedDocumentPolicy, needsDocumentReload } from './documentPolicy'
import { captureScrollAnchor, restoreScrollAnchor, watchForUserScroll } from '@/utils/scrollAnchor'
import { loadRoom, type RoomPage } from './roomResources'
import { releaseShmOnRouteLeave } from '@/platform/desktop/webviewShmLazy'

/** Keep a bounded window-scroll snapshot for explicit SPA returns to cached pages. */
const SCROLL_MEMORY_ROUTES = new Set(['/scene-explorer', '/popular-scenes', '/showcase', '/gallery', '/prompt-builder', '/video-studio'])
const SCROLL_MEMORY_LIMIT = 16
const routeScrollMemory = new Map<string, { left: number; top: number }>()
let cancelRouteScrollRestore: (() => void) | null = null
let navigationScrollStart = { left: 0, top: 0 }

function cancelPendingScrollRestore() {
  cancelRouteScrollRestore?.()
  cancelRouteScrollRestore = null
}

function currentLocation(): string {
  if (import.meta.env.MODE === 'desktop') return window.location.hash.slice(1) || '/'
  return `${window.location.pathname}${window.location.search}${window.location.hash}`
}

function rememberRouteScroll(path: string) {
  if (typeof window === 'undefined' || !SCROLL_MEMORY_ROUTES.has(path.split(/[?#]/, 1)[0] || '')) return
  const anchor = captureScrollAnchor()
  if (!anchor) return
  routeScrollMemory.delete(path)
  routeScrollMemory.set(path, anchor)
  while (routeScrollMemory.size > SCROLL_MEMORY_LIMIT) routeScrollMemory.delete(routeScrollMemory.keys().next().value!)
}

/** Retry after async page data expands the document, avoiding a clamped return position. */
function scheduleScrollRestore(path: string, position: { left: number; top: number }) {
  // 锚点恢复原语与场景库筛选共用（src/utils/scrollAnchor.ts）；离开目标地址就放弃。
  // 取消句柄是本模块自己的，不再影响场景库那一路的待恢复锚点。
  cancelPendingScrollRestore()
  const stopInput = watchForUserScroll(cancelPendingScrollRestore)
  const stop = restoreScrollAnchor(position, {
    shouldContinue: () => currentLocation() === path,
    onRestored: cancelPendingScrollRestore,
    onAbandoned: cancelPendingScrollRestore,
  })
  cancelRouteScrollRestore = () => { stopInput(); stop() }
}

/**
 * Live2D（PixiJS）编译着色器要用 new Function，需要 CSP 的 'unsafe-eval'。
 * 网关只给 Live2D 页面文档放行（runtime-rs/src/security.rs），而 SPA 只在首次
 * 请求时拿一次 CSP：从首页点进 Live2D 路由属于前端跳转，不发新文档请求，
 * 沿用的还是首页那份不含 unsafe-eval 的策略，于是 Live2D 必然初始化失败。
 * 这也解释了"直接打开 Live2D 页面正常、从站内点进去就挂"。
 *
 * 处理办法是进出 Live2D 页面时强制整页跳转，让浏览器重新取对应 CSP。
 * 代价是两次刷新，换来的是其余路由继续维持不含 unsafe-eval 的严格策略。
 */
const router = createRouter({
  history: import.meta.env.MODE === 'desktop' ? createWebHashHistory() : createWebHistory(),
  routes: [
    {
      path: '/',
      component: () => import('@/components/AppLayout.vue'),
      children: [
        { path: '',                name: 'home',          meta: { titleKey: 'brand' }, component: () => import('@/views/HomeView.vue') },
        { path: 'guide',           name: 'guide',         meta: { titleKey: 'guide' }, component: () => import('@/views/GuideView.vue') },
        { path: 'scene-explorer', name: 'scene',         meta: { titleKey: 'inspiration' }, component: () => import('@/views/SceneExplorerView.vue') },
        { path: 'popular-scenes', name: 'popular-scenes', meta: { titleKey: 'characterScenes' }, component: () => import('@/views/PopularSceneExplorerView.vue') },
        { path: 'prompt-builder', name: 'director',      meta: { titleKey: 'drawing' }, component: () => import('@/views/PromptBuilderView.vue') },
        { path: 'qwen-studio', redirect: to => ({ path: '/prompt-builder', query: { ...to.query, ...(to.query.artwork || to.query.job ? { editor: 'qwen' } : { engine: 'qwen' }) }, hash: to.hash }) },
        { path: 'moss-studio', redirect: to => ({ path: '/prompt-builder', query: { ...to.query, engine: 'moss' }, hash: to.hash }) },
        { path: 'video-studio',  name: 'video',         meta: { titleKey: 'video' }, component: () => import('@/views/VideoStudioView.vue') },
        { path: 'studio-projects', name: 'studio-projects', meta: { titleKey: 'projects' }, component: () => import('@/views/StudioProjectsView.vue') },
        { path: 'chat',           name: 'chat',          meta: { titleKey: 'room' }, component: () => import('@/views/RoomRouteView.vue'), props: { page: 'chat', label: '角色房间' } }, // i18n-ignore: unused legacy prop; RoomRouteView uses shellText(titleKey)
        { path: 'showcase',       name: 'showcase',      meta: { titleKey: 'navLookbook' }, component: () => import('@/views/ShowcaseView.vue') },
        { path: 'gallery',        name: 'gallery',       meta: { titleKey: 'navWorks' }, component: () => import('@/views/GalleryView.vue') },
        { path: 'character',      name: 'character',     meta: { titleKey: 'characters' }, component: () => import('@/views/CharacterView.vue') },
        { path: 'lora',           name: 'lora',          meta: { titleKey: 'models' }, component: () => import('@/views/LoraView.vue') },
        { path: 'scene-manager',  name: 'manager',       meta: { titleKey: 'manager' }, component: () => import('@/views/SceneManagerView.vue') },
        // 兜底路由：没有它，任何拼错的地址都只渲染一个空白外壳
        { path: ':pathMatch(.*)*', name: 'not-found',    meta: { titleKey: 'notFound' }, component: () => import('@/views/NotFoundView.vue') },
      ]
    },
    // 桌宠与控制面板都有独立完整布局，不套 AppLayout。
    { path: '/companion', name: 'companion', meta: { titleKey: 'companion' }, component: () => import('@/views/RoomRouteView.vue'), props: { page: 'companion', label: '桌面陪伴' } }, // i18n-ignore: unused legacy prop; RoomRouteView uses shellText(titleKey)
    // 真双窗口：独立聊天窗（无 Live2D，严格 CSP，不进 LIVE2D_PATHS）
    { path: '/companion-chat', name: 'companion-chat', meta: { titleKey: 'companionChat' }, component: () => import('@/views/RoomRouteView.vue'), props: { page: 'companion-chat', label: '陪伴聊天' } }, // i18n-ignore: unused legacy prop; RoomRouteView uses shellText(titleKey)
    { path: '/control', name: 'control', meta: { titleKey: 'control' }, component: () => import('@/views/ControlView.vue') }
  ],
  // 路由切换回到顶部；带 hash 时定位到锚点，浏览器前进/后退时还原原位置
  scrollBehavior(to, from, savedPosition) {
    cancelPendingScrollRestore()
    // The control room resolves legacy anchors after revealing its retained panel.
    if (to.path === '/control') return false
    if (savedPosition) {
      routeScrollMemory.delete(to.fullPath)
      // Browser back can arrive before the destination's async list grows.
      if (savedPosition.top || savedPosition.left) scheduleScrollRestore(to.fullPath, savedPosition)
      return { ...savedPosition, behavior: 'instant' }
    }
    // Filtering or disclosure state must not replay an unchanged reading anchor.
    if (to.path === from.path && to.hash === from.hash
      && (!to.hash || to.fullPath !== from.fullPath)) return false
    if (to.hash) {
      const target = document.getElementById(to.hash.slice(1))
      // Router element scrolling uses absolute coordinates; carry the authored
      // margin so sticky navigation and generation controls do not cover headings.
      const top = target ? Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0 : 0
      return { el: target ?? to.hash, top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' }
    }
    const remembered = routeScrollMemory.get(to.fullPath)
    if (remembered) {
      routeScrollMemory.delete(to.fullPath)
      // A zero anchor is always reachable. Avoid scrollTo(0, 0) forcing a layout
      // immediately after Vue mounts the destination when we are already there.
      if (remembered.top === 0 && remembered.left === 0 && navigationScrollStart.top === 0 && navigationScrollStart.left === 0) return false
      scheduleScrollRestore(to.fullPath, remembered)
      return { ...remembered, behavior: 'instant' }
    }
    return navigationScrollStart.top === 0 ? false : { top: 0, behavior: 'instant' }
  }
})

const ROOM_RESOURCE_PATHS = new Set(['/chat', '/companion', '/companion-chat'])
registerRouteLocalePreloader('home', async locale => {
  const [{ homeText }, { preloadDataDisplay }] = await Promise.all([
    import('@/i18n/home'),
    import('@/i18n/dataDisplay'),
  ])
  await Promise.all([preloadLocaleBooks([homeText], locale), preloadDataDisplay(locale)])
})
registerRouteLocalePreloader('control', async locale => {
  const [{ tInferenceSettingsPanel }, { tInterrogateSetupPanel }, { preloadStudioCatalogL10n }] = await Promise.all([
    import('@/i18n/inferenceSettingsPanel'),
    import('@/i18n/interrogateSetupPanel'),
    import('@/i18n/dataDisplay'),
  ])
  await Promise.all([preloadLocaleBooks([tInferenceSettingsPanel, tInterrogateSetupPanel], locale), preloadStudioCatalogL10n(locale)])
})
registerRouteLocalePreloader('scene', async locale => {
  const { preloadDataDisplay, preloadProfileL10n } = await import('@/i18n/dataDisplay')
  await Promise.all([preloadDataDisplay(locale), preloadProfileL10n(locale)])
})
registerRouteLocalePreloader('popular-scenes', async locale => {
  const { preloadDataDisplay, preloadOutfitL10n, preloadBlueprintL10n } = await import('@/i18n/dataDisplay')
  await Promise.all([preloadDataDisplay(locale), preloadOutfitL10n(locale), preloadBlueprintL10n(locale)])
})
registerRouteLocalePreloader('character', async locale => {
  const { preloadDataDisplay, preloadOutfitL10n, preloadProfileL10n } = await import('@/i18n/dataDisplay')
  await Promise.all([preloadDataDisplay(locale), preloadOutfitL10n(locale), preloadProfileL10n(locale)])
})
registerRouteLocalePreloader('showcase', async locale => {
  const { preloadDataDisplay, preloadProfileL10n } = await import('@/i18n/dataDisplay')
  await Promise.all([preloadDataDisplay(locale), preloadProfileL10n(locale)])
})
registerRouteLocalePreloader('director', async locale => {
  const {
    preloadDataDisplay, preloadTagL10n, preloadOutfitL10n,
    preloadProfileL10n, preloadBlueprintL10n, preloadStudioCatalogL10n,
  } = await import('@/i18n/dataDisplay')
  await Promise.all([
    preloadDataDisplay(locale),
    preloadTagL10n(locale),
    preloadOutfitL10n(locale),
    preloadProfileL10n(locale),
    preloadBlueprintL10n(locale),
    preloadStudioCatalogL10n(locale),
  ])
})
for (const routeKey of ['video', 'lora'] as const) {
  registerRouteLocalePreloader(routeKey, async locale => {
    const { preloadDataDisplay, preloadStudioCatalogL10n } = await import('@/i18n/dataDisplay')
    await Promise.all([preloadDataDisplay(locale), preloadStudioCatalogL10n(locale)])
  })
}
registerRouteLocalePreloader('gallery', async locale => {
  const [{ galleryAlbumsText }, { galleryOrganizationText }] = await Promise.all([
    import('@/i18n/galleryAlbums'),
    import('@/i18n/galleryOrganization'),
  ])
  await preloadLocaleBooks([galleryAlbumsText, galleryOrganizationText], locale)
})
// Start data and page imports together, without holding up route commitment.
// The room panel owns history admission so an unloaded history is never writable.
router.beforeEach((to, from) => {
  if (typeof to.name === 'string') void preloadRouteLocales(to.name)
  if (!ROOM_RESOURCE_PATHS.has(to.path)) return
  if (from.matched.length && !hasUnifiedDocumentPolicy() && needsDocumentReload(from.path, to.path)) return
  void loadRoom(to.path.slice(1) as RoomPage, typeof to.query.character === 'string' ? to.query.character : '').catch(() => {})
})
// Capture while the old page is still laid out. Reading scrollY inside
// scrollBehavior after the new DOM patch can itself force a full layout.
router.beforeResolve(() => { navigationScrollStart = captureScrollAnchor() || { left: 0, top: 0 } })

// Capture before Vue Router performs the destination scrollBehavior. This is
// intentionally separate from scrollBehavior, which runs after the old page
// may already have been moved to the top.
router.beforeEach((to, from) => {
  closeGlobalSearch()
  cancelPendingScrollRestore()
  if (from.path !== to.path) rememberRouteScroll(from.fullPath)
})

router.beforeEach(async (to, from) => {
  // 初次进入（无 from）由浏览器自己请求文档，CSP 已经对路径生效
  if (!from.matched.length) return true
  // Desktop documents (bundled UI or desktop-managed local gateway) already
  // carry the unified application CSP; changing a route never needs a document
  // reload or drops unsubmitted drafts.
  if (hasUnifiedDocumentPolicy()) return true
  if (!needsDocumentReload(from.path, to.path)) return true

  // 进 Live2D 页面换到带 unsafe-eval 的文档；离开时换回严格文档，
  // 顺带彻底释放 WebGL 上下文与 Pixi ticker
  const pendingArtwork = hasPendingArtworkSource()
  if ((useTaskCenter().activeCount.value || pendingArtwork) && !(await confirmAction({ title: shellText('reloadNeeded'),
    message: pendingArtwork ? shellText('reloadArtwork')
      : shellText('reloadTasks'),
    confirmLabel: shellText('openAnyway'), cancelLabel: shellText('cancel') }))) return false
  approveTaskReload()
  window.location.assign(to.fullPath)
  return false
})

router.afterEach((to, from) => {
  if (from.matched.length && from.path !== to.path) {
    releaseShmOnRouteLeave()
  }
})
const stopTitle = watchEffect(() => {
  const route = router.currentRoute.value
  if (typeof document === 'undefined' || !route.matched.length) return
  const brand = shellText('brand')
  const title = routeTitle(route, 'brand')
  document.title = title === brand ? brand : `${title} · ${brand}`
})
const stopNativeMotion = installNativeRouteTransitions(router)
if (import.meta.hot) import.meta.hot.dispose(() => { stopTitle(); stopNativeMotion() })

export default router
