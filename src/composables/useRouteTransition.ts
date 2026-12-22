import { nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, watch } from 'vue'
import { useRoute } from 'vue-router'
import { isQuickRoute, nativeRouteCapturing, QUICK_SWITCH_MS } from '@/router/nativeRouteTransition'
import { navigationRelation, type NavigationRelation } from '@/router/navigationItems'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { markUiFluidityForPath } from '@/utils/uiFluidityMeasurement'

const MAX_STAGGER_SURFACES = 4
const ENTER_OFFSET_X = 28
const ENTER_OFFSET_Y = 14
const ENTER_VERTICAL_Y = 22
const LEAVE_OFFSET_X = 15
const LEAVE_OFFSET_Y = 12
/** Critically-damped route arrival frequency (Hz): crisp desktop glide without bouncing text. */
const ROUTE_SPRING_FREQUENCY = 2.8
// Match --motion-route and --ease-out in design/tokens.css. Reading computed
// styles during Vue's enter hook forces synchronous layout of the new page.
const ROUTE_DURATION = 460
const ROUTE_EASING = 'cubic-bezier(.22, 1, .36, 1)'
const REDUCED_FADE_DURATION = 110

let cachedRouteCurve: { samples: number[]; duration: number } | undefined

/** Sample the critically-damped arrival curve once at 120Hz; WAAPI plays it on the compositor. */
function routeArrivalCurve() {
  if (cachedRouteCurve) return cachedRouteCurve
  // Exact closed-form critically damped spring (damping = 1): x(t) = 1 - (1 + ωt)e^(-ωt).
  const omega = 2 * Math.PI * ROUTE_SPRING_FREQUENCY
  const samples = [0]
  for (let index = 1; index <= 120; index++) {
    const wt = omega * (index / 120)
    const value = 1 - (1 + wt) * Math.exp(-wt)
    if (value >= 0.996) break
    samples.push(value)
  }
  samples.push(1)
  cachedRouteCurve = { samples, duration: Math.max(220, (samples.length - 1) * 1000 / 120) }
  return cachedRouteCurve
}

function collectArrivalSurfaces(content: HTMLElement, limit = MAX_STAGGER_SURFACES): HTMLElement[] {
  const candidates: HTMLElement[] = []
  for (const node of content.querySelectorAll<HTMLElement>('[data-route-arrive]')) {
    if (node.parentElement?.closest('[data-route-arrive]') || node.hasAttribute('data-reveal')
      || node.closest('[hidden], [inert]')) continue
    candidates.push(node)
    if (candidates.length === limit) break
  }
  if (candidates.length) return candidates
  const heading = content.querySelector<HTMLElement>('h1:not(.sr-only), [data-route-arrive] h2')
  if (!heading) return []
  const intro = heading.closest<HTMLElement>('header') ?? heading.parentElement
  return [intro && intro !== content && content.contains(intro) ? intro : heading]
}

interface RouteTransitionOptions {
  /** Top-level shell transition (App.vue): crossfades between AppLayout and standalone shells like /control. */
  shell?: boolean
}

/** Non-blocking crossfade route transition: leaving view releases flow immediately while fading out softly. */
export function useRouteTransition(options: RouteTransitionOptions = {}) {
  const isShell = Boolean(options.shell)
  const route = useRoute()
  let relation: NavigationRelation = { axis: 'vertical', direction: 0 }
  let hasNavigated = false
  let lastNavigation = -Infinity
  let quickSwitch = false
  let leaveScrollY = 0
  watch(() => route.path, (to, from) => {
    if (from && from !== to) {
      const now = performance.now()
      quickSwitch = isQuickRoute(route.fullPath) || now - lastNavigation < QUICK_SWITCH_MS
      lastNavigation = now
      hasNavigated = true
      relation = navigationRelation(from, to)
      leaveScrollY = !nativeRouteCapturing() && typeof window !== 'undefined' ? window.scrollY : 0
    }
  }, { flush: 'sync' })

  let arrival: { root: HTMLElement; finish: () => void; accelerate: () => void } | undefined
  const leaving = new Map<HTMLElement, () => void>()
  let focusReturn: { origin: Element; href: string | null } | undefined
  let stopPreferences: (() => void) | undefined
  let focusFrame = 0
  let pendingFocus: Element | undefined

  function finishLeave(root: HTMLElement) {
    const cleanup = leaving.get(root)
    if (cleanup) cleanup()
  }

  function finishAllLeaves() {
    for (const cleanup of [...leaving.values()]) cleanup()
  }

  function restoreFocus(root: HTMLElement) {
    const ticket = focusReturn
    focusReturn = undefined
    if (!ticket || (document.activeElement !== document.body && document.activeElement !== ticket.origin)) return
    const link = ticket.href && Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href]')).find(anchor =>
      anchor.href === ticket.href && !anchor.closest('[inert], [hidden]') && anchor.getClientRects().length > 0)
    const main = root.closest<HTMLElement>('main') ?? root.querySelector<HTMLElement>('main')
    ;(link || main)?.focus({ preventScroll: true })
  }

  function onBeforeEnter(element: Element) {
    const root = element as HTMLElement
    // A KeepAlive route re-entered before its leave fade settled must immediately restore flow.
    finishLeave(root)
    root.inert = false
    root.dataset.routeEntering = 'true'
  }

  function isPixelPage() {
    return !isShell && document.documentElement.dataset.themeStyle === 'terraria'
  }

  function onEnter(element: Element, done: () => void) {
    const root = element as HTMLElement
    finishLeave(root)
    arrival?.finish()
    if (focusReturn && !pendingFocus) {
      pendingFocus = root
      focusFrame = requestAnimationFrame(() => {
        focusFrame = requestAnimationFrame(() => {
          pendingFocus = undefined
          if (root.isConnected && !root.inert) restoreFocus(root)
        })
      })
    }
    root.dataset.routeEntered = 'true'
    const isPageRoot = root.classList.contains('page-root')
    const isControlPage = root.classList.contains('control-page')
    const isRouteView = root.classList.contains('route-view')
    const path = isPageRoot ? (isShell && hasNavigated ? root.dataset.routePath : undefined) : root.dataset.routePath
    if (path && !isPageRoot) markUiFluidityForPath(path, 'shell-ready')

    const native = nativeRouteCapturing()
    const effects: Animation[] = []
    let finished = false
    function finish() {
      if (finished) return
      finished = true
      if (arrival?.root === root) arrival = undefined
      for (const effect of effects) effect.cancel()
      root.removeEventListener('pointerdown', accelerate, true)
      root.removeEventListener('keydown', accelerate, true)
      delete root.dataset.routeEntering
      if (!native && path && !isPageRoot) markUiFluidityForPath(path, 'settled')
      done()
    }
    function accelerate() {
      if (finished) return
      root.removeEventListener('pointerdown', accelerate, true)
      root.removeEventListener('keydown', accelerate, true)
      for (const effect of effects) {
        try { effect.playbackRate = 3.5 } catch { effect.cancel() }
      }
    }

    // Companion windows anchor native surfaces and do not take part in studio page turns.
    const outerTarget = isShell
      ? (isControlPage || (isPageRoot && hasNavigated) ? root : null)
      : (isRouteView ? root : null)
    const surfaceContainer = isControlPage ? root.querySelector<HTMLElement>('#control-main') : outerTarget
    if (native || !path || !outerTarget?.animate || document.hidden) { finish(); return }

    function playArrival() {
      arrival = { root, finish, accelerate }
      root.addEventListener('pointerdown', accelerate, true)
      root.addEventListener('keydown', accelerate, true)
      void Promise.all(effects.map(effect => effect.finished)).then(finish, finish)
    }

    if (prefersReducedMotion() || quickSwitch) {
      effects.push(outerTarget.animate(
        [{ opacity: quickSwitch ? 0.84 : 0.65 }, { opacity: 1 }],
        { duration: quickSwitch ? 90 : REDUCED_FADE_DURATION, easing: 'ease-out' },
      ))
      playArrival()
      return
    }

    if (isPixelPage()) {
      // Let the destination paint at once. Move just the lead panel, not a
      // second copy of the whole workspace or a staggered grid of artwork.
      const lead = collectArrivalSurfaces(outerTarget, 1)[0]
      const horizontal = relation.axis === 'horizontal' && relation.direction !== 0
      const offset = (relation.direction || 1) * 10
      const start = horizontal ? `${offset}px 0` : `0 ${offset}px`
      effects.push((lead ?? outerTarget).animate(
        lead ? [{ translate: start, opacity: 0.82 }, { translate: '0 0', opacity: 1 }]
          : [{ opacity: 0.82 }, { opacity: 1 }],
        { duration: 165, easing: ROUTE_EASING, fill: 'backwards' },
      ))
      playArrival()
      return
    }

    const themeStyle = document.documentElement.dataset.themeStyle || 'atelier'
    const manga = themeStyle === 'manga'
    const fadeDuration = Math.round(ROUTE_DURATION * (isShell ? 0.48 : 0.35))
    // Keep outer route/shell animation to opacity only so sticky chrome and fixed tools retain viewport context.
    effects.push(outerTarget.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: fadeDuration, easing: ROUTE_EASING, fill: 'both' },
    ))

    const surfaces = (!isPageRoot && surfaceContainer) ? collectArrivalSurfaces(surfaceContainer) : []
    if (surfaces.length) {
      const { samples, duration: springDuration } = routeArrivalCurve()
      const travelDuration = Math.min(springDuration, Math.round(ROUTE_DURATION * (manga ? 0.58 : 0.64)))
      const horizontal = !isControlPage && relation.axis === 'horizontal' && relation.direction !== 0
      for (let index = 0; index < surfaces.length; index++) {
        const surface = surfaces[index]!
        // Manga keeps slanted comic gutters; Atelier glides like turning an illustrated folio.
        const startX = horizontal ? relation.direction * (manga ? 34 : ENTER_OFFSET_X) : manga ? 8 : 0
        const startY = horizontal
          ? (manga ? 4 + index * 2 : 3 + index * 2)
          : (relation.direction < 0 ? (manga ? -13 : -18) : (manga ? ENTER_OFFSET_Y : ENTER_VERTICAL_Y)) + index * (manga ? 2 : 4)
        const frames = samples.map(progress => {
          const remaining = 1 - progress
          const frame: Keyframe = {
            translate: `${(remaining * startX).toFixed(2)}px ${(remaining * startY).toFixed(2)}px`,
          }
          if (!manga) {
            const s = 0.988 + 0.012 * progress
            frame.scale = `${s.toFixed(4)}`
          }
          return frame
        })
        effects.push(surface.animate(frames, {
          duration: travelDuration,
          delay: index * (manga ? 22 : 24),
          fill: 'both',
          easing: 'linear',
        }))
      }
    }
    playArrival()
  }

  function onEnterCancelled(element: Element) {
    if (arrival?.root === element) arrival.finish()
  }

  function onLeave(element: Element, done: () => void) {
    const root = element as HTMLElement
    if (pendingFocus === root) {
      cancelAnimationFrame(focusFrame)
      pendingFocus = undefined
    }
    const origin = document.activeElement
    focusReturn = origin && root.contains(origin) && origin.matches(':focus-visible')
      ? { origin, href: origin.closest<HTMLAnchorElement>('a[href]')?.href ?? null } : undefined
    onEnterCancelled(root)
    // Only the immediately previous view may overlap the new one. Release
    // older KeepAlive views before starting another crossfade.
    finishAllLeaves()
    root.inert = true

    const canAnimateLeave = isShell
      ? (root.classList.contains('control-page') || root.classList.contains('page-root'))
      : root.classList.contains('route-view')
    // Even an absolutely positioned outgoing desk still matches :has().
    // Release it before the next pixel page chooses its canopy height.
    if (nativeRouteCapturing() || quickSwitch || !canAnimateLeave || !root.animate || document.hidden || prefersReducedMotion() || isPixelPage()) {
      done()
      return
    }

    const leaveDuration = isShell ? 165 : 155
    const capturedScrollY = leaveScrollY
    let cleaned = false
    const leaveEffects: Animation[] = []

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      leaving.delete(root)
      for (const effect of leaveEffects) effect.cancel()
      delete root.dataset.routeLeaving
      root.style.top = ''
      done()
    }
    leaving.set(root, cleanup)
    root.dataset.routeLeaving = 'true'

    // Keep the leaving snapshot visually pinned at the user's pre-navigation scroll position
    // after Vue Router's post-patch scrollBehavior resets window.scrollY before first paint.
    if (capturedScrollY > 2) {
      void nextTick().then(() => {
        if (cleaned || !root.isConnected) return
        const deltaY = window.scrollY - capturedScrollY
        if (deltaY !== 0) root.style.top = `${deltaY}px`
      })
    }

    try {
      // Keep the route root opacity-only so fixed/sticky descendants keep viewport anchoring.
      leaveEffects.push(root.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: leaveDuration, easing: ROUTE_EASING, fill: 'both',
      }))

      const isControlPage = root.classList.contains('control-page')
      const isPageRoot = root.classList.contains('page-root')
      const surfaceContainer = isControlPage ? root.querySelector<HTMLElement>('#control-main') : root
      const surfaces = (!isPageRoot && surfaceContainer) ? collectArrivalSurfaces(surfaceContainer) : []
      if (surfaces.length) {
        const manga = (document.documentElement.dataset.themeStyle || 'atelier') === 'manga'
        const horizontal = !isControlPage && relation.axis === 'horizontal' && relation.direction !== 0
        const endX = horizontal ? -relation.direction * (manga ? 18 : LEAVE_OFFSET_X) : 0
        const endY = horizontal ? 0 : (relation.direction < 0 ? LEAVE_OFFSET_Y : -LEAVE_OFFSET_Y)
        const endFrame: Keyframe = manga
          ? { translate: `${endX}px ${endY}px` }
          : { translate: `${endX}px ${endY}px`, scale: '0.99' }
        const startFrame: Keyframe = manga
          ? { translate: '0px 0px' }
          : { translate: '0px 0px', scale: '1' }
        for (const surface of surfaces) {
          if (typeof surface.animate !== 'function') continue
          leaveEffects.push(surface.animate([startFrame, endFrame], {
            duration: leaveDuration, easing: ROUTE_EASING, fill: 'both',
          }))
        }
      }

      void Promise.all(leaveEffects.map(effect => effect.finished)).then(cleanup, cleanup)
    } catch {
      cleanup()
    }
  }

  function onLeaveCancelled(element: Element) {
    finishLeave(element as HTMLElement)
  }

  function start() {
    if (stopPreferences) return
    stopPreferences = listenMotionChanges(() => {
      if (document.hidden || prefersReducedMotion()) {
        arrival?.finish()
        finishAllLeaves()
      }
    })
  }
  function stop() {
    arrival?.finish()
    finishAllLeaves()
    cancelAnimationFrame(focusFrame)
    pendingFocus = undefined
    stopPreferences?.()
    stopPreferences = undefined
    focusReturn = undefined
  }
  onMounted(start)
  onActivated(start)
  onDeactivated(stop)
  onScopeDispose(stop)
  return { onBeforeEnter, onEnter, onEnterCancelled, onLeave, onLeaveCancelled }
}
