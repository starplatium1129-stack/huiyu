import type { ObjectDirective } from 'vue'
import { hostApi, invokeHost } from '@/platform/desktop/hostApi'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { scheduleBackgroundSteps } from './taskScheduler'
import { prefersReducedMotion } from './motionPreference'

const appearanceListeners = new Set<() => void>()
let renderer: ReturnType<typeof import('./fluidGlassRenderer').mountFluidGlass> | undefined
let glassFallbacks: MediaQueryList[] | undefined

export function listenGlassChanges(listener: () => void): () => void {
  appearanceListeners.add(listener)
  return () => { appearanceListeners.delete(listener) }
}

function fallbackQueries() {
  return glassFallbacks ??= ['(forced-colors: active)', '(prefers-contrast: more)', '(prefers-reduced-transparency: reduce)']
    .map(query => window.matchMedia(query))
}

function allowsLiquidGlass() {
  const { glassMaterial, fluidEffects, reducedGlass, themeStyle } = document.documentElement.dataset
  return glassMaterial === 'liquid' && fluidEffects !== 'low' && reducedGlass !== 'true' && themeStyle !== 'terraria'
    && !fallbackQueries().some(query => query.matches)
}

export function canUseLiquidGlassMotion() {
  return typeof document !== 'undefined' && allowsLiquidGlass()
    && document.documentElement.dataset.reducedMotion !== 'true' && !prefersReducedMotion()
}

export function prewarmGlassSurface(element: HTMLElement | null) {
  if (element && renderer && canUseLiquidGlassMotion()) renderer.prewarmGlassElement(element)
}

/** Directive retained for component compatibility; optical glass now renders on GPU without per-element SVG filters. */
export const glassOptics: ObjectDirective<HTMLElement, boolean | undefined> = {}

let installed: (() => void) | undefined

/** Painted mode has no pointer-light subscriptions or continuous frame loop. */
export function installFluidGlass(): () => void {
  if (installed) return installed
  if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const root = document.documentElement
  const queries = fallbackQueries()
  let disposed = false
  let visible = !document.hidden
  let mount: typeof import('./fluidGlassRenderer').mountFluidGlass | undefined
  let pending: (() => void) | undefined
  let lastBackdropKey = ''
  function syncNativeBackdrop() {
    const host = hostApi()
    if (!host || host.window.getCurrentWindow().label !== 'atelier') return
    // Keep native Windows 11 rounded corners and dark/light window frame synced
    // while preserving WebView2's fast opaque DirectComposition swapchain path.
    const mode = 'none'
    const dark = root.dataset.theme !== 'light'
    const key = `${mode}:${dark}`
    if (key === lastBackdropKey) return
    lastBackdropKey = key
    delete root.dataset.nativeMica
    void invokeHost<{ supported: boolean; active: boolean }>('window_backdrop_set', { mode, dark })
      .catch(() => {})
  }
  function reconcile() {
    if (disposed) return
    syncNativeBackdrop()
    for (const listener of appearanceListeners) listener()
    if (!allowsLiquidGlass()) {
      pending?.(); pending = undefined
      renderer?.stop(); renderer = undefined
      return
    }
    if (renderer) { renderer.setPaused(!visible); return }
    if (!visible || pending) return
    // A theme or visibility change during the import must not construct a stale
    // renderer. Its DOM reads/observer setup get their own later background slice.
    pending = scheduleBackgroundSteps([
      async signal => {
        if (mount) return
        const [module] = await Promise.all([import('./fluidGlassRenderer'), import('../assets/css/glass-materials.css')])
        if (!signal.aborted) mount = module.mountFluidGlass
      },
      () => {
        pending = undefined
        if (!disposed && visible && allowsLiquidGlass() && mount) renderer = mount()
      },
    ], { spacing: 0 })
  }
  const preferences = new MutationObserver(reconcile)
  preferences.observe(root, { attributes: true, attributeFilter: ['data-glass-material', 'data-fluid-effects', 'data-reduced-glass', 'data-theme-style', 'data-theme', 'data-reduced-motion', 'style'] })
  queries.forEach(query => query.addEventListener('change', reconcile))
  const stopVisibility = observeWindowVisibility(value => { visible = value; reconcile() })
  installed = () => {
    if (disposed) return
    disposed = true; pending?.(); pending = undefined
    delete root.dataset.nativeMica
    preferences.disconnect()
    queries.forEach(query => query.removeEventListener('change', reconcile))
    stopVisibility()
    renderer?.stop(); renderer = undefined; installed = undefined
  }
  return installed
}
