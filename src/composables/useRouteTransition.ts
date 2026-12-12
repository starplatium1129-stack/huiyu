import { nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, watch } from 'vue'
import { useRoute } from 'vue-router'
import { navigationRelation, type NavigationRelation } from '@/router/navigationItems'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { cssTimeToMilliseconds } from '@/utils/motionPreference'
import { markUiFluidityForPath } from '@/utils/uiFluidityMeasurement'

const MAX_STAGGER_SURFACES = 4
const STAGGER_DELAY_MS = [0, 24, 48, 72] as const
const ENTER_OFFSET_X = 14
const ENTER_OFFSET_Y = 10
const LEAVE_OFFSET_X = 10
const LEAVE_OFFSET_Y = 6
/** Critically-damped route arrival frequency (Hz): crisp desktop glide without bouncing text. */
const ROUTE_SPRING_FREQUENCY = 2.8
const DEFAULT_ROUTE_DURATION = 460
const DEFAULT_ROUTE_EASING = 'cubic-bezier(.22, 1, .36, 1)'
const REDUCED_FADE_DURATION = 110

let cachedRouteCurve: { samples: number[]; duration: number } | undefined

/** Sample the critically-damped arrival curve once; WAAPI plays it on the compositor. */
function routeArrivalCurve() {
  if (cachedRouteCurve) return cachedRouteCurve
  // Exact closed-form critically damped spring (damping = 1): x(t) = 1 - (1 + ωt)e^(-ωt).
  const omega = 2 * Math.PI * ROUTE_SPRING_FREQUENCY
  const samples = [0]
  for (let index = 1; index <= 60; index++) {
    const wt = omega * (index / 60)
    const value = 1 - (1 + wt) * Math.exp(-wt)
    if (value >= 0.996) break
    samples.push(value)
  }
  samples.push(1)
  cachedRouteCurve = { samples, duration: Math.max(220, (samples.length - 1) * 1000 / 60) }
  return cachedRouteCurve
}

function collectArrivalSurfaces(content: HTMLElement): HTMLElement[] {
  const candidates: HTMLElement[] = []
  for (const node of content.querySelectorAll<HTMLElement>('[data-route-arrive]')) {
    if (node.parentElement?.closest('[data-route-arrive]') || node.hasAttribute('data-reveal')
      || node.closest('[hidden], [inert]')) continue
    candidates.push(node)
    if (candidates.length === MAX_STAGGER_SURFACES) break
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
  let leaveScrollY = 0
  watch(() => route.path, (to, from) => {
    if (from && from !== to) {
      hasNavigated = true
      relation = navigationRelation(from, to)
      leaveScrollY = typeof window !== 'undefined' ? window.scrollY : 0
    }
  }, { flush: 'sync' })

  let arrival: { root: HTMLElement; finish: () => void; accelerate: () => void } | undefined
  const leaving = new Map<HTMLElement, () => void>()
  let focusReturn: { origin: Element; href: string | null } | undefined
  let stopPreferences: (() => void) | undefined
  let timing: { duration: number; easing: string } | undefined
  let focusFrame = 0
  let pendingFocus: Element | undefined

  function readTiming() {
    if (timing) return timing
    if (typeof document === 'undefined') {
      return { duration: DEFAULT_ROUTE_DURATION, easing: DEFAULT_ROUTE_EASING }
    }
    const tokens = getComputedStyle(document.documentElement)
    const duration = cssTimeToMilliseconds(tokens.getPropertyValue('--motion-route'))
    const easing = tokens.getPropertyValue('--ease-out').trim() || DEFAULT_ROUTE_EASING
    timing = { duration: duration > 0 ? duration : DEFAULT_ROUTE_DURATION, easing }
    return timing
  }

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
      if (path && !isPageRoot) markUiFluidityForPath(path, 'settled')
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
    if (!path || !outerTarget?.animate || document.hidden) { finish(); return }

    const { duration, easing } = readTiming()
    if (prefersReducedMotion()) {
      effects.push(outerTarget.animate(
        [{ opacity: 0.65 }, { opacity: 1 }],
        { duration: REDUCED_FADE_DURATION, easing: 'ease-out' },
      ))
      arrival = { root, finish, accelerate }
      root.addEventListener('pointerdown', accelerate, true)
      root.addEventListener('keydown', accelerate, true)
      void Promise.all(effects.map(effect => effect.finished)).then(finish, finish)
      return
    }

    const fadeDuration = Math.min(isShell ? 240 : 220, Math.max(150, Math.round(duration * 0.48)))
    // Keep outer route/shell animation to opacity only so sticky chrome and fixed tools retain viewport context.
    effects.push(outerTarget.animate(
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: fadeDuration, easing, fill: 'both' },
    ))

    const surfaces = (!isPageRoot && surfaceContainer) ? collectArrivalSurfaces(surfaceContainer) : []
    if (surfaces.length) {
      const { samples, duration: springDuration } = routeArrivalCurve()
      const travelDuration = Math.min(springDuration, Math.max(260, Math.round(duration * 0.78)))
      const manga = document.documentElement.dataset.themeStyle === 'manga'
      const horizontal = !isControlPage && relation.axis === 'horizontal' && relation.direction !== 0
      for (let index = 0; index < surfaces.length; index++) {
        const surface = surfaces[index]!
        // A shallow diagonal stagger recalls the slanted gutters on the cover.
        const startX = horizontal ? relation.direction * (manga ? 22 : ENTER_OFFSET_X) : manga ? 6 : 0
        const startY = horizontal ? (manga ? 4 + index * 2 : 0) : (relation.direction < 0 ? -8 : ENTER_OFFSET_Y) + index * 2
        const frames = samples.map(progress => ({
          opacity: Math.min(1, 0.48 + 0.52 * Math.min(1, progress * 1.4)),
          translate: `${((1 - progress) * startX).toFixed(2)}px ${((1 - progress) * startY).toFixed(2)}px`,
        }))
        effects.push(surface.animate(frames, {
          duration: travelDuration,
          delay: manga ? index * 36 : STAGGER_DELAY_MS[index] ?? 0,
          fill: 'both',
          easing: 'linear',
        }))
      }
    }
    arrival = { root, finish, accelerate }
    root.addEventListener('pointerdown', accelerate, true)
    root.addEventListener('keydown', accelerate, true)
    void Promise.all(effects.map(effect => effect.finished)).then(finish, finish)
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
    finishLeave(root)
    root.inert = true

    const canAnimateLeave = isShell
      ? (root.classList.contains('control-page') || root.classList.contains('page-root'))
      : root.classList.contains('route-view')
    if (!canAnimateLeave || !root.animate || document.hidden || prefersReducedMotion()) {
      done()
      return
    }

    const { duration, easing } = readTiming()
    const leaveDuration = Math.min(isShell ? 190 : 165, Math.max(120, Math.round(duration * 0.36)))
    const capturedScrollY = leaveScrollY
    const currentRelation = relation
    let cleaned = false
    let effect: Animation | undefined

    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      leaving.delete(root)
      effect?.cancel()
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

    const leaveEndX = !isShell && currentRelation.axis === 'horizontal' && currentRelation.direction !== 0
      ? -currentRelation.direction * LEAVE_OFFSET_X : 0
    const leaveEndY = isShell
      ? 0
      : (leaveEndX !== 0 ? 0 : (currentRelation.direction < 0 ? LEAVE_OFFSET_Y : -LEAVE_OFFSET_Y))
    const keyframes: Keyframe[] = leaveEndX || leaveEndY
      ? [
          { opacity: 1, translate: '0px 0px' },
          { opacity: 0, translate: `${leaveEndX}px ${leaveEndY}px` },
        ]
      : [{ opacity: 1 }, { opacity: 0 }]

    try {
      effect = root.animate(keyframes, { duration: leaveDuration, easing, fill: 'both' })
      void effect.finished.then(cleanup, cleanup)
    } catch {
      cleanup()
    }
  }

  function onLeaveCancelled(element: Element) {
    finishLeave(element as HTMLElement)
  }

  function start() {
    if (stopPreferences) return
    timing = undefined
    stopPreferences = listenMotionChanges(() => {
      timing = undefined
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
