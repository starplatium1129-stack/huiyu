import type { ObjectDirective } from 'vue'
import { observeWindowVisibility } from '@/platform/windowVisibility'
import { scheduleBackgroundSteps } from './taskScheduler'
import { prefersReducedMotion } from './motionPreference'

const surfaces = new Set<HTMLElement>()
const observers = new Set<(element: HTMLElement, mounted: boolean) => void>()
let renderer: ReturnType<typeof import('./fluidGlassRenderer').mountFluidGlass> | undefined
let glassFallbacks: MediaQueryList[] | undefined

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

function update(element: HTMLElement, enabled: boolean) {
  if (enabled === surfaces.has(element)) return
  if (enabled) surfaces.add(element)
  else surfaces.delete(element)
  for (const observer of observers) observer(element, enabled)
}

export const glassOptics: ObjectDirective<HTMLElement, boolean | undefined> = {
  mounted: (element, binding) => update(element, binding.value !== false),
  updated: (element, binding) => update(element, binding.value !== false),
  unmounted: element => update(element, false),
}

/** Only authored surfaces are registered. KeepAlive roots can reappear later. */
export function observeGlassSurfaces(observer: (element: HTMLElement, mounted: boolean) => void) {
  observers.add(observer)
  for (const element of surfaces) observer(element, true)
  return () => { observers.delete(observer) }
}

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
  function reconcile() {
    if (disposed) return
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
  preferences.observe(root, { attributes: true, attributeFilter: ['data-glass-material', 'data-fluid-effects', 'data-reduced-glass', 'data-theme-style'] })
  queries.forEach(query => query.addEventListener('change', reconcile))
  const stopVisibility = observeWindowVisibility(value => { visible = value; reconcile() })
  installed = () => {
    if (disposed) return
    disposed = true; pending?.(); pending = undefined
    preferences.disconnect()
    queries.forEach(query => query.removeEventListener('change', reconcile))
    stopVisibility()
    renderer?.stop(); renderer = undefined; installed = undefined
  }
  return installed
}
