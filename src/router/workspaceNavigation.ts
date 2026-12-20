import type { Router } from 'vue-router'
import { settingsRepository } from '@/storage/settingsRepository'
import { DESKTOP_LAST_PAGE_SETTING, DESKTOP_START_PAGE_SETTING, isDesktopPage } from '@/storage/desktopPreferences'
import { profileSnapshotIsCurrent } from '@/platform/initializePlatform'
import { startupHomePreview, whenStartupProfileReady } from '@/platform/startupProfile'
import { installNavigationFeedback } from '@/composables/useNavigationFeedback'
import { installRouteRecovery } from './navigationRequests'

/** Install before the router starts resolving its first page. */
function attachDesktopWorkspace(router: Router) {
  let disposed = false
  let navigation = 0
  let provisionalHome = false
  const startPage = () => {
    const choice = settingsRepository.get(DESKTOP_START_PAGE_SETTING)
    return choice === 'last' ? settingsRepository.get(DESKTOP_LAST_PAGE_SETTING) : choice
  }
  const stopRestore = router.beforeEach(async (to, from) => {
    const current = ++navigation
    if (current !== 1 || from.matched.length || to.fullPath !== '/') return
    if (startupHomePreview.value) { provisionalHome = true; return }
    try { await whenStartupProfileReady() } catch { return }
    if (disposed || navigation !== current || router.currentRoute.value !== from || !profileSnapshotIsCurrent()) return
    const target = startPage()
    if (target && target !== '/') return { path: target, replace: true }
  })
  const stopRemember = router.afterEach(async (to, _from, failure) => {
    if (failure || !isDesktopPage(to.path)) return
    try { await whenStartupProfileReady() } catch { return }
    if (disposed || router.currentRoute.value !== to || !profileSnapshotIsCurrent()) return
    if (provisionalHome && navigation === 1 && to.fullPath === '/') {
      provisionalHome = false
      const target = startPage()
      if (target && target !== '/') { void router.replace({ path: target }); return }
    }
    if (settingsRepository.get(DESKTOP_LAST_PAGE_SETTING) !== to.path) void settingsRepository.set(DESKTOP_LAST_PAGE_SETTING, to.path)
  })
  return () => { disposed = true; stopRestore(); stopRemember() }
}

export function attachNavigation(router: Router, atelier: boolean) {
  installRouteRecovery(router)
  const stopFeedback = installNavigationFeedback(router)
  const stopWorkspace = atelier ? attachDesktopWorkspace(router) : undefined
  return () => { stopFeedback(); stopWorkspace?.() }
}
