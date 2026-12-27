import { DATA_VERSION } from 'virtual:data-version'
import { startArtworkSession, stopArtworkSession } from './storage/artworkSession'
import { createApp, h, watch, watchEffect, type Component } from 'vue'
import { createPinia } from 'pinia'
import { initializePlatform, isDesktopHost, readPlatformPresentation } from './platform/initializePlatform'
import { runtimeFetch } from './platform/runtimeUrl'
import { configureCatalogJsonParser } from './api/client'
import { setDataDisplayRuntime } from './i18n/dataDisplay'
import { canUseCatalogWorker, fetchJsonInWorker, parseJsonInWorker } from './utils/catalogWorker'
import { setStartupProfile } from './platform/startupProfile'
import { getDesktopWindowRole } from './platform/desktop/runtime'
import { initializeTheme } from './composables/useTheme'
import { initializeDesktopPreferences, installDesktopInteraction, useDesktopPreferences } from './composables/useDesktopInteraction'
import { installFluidGlass, glassOptics } from './utils/fluidGlass'
import { chineseFontWeights } from './assets/fontsChinese'
import { scheduleBackgroundSteps } from './utils/taskScheduler'
import { installDesktopZoom } from './composables/useDesktopZoom'
import { contentMotion, installContentMotion } from './directives/contentMotion'
import { shellText } from './i18n/shell'
import { preloadLocaleBook, preloadRouteLocales, uiLocale } from './i18n/runtime'


// 入口只加载主题、utilities 和跨页面材质。场景卡片、色彩卡和查看器
// 样式由实际使用它们的组件/页面导入，与 director/chat 一起按路由加载。
import './assets/css/design-system.css'
import './assets/css/tailwind.css'
import './assets/css/light-theme.css'
import './assets/css/fluid-surfaces.css'
import './assets/css/fluid-glass.css'
import './assets/css/native-controls.css'
import './assets/css/studio-scrollbars.css'
import './utils/scrollbarVisibility'
import './assets/css/studio-fields.css'
import './assets/css/desktop-layout.css'
import './assets/css/interaction-motion.css'

// Join before mounting: a new document must not start writing while another
// document holds exclusive cleanup access. Browsing still works without locks;
// mutations/cleanup keep their own fail-closed checks in that environment.
let disposed = false
let stopUi = () => {}
let stopNavigation = () => {}
let stopPlatform = () => {}
let stopFontLoad = () => {}
let stopFontPreference = () => {}
void (async () => {
  const role = getDesktopWindowRole()
  const desktopHost = isDesktopHost()
  setDataDisplayRuntime({
    dataVersion: DATA_VERSION,
    canUseWorker: canUseCatalogWorker,
    parseJson: parseJsonInWorker,
    fetchJson: async <T>(url: string, init?: { cache?: RequestCache }) => {
      if (!desktopHost) return fetchJsonInWorker<T>(url, init)
      const response = await runtimeFetch(url, init)
      if (!response.ok) return { ok: false as const, status: response.status }
      const text = await response.text()
      const data = text.length >= 64_000 ? await parseJsonInWorker<T>(text) : (JSON.parse(text) as T)
      return { ok: true as const, status: response.status, data }
    },
  })
  configureCatalogJsonParser((text, signal) => (canUseCatalogWorker()
    ? parseJsonInWorker(text, signal)
    : Promise.resolve(JSON.parse(text))))
  const boot = desktopHost ? readPlatformPresentation() : null
  const windowsDesktop = desktopHost && /^Win/.test(navigator.platform)
  if (windowsDesktop) document.documentElement.dataset.windowsDesktop = ''
  const appPromise = import('./App.vue')
  const routerModulePromise = import('./router')
  const workspaceNavPromise = import('./router/workspaceNavigation')
  // Start downloading the known initial route and its nested primary chunks in parallel
  // with the shell and router so cold boot collapses multi-hop waterfalls into one wave.
  const initialPath = (import.meta.env.MODE === 'desktop' ? location.hash.slice(1) || '/' : location.pathname).split(/[?#]/, 1)[0] || '/'
  const preloadInitialRoute = (path: string) => {
    if (path !== '/control' && path !== '/companion' && path !== '/companion-chat') {
      void import('./components/AppLayout.vue').catch(() => {})
    }
    if (path === '/') {
      void import('./views/HomeView.vue').catch(() => {})
    } else if (path === '/prompt-builder' || path === '/qwen-studio' || path === '/moss-studio') {
      void import('./views/PromptBuilderView.vue').catch(() => {})
      void import('./components/director/PromptDrawingWorkspace.vue').catch(() => {})
      void import('./router/routeFeatures').then(m => m.prefetchDrawingChunks()).catch(() => {})
    } else if (path === '/gallery') {
      void import('./views/GalleryView.vue').catch(() => {})
    } else if (path === '/character') {
      void import('./views/CharacterView.vue').catch(() => {})
    } else if (path === '/scene-explorer') {
      void import('./views/SceneExplorerView.vue').catch(() => {})
    } else if (path === '/showcase') {
      void import('./views/ShowcaseView.vue').catch(() => {})
    } else if (path === '/control') {
      void import('./views/ControlView.vue').catch(() => {})
    } else if (path === '/video-studio') {
      void import('./views/VideoStudioView.vue').catch(() => {})
    }
  }
  preloadInitialRoute(initialPath)
  if (boot && initialPath === '/' && boot.startPage !== '/') preloadInitialRoute(boot.startPage)
  let root: Component
  const app = createApp(() => h(root)).directive('content-motion', contentMotion).directive('glass-optics', glassOptics).use(createPinia())
  const routerReady = Promise.all([
    routerModulePromise,
    workspaceNavPromise,
  ]).then(async ([{ default: router }, { attachNavigation }]) => {
    if (disposed) return
    const atelier = role === 'atelier'
    stopNavigation = attachNavigation(router, atelier)
    const resolvingStartPage = atelier && router.options.history.location === '/'
    app.use(router)
    // Keep the title bar, connection status and recovery actions available
    // while the native profile selects and loads its start page.
    if (!resolvingStartPage) await router.isReady().catch(() => {})
    return router
  })
  const platformReady = initializePlatform().then(platform => {
    if (disposed) platform.stop()
    else stopPlatform = platform.stop
    return platform
  })
  if (desktopHost) setStartupProfile(platformReady, boot?.startPage === '/' && initialPath === '/')
  else void platformReady.catch(error => console.warn('资料初始化暂不可用', error))
  const paintedTheme = boot && document.documentElement.dataset.theme
  initializeTheme(paintedTheme === 'light' || paintedTheme === 'dark' ? paintedTheme : undefined)
  // Route and shell load in parallel with the theme and document lease.
  // The atelier can mount its status UI while the initial page is pending.
  const [shell, router] = await Promise.all([
    appPromise, routerReady,
    initializeDesktopPreferences(boot?.appearance),
    startArtworkSession().catch(error => console.warn('作品清理保护不可用', error)),
  ])
  if (!router || disposed) return
  // Prevent first-frame flash of Chinese fallback when booting in en or ja.
  if (uiLocale.value !== 'zh-CN') {
    const initialName = typeof router.currentRoute.value.name === 'string' ? router.currentRoute.value.name : ''
    await Promise.race([
      Promise.allSettled([
        preloadLocaleBook(shellText),
        initialName ? preloadRouteLocales(initialName) : Promise.resolve(),
      ]),
      new Promise<void>(resolve => setTimeout(resolve, 1500)),
    ])
    if (disposed) return
  }
  root = shell.default
  app.mount('#app')
  // Native companion controls and provider wiring are not speculative: don't
  // strand them behind an idle timer (including when the document is hidden).
  let platformFrame = requestAnimationFrame(() => {
    platformFrame = requestAnimationFrame(() => {
      void platformReady.then(platform => { if (!disposed) return platform.afterMount() }).catch(error => console.warn('桌面辅助功能暂未就绪', error))
    })
  })
  const chineseFonts = chineseFontWeights.map(load => () => load().catch(error => console.warn('中文字体暂未加载', error)))
  const stopFonts = scheduleBackgroundSteps([
    () => import('./assets/fonts').catch(error => console.warn('等宽字体暂未加载', error)),
    ...(windowsDesktop ? [] : chineseFonts),
  ])
  if (windowsDesktop) {
    const { themeStyle } = useDesktopPreferences()
    stopFontPreference = watch(themeStyle, (style, _, onCleanup) => {
      if (style === 'terraria') onCleanup(scheduleBackgroundSteps(chineseFonts))
    }, { immediate: true })
  }
  stopFontLoad = () => { cancelAnimationFrame(platformFrame); stopFonts() }
  const stopDesktopInteraction = installDesktopInteraction(router, desktopHost)
  const stopFluidGlass = installFluidGlass()
  const stopDesktopZoom = installDesktopZoom()
  const stopContentMotion = installContentMotion()
  stopUi = () => { stopDesktopInteraction(); stopFluidGlass(); stopDesktopZoom(); stopContentMotion() }
})().catch(error => {
  console.error('绘遇启动失败', error)
  const root = document.getElementById('app')
  // A late HMR rejection or a post-mount installer error must not replace a mounted app.
  // Static boot skeleton markup inside #app does not carry data-v-app.
  if (disposed || !root || root.hasAttribute('data-v-app')) return
  const recovery = document.createElement('section')
  recovery.className = 'startup-recovery'
  recovery.setAttribute('role', 'alert')
  const card = document.createElement('div')
  card.className = 'startup-recovery-card'
  const title = document.createElement('h1')
  const message = document.createElement('p')
  const reload = document.createElement('button')
  reload.type = 'button'
  // This recovery UI has no Vue component to refresh it when the selected shell book arrives.
  stopUi = watchEffect(() => {
    title.textContent = shellText('startupTitle')
    message.textContent = shellText('startupMessage')
    reload.textContent = shellText('reload')
  })
  reload.addEventListener('click', () => window.location.reload())
  card.append(title, message, reload)
  recovery.append(card)
  root.replaceChildren(recovery)
})
if (import.meta.hot) import.meta.hot.dispose(() => {
  disposed = true
  stopUi()
  stopPlatform()
  stopNavigation()
  stopFontLoad()
  stopFontPreference()
  void stopArtworkSession().catch(() => {})
})
