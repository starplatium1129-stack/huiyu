import { nextTick } from 'vue'
import type { RouteLocationNormalized, Router } from 'vue-router'
import { navigationRelation } from './navigationItems'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { markUiFluidityForPath } from '@/utils/uiFluidityMeasurement'
import { interruptViewTransition, ownViewTransition } from '@/utils/viewTransitionOwner'

export const QUICK_SWITCH_MS = 220
const CAPTURE_DEADLINE_MS = 180
let quickTarget = ''
let routeStylesReady = false
let routeStyles: Promise<void> | undefined
let active: { to: RouteLocationNormalized; painted: () => void; cancel: () => void } | undefined

// The Vue transition hooks still own focus/KeepAlive. Only their animation is replaced.
export const nativeRouteCapturing = () => active !== undefined
export const isQuickRoute = (path: string) => quickTarget === path

function nativeRouteEnabled() {
  const buildMode = import.meta.env.VITE_HUIYU_ROUTE_TRANSITIONS
  if (typeof document === 'undefined' || typeof document.startViewTransition !== 'function' || buildMode === 'legacy') return false
  // Opt in per window or build. Software-composited Chromium shows a later
  // interactive DOM and worse LoAF tails with snapshots; don't assume a win.
  try { return (sessionStorage.getItem('huiyu:route-transitions') ?? buildMode) === 'native' }
  catch { return false }
}

function canCapture() {
  return nativeRouteEnabled() && !document.hidden && !prefersReducedMotion()
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function loadRouteStyles() {
  routeStyles ??= import('@/assets/css/native-route-transition.css').then(() => { routeStylesReady = true }, () => {})
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { open, promise }
}

/** Start after lazy imports/guards. The router remains the only owner of history,
 * KeepAlive keys and scroll; we bracket its ordinary commit between the captures. */
export function installNativeRouteTransitions(router: Router): () => void {
  let previousIntent = -Infinity
  let previousCommit = -Infinity
  let blocked: RouteLocationNormalized | undefined
  const before = router.beforeEach((to, from) => {
    active?.cancel()
    quickTarget = ''
    if (canCapture()) loadRouteStyles()
    if (!from.matched.length || from.path === to.path || !nativeRouteEnabled()) return
    const interruptedTheme = interruptViewTransition('theme')
    const now = performance.now()
    quickTarget = now - Math.max(previousIntent, previousCommit) < QUICK_SWITCH_MS ? to.fullPath : ''
    previousIntent = now
    // A programmatic navigation can arrive before a reveal receives input.
    blocked = interruptedTheme ? to : undefined
  })
  const resolve = router.beforeResolve((to, from) => {
    if (!from.matched.length || from.path === to.path || to.hash || blocked === to
      || isQuickRoute(to.fullPath) || !routeStylesReady || !canCapture() || document.documentElement.hasAttribute('data-theme-reveal')
      || !document.querySelector('#app[data-v-app] .route-stage')
      || [from.name, to.name].some(name => name === 'companion' || name === 'companion-chat')) return
    const root = document.documentElement
    const { axis, direction } = navigationRelation(from.path, to.path)
    root.dataset.routeTransition = axis === 'depth' ? (direction < 0 ? 'shell-back' : 'shell-in')
      : axis === 'horizontal' ? (direction < 0 ? 'left' : 'right') : (direction < 0 ? 'up' : 'down')
    const captured = gate(), patched = gate()
    let transition: ViewTransition | undefined
    let committed = false
    let closed = false
    const cancel = () => { if (!closed) { transition?.skipTransition(); release() } }
    const releaseOwner = ownViewTransition('route', cancel)
    const releaseMotion = listenMotionChanges(() => { if (!canCapture()) cancel() })
    const input = new AbortController()
    const options = { signal: input.signal, capture: true, passive: true }
    window.addEventListener('pagehide', cancel, options)
    // Do not hold snapshots over a new interaction. Scroll restoration is a
    // programmatic scroll, not a wheel event, and keeps its original timing.
    document.addEventListener('pointerdown', cancel, options)
    document.addEventListener('keydown', cancel, options)
    document.addEventListener('wheel', cancel, options)
    // A slow/suspended capture must never hold a navigation hostage.
    const timer = setTimeout(cancel, CAPTURE_DEADLINE_MS)
    function release() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      captured.open(); patched.open()
      releaseOwner(); releaseMotion()
      input.abort()
      if (active?.to === to) {
        active = undefined
        delete root.dataset.routeTransition
      }
      if (committed && router.currentRoute.value === to) markUiFluidityForPath(to.fullPath, 'settled')
    }
    active = { to, cancel, painted() {
      clearTimeout(timer)
      committed = true
      // handleScroll registers its nextTick before afterEach. Don't wait on a
      // frame: the browser may suppress rAF while the new snapshot is pending.
      void nextTick().then(() => queueMicrotask(patched.open))
    } }
    try {
      transition = document.startViewTransition(() => {
        captured.open()
        return patched.promise
      })
      // ready rejects for a skipped or unrenderable capture; keep real navigation live.
      void transition.ready.catch(cancel)
      void transition.finished.then(release, release)
    } catch { cancel() }
    return captured.promise
  })
  const after = router.afterEach((to, from, failure) => {
    if (!failure && from.matched.length && from.path !== to.path) previousCommit = performance.now()
    if (active?.to === to) { if (failure) active.cancel(); else active.painted() }
  })
  const error = router.onError((_error, to) => { if (active?.to === to) active.cancel() })
  return () => { active?.cancel(); before(); resolve(); after(); error() }
}
