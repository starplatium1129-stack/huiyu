import { startArtworkSession, stopArtworkSession } from './storage/artworkSession'
import { createApp, h, watch, type Component } from 'vue'
import { createPinia } from 'pinia'
import { initializePlatform, isDesktopHost } from './platform/initializePlatform'
import { setStartupProfile } from './platform/startupProfile'
import { getDesktopWindowRole } from './platform/desktop/runtime'
import { attachDesktopWorkspace } from './composables/useDesktopWorkspace'
import { installRouteRecovery } from './composables/useRouteRecovery'
import { installNavigationFeedback } from './composables/useNavigationFeedback'
import { initializeTheme } from './composables/useTheme'
import { initializeDesktopPreferences, installDesktopInteraction, useDesktopPreferences } from './composables/useDesktopInteraction'
import { installFluidGlass } from './utils/fluidGlass'
import { glassOptics } from './utils/fluidGlassSurfaces'
import { installDesktopZoom } from './composables/useDesktopZoom'
import { contentMotion, installContentMotion } from './directives/contentMotion'
// 入口只加载主题、utilities 和跨页面材质。场景卡片、色彩卡和查看器
// 样式由实际使用它们的组件/页面导入，与 director/chat 一起按路由加载。
import './assets/css/design-system.css'
import './assets/css/tailwind.css'
import './assets/css/light-theme.css'
import './assets/css/fluid-surfaces.css'
import './assets/css/fluid-glass.css'
import './assets/css/glass-material-base.css'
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
let stopNavigationFeedback = () => {}
let stopDesktopWorkspace = () => {}
let stopPlatform = () => {}
let stopFontLoad = () => {}
let stopFontPreference = () => {}
void (async () => {
  const role = getDesktopWindowRole()
  const desktopHost = isDesktopHost()
  const windowsDesktop = desktopHost && /^Win/.test(navigator.platform)
  if (windowsDesktop) document.documentElement.dataset.windowsDesktop = ''
  const appPromise = import('./App.vue')
  // Start downloading the known first route alongside the shell. Native start-page
  // preferences choose the child later, but all atelier start pages use AppLayout.
  const webHome = !desktopHost && location.pathname === '/'
  if (role === 'atelier' || webHome) void import('./components/AppLayout.vue').catch(() => {})
  if (webHome) void import('./views/HomeView.vue').catch(() => {})
  let root: Component
  const app = createApp(() => h(root)).directive('content-motion', contentMotion).directive('glass-optics', glassOptics).use(createPinia())
  const routerReady = import('./router').then(async ({ default: router }) => {
    if (disposed) return
    installRouteRecovery(router)
    stopNavigationFeedback = installNavigationFeedback(router)
    const atelier = role === 'atelier'
    if (atelier) stopDesktopWorkspace = attachDesktopWorkspace(router)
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
  if (desktopHost) setStartupProfile(platformReady)
  else void platformReady.catch(error => console.warn('资料初始化暂不可用', error))
  initializeTheme()
  // Route and shell load in parallel with the theme and document lease.
  // The atelier can mount its status UI while the initial page is pending.
  const [shell, router] = await Promise.all([
    appPromise, routerReady,
    initializeDesktopPreferences(),
    startArtworkSession().catch(error => console.warn('作品清理保护不可用', error)),
  ])
  if (!router || disposed) return
  root = shell.default
  app.mount('#app')
  let fontFrame = requestAnimationFrame(() => {
    fontFrame = requestAnimationFrame(() => {
      void platformReady.then(platform => { if (!disposed) return platform.afterMount() }).catch(error => console.warn('桌面辅助功能暂未就绪', error))
      const load = () => {
        if (disposed) return
        void import('./assets/fonts').catch(error => console.warn('等宽字体暂未加载', error))
        const { themeStyle } = useDesktopPreferences()
        const loadChineseFont = () => void import('./assets/fontsChinese').catch(error => console.warn('中文字体暂未加载', error))
        if (windowsDesktop) {
          stopFontPreference = watch(themeStyle, style => {
            if (style === 'terraria') loadChineseFont()
          }, { immediate: true })
        } else loadChineseFont()
      }
      if ('requestIdleCallback' in window) {
        const idle = window.requestIdleCallback(load, { timeout: 1000 })
        stopFontLoad = () => window.cancelIdleCallback(idle)
      } else {
        const timer = setTimeout(load, 0)
        stopFontLoad = () => clearTimeout(timer)
      }
    })
  })
  stopFontLoad = () => cancelAnimationFrame(fontFrame)
  const stopDesktopInteraction = installDesktopInteraction(router)
  const stopFluidGlass = installFluidGlass()
  const stopDesktopZoom = installDesktopZoom()
  const stopContentMotion = installContentMotion()
  stopUi = () => { stopDesktopInteraction(); stopFluidGlass(); stopDesktopZoom(); stopContentMotion() }
})().catch(error => {
  console.error('绘遇启动失败', error)
  const root = document.getElementById('app')
  // A late HMR rejection or a post-mount installer error must not replace the app.
  if (disposed || !root || root.childElementCount) return
  const recovery = document.createElement('section')
  recovery.className = 'startup-recovery'
  recovery.setAttribute('role', 'alert')
  const card = document.createElement('div')
  card.className = 'startup-recovery-card'
  const title = document.createElement('h1')
  title.textContent = '画室暂时没能打开'
  const message = document.createElement('p')
  message.textContent = '请检查连接后重新载入。'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = '重新载入'
  reload.addEventListener('click', () => window.location.reload())
  card.append(title, message, reload)
  recovery.append(card)
  root.replaceChildren(recovery)
})
if (import.meta.hot) import.meta.hot.dispose(() => {
  disposed = true
  stopUi()
  stopPlatform()
  stopNavigationFeedback()
  stopDesktopWorkspace()
  stopFontLoad()
  stopFontPreference()
  void stopArtworkSession().catch(() => {})
})
