import { nextTick, onActivated, onDeactivated, onMounted, onScopeDispose, ref, watch } from 'vue'
import { createContentSpring, type ContentSpring } from '@/utils/fluidSpring'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { ownViewTransition } from '@/utils/viewTransitionOwner'

/** The grid takes its final size immediately. Only the outgoing panel floats
 * over it, at its former width. A reversal reuses the running spring. */
export function usePanelMotion(
  element: () => HTMLElement | null,
  visible: () => boolean,
  width: () => number | 'compact' | null,
  edge: 'left' | 'right',
) {
  const retained = ref(visible())
  const offset = edge === 'left' ? -16 : 16
  let target: HTMLElement | null = null
  let motion: ContentSpring | undefined
  let unsubscribe: (() => void) | undefined

  function settle() {
    motion?.cancel()
    motion = undefined
    unsubscribe?.()
    unsubscribe = undefined
    if (target?.hasAttribute('data-panel-leaving')) {
      target.removeAttribute('data-panel-leaving')
      target.style.removeProperty('--panel-exit-width')
      target.inert = false
    }
    target = null
    retained.value = visible()
  }

  watch([visible, width], ([open, size], [wasOpen, previousSize]) => {
    // Resizing, responsive layout changes and focus mode must snap immediately.
    if (open === wasOpen || size === null || previousSize === null
      || (size === 'compact') !== (previousSize === 'compact')
      || document.hidden || prefersReducedMotion()) { settle(); return }
    const panel = element()
    if (!panel?.isConnected || panel.closest('[inert].route-view')) { settle(); return }
    if (target !== panel) settle()
    target = panel
    retained.value = true
    panel.inert = !open
    panel.toggleAttribute('data-panel-leaving', !open)
    if (open) panel.style.removeProperty('--panel-exit-width')
    else panel.style.setProperty('--panel-exit-width', previousSize === 'compact' ? '100%' : `${previousSize}px`)
    unsubscribe ??= listenMotionChanges(() => {
      if (document.hidden || prefersReducedMotion()) settle()
    })
    // One progress spring keeps travel and opacity in phase on rapid reversals.
    motion ??= createContentSpring(panel, [open ? 0 : 1],
      ([progress]) => ({ translate: `${offset * (1 - progress)}px 0`, opacity: progress }),
      { frequency: 7, damping: 1, opacity: 0 })
    motion.to([open ? 1 : 0], settle)
  }, { flush: 'post' })

  onDeactivated(settle)
  onScopeDispose(settle)
  return retained
}

/** Pick the active aspect-ratio artwork plane inside the director canvas so FLIP
 * and View Transitions never stretch headings, controls or empty-state text. */
export function findDirectorArtworkElement(stageRoot: HTMLElement | null): HTMLElement | null {
  if (!stageRoot?.isConnected || stageRoot.closest('[inert].route-view')) return null
  const preview = stageRoot.querySelector<HTMLElement>('.stage-live-preview .stage-preview-frame')
  if (preview && preview.getBoundingClientRect().width > 1) return preview
  const artwork = stageRoot.querySelector<HTMLElement>('.result-image-wrap:not(.is-error) .result-artwork')
  if (artwork && artwork.getBoundingClientRect().width > 1) return artwork
  return null
}

interface CanvasFlipSnapshot {
  element: HTMLElement
  rect: DOMRect
  velocities?: [number, number, number]
  previousWidth?: number
}

/** Smoothly FLIPs the director artwork frame across rail toggles while letting
 * the CSS grid adopt its final column tracks immediately. Rapid reversals keep
 * the in-flight spring's position and velocity without snapping. */
export function useCanvasLayoutFlip(options: {
  stageRoot: () => HTMLElement | null
  source: () => readonly unknown[]
  enabled: () => boolean
  beforeMeasure?: () => void
}) {
  let target: HTMLElement | null = null
  let motion: ContentSpring | undefined
  let lastAfterWidth = 0
  let pending: CanvasFlipSnapshot | null = null
  let unsubscribe: (() => void) | undefined

  function settle() {
    pending = null
    motion?.cancel()
    motion = undefined
    target = null
    lastAfterWidth = 0
    unsubscribe?.()
    unsubscribe = undefined
    window.removeEventListener('resize', settle)
  }

  function captureSnapshot(): CanvasFlipSnapshot | null {
    if (document.hidden || prefersReducedMotion()) return null
    options.beforeMeasure?.()
    const element = findDirectorArtworkElement(options.stageRoot())
    if (!element) return null
    let velocities: [number, number, number] | undefined
    let previousWidth: number | undefined
    if (motion && target === element && lastAfterWidth > 1) {
      const state = motion.capture()
      velocities = [state.velocities[0] ?? 0, state.velocities[1] ?? 0, state.velocities[2] ?? 0]
      previousWidth = lastAfterWidth
    }
    const rect = element.getBoundingClientRect()
    if (rect.width <= 1 || rect.height <= 1) return null
    return { element, rect, velocities, previousWidth }
  }

  function playFrom(snapshot: CanvasFlipSnapshot | null) {
    if (!snapshot) { settle(); return }
    const { element, rect: before, velocities, previousWidth } = snapshot
    motion?.cancel()
    motion = undefined
    if (!element.isConnected || element.closest('[inert].route-view') || document.hidden || prefersReducedMotion()) {
      settle()
      return
    }
    const after = element.getBoundingClientRect()
    if (after.width <= 1 || after.height <= 1) { settle(); return }
    const dx = (before.left + before.width / 2) - (after.left + after.width / 2)
    const dy = (before.top + before.height / 2) - (after.top + after.height / 2)
    const rawScale = Math.min(before.width / after.width, before.height / after.height)
    const scale = Math.max(0.35, Math.min(2.8, Number.isFinite(rawScale) ? rawScale : 1))
    if (Math.abs(dx) < 0.75 && Math.abs(dy) < 0.75 && Math.abs(scale - 1) < 0.004) {
      settle()
      return
    }
    target = element
    lastAfterWidth = after.width
    unsubscribe ??= listenMotionChanges(() => {
      if (document.hidden || prefersReducedMotion()) settle()
    })
    window.addEventListener('resize', settle, { passive: true })
    const initialVelocities = velocities && previousWidth
      ? [velocities[0], velocities[1], velocities[2] * (previousWidth / after.width)]
      : undefined
    motion = createContentSpring(
      element,
      [dx, dy, scale],
      ([x, y, s]) => ({
        translate: `${x.toFixed(2)}px ${y.toFixed(2)}px`,
        scale: `${s.toFixed(4)}`,
      }),
      { frequency: 6.2, damping: 1, velocities: initialVelocities },
    )
    motion.to([0, 0, 1], settle)
  }

  watch(options.source, () => {
    if (!options.enabled()) { settle(); return }
    pending = captureSnapshot()
  }, { flush: 'pre' })

  watch(options.source, () => {
    const snapshot = pending
    pending = null
    if (!options.enabled()) { settle(); return }
    playFrom(snapshot)
  }, { flush: 'post' })

  async function runManualFlip(commit: () => void) {
    const snapshot = captureSnapshot()
    commit()
    await nextTick()
    playFrom(snapshot)
  }

  onDeactivated(settle)
  onScopeDispose(settle)
  return { settle, runManualFlip }
}

/** Coordinates director focus mode ("lights out") with document View Transitions
 * so only the artwork plane glides while rails/chrome softly dissolve, falling
 * back to canvas FLIP when native snapshots are unavailable. */
export function useDirectorFocusTransition(options: {
  stageRoot: () => HTMLElement | null
  focusMode: () => boolean
  setFocusMode: (value: boolean) => void
  dragging: () => boolean
  beforeMeasure?: () => void
  fallbackFlip: (commit: () => void) => Promise<void>
  restoreFocus?: () => void
}) {
  const transitioning = ref(false)
  let active = true
  let cancelActive: (() => void) | undefined

  function canUseViewTransition() {
    return typeof document !== 'undefined'
      && typeof document.startViewTransition === 'function'
      && !document.hidden
      && !prefersReducedMotion()
      && !options.dragging()
      && !window.matchMedia('(forced-colors: active)').matches
  }

  function toggle(next = !options.focusMode()) {
    if (next === options.focusMode()) return
    cancelActive?.()
    if (!canUseViewTransition()) {
      if (document.hidden || prefersReducedMotion() || options.dragging()) {
        options.setFocusMode(next)
        return
      }
      transitioning.value = true
      void options.fallbackFlip(() => options.setFocusMode(next)).finally(() => {
        transitioning.value = false
      })
      return
    }

    options.beforeMeasure?.()
    const root = document.documentElement
    const artwork = findDirectorArtworkElement(options.stageRoot())
    let pendingCommit: (() => void) | undefined = () => options.setFocusMode(next)
    const commitOnce = () => {
      const fn = pendingCommit
      pendingCommit = undefined
      fn?.()
    }
    let closed = false
    let transition: ViewTransition | undefined
    const input = new AbortController()
    const listenerOptions = { signal: input.signal, capture: true, passive: true } as const

    function release() {
      if (closed) return
      closed = true
      if (cancelActive === cancel) cancelActive = undefined
      input.abort()
      releaseOwner()
      releaseMotion()
      if (artwork) artwork.style.removeProperty('view-transition-name')
      delete root.dataset.directorFocusTransition
      transitioning.value = false
      commitOnce()
    }
    function cancel() {
      if (closed) return
      transition?.skipTransition()
      release()
    }

    cancelActive = cancel
    transitioning.value = true
    const releaseOwner = ownViewTransition('director-focus', cancel)
    const releaseMotion = listenMotionChanges(() => {
      if (document.hidden || prefersReducedMotion()) cancel()
    })
    window.addEventListener('resize', cancel, listenerOptions)
    window.addEventListener('pagehide', cancel, listenerOptions)
    window.addEventListener('popstate', cancel, listenerOptions)
    document.addEventListener('pointerdown', cancel, listenerOptions)
    document.addEventListener('keydown', cancel, listenerOptions)
    document.addEventListener('wheel', cancel, listenerOptions)

    root.dataset.directorFocusTransition = ''
    if (artwork) artwork.style.setProperty('view-transition-name', 'director-focus-art')
    try {
      transition = document.startViewTransition(async () => {
        commitOnce()
        await nextTick()
      })
      void transition.ready.catch(cancel)
      void transition.finished.then(release, release)
    } catch {
      release()
    }
  }

  function onKeydown(event: KeyboardEvent) {
    if (!active || !options.focusMode() || options.dragging()) return
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (document.querySelector('dialog[open], [aria-modal="true"], [role="menu"][data-state="open"]')) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && focused.matches('input, textarea, select, [contenteditable]')) return
    event.preventDefault()
    const returnFocus = focused === document.body
    toggle(false)
    if (returnFocus) void nextTick(() => options.restoreFocus?.())
  }

  function stop() {
    active = false
    cancelActive?.()
  }

  onMounted(() => {
    active = true
    window.addEventListener('keydown', onKeydown)
  })
  onActivated(() => { active = true })
  onDeactivated(stop)
  onScopeDispose(() => {
    stop()
    window.removeEventListener('keydown', onKeydown)
  })
  return { toggle, transitioning, cancel: () => cancelActive?.() }
}
