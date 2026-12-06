import type { ObjectDirective } from 'vue'
import { observeWindowVisibility } from '@/platform/windowVisibility'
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
  let loading = false
  function reconcile() {
    if (disposed) return
    if (!allowsLiquidGlass()) { renderer?.stop(); renderer = undefined; return }
    if (mount) {
      if (visible) renderer ??= mount()
      renderer?.setPaused(!visible)
    } else if (visible && !loading) {
      loading = true
      void Promise.all([import('./fluidGlassRenderer'), import('../assets/css/glass-materials.css')]).then(([renderer]) => {
        mount = renderer.mountFluidGlass; loading = false; reconcile()
      }).catch(() => { loading = false /* Keep the existing frosted fallback if the optional chunk fails. */ })
    }
  }
  const preferences = new MutationObserver(reconcile)
  preferences.observe(root, { attributes: true, attributeFilter: ['data-glass-material', 'data-fluid-effects', 'data-reduced-glass', 'data-theme-style'] })
  queries.forEach(query => query.addEventListener('change', reconcile))
  const stopVisibility = observeWindowVisibility(value => { visible = value; reconcile() })
  installed = () => {
    if (disposed) return
    disposed = true
    preferences.disconnect()
    queries.forEach(query => query.removeEventListener('change', reconcile))
    stopVisibility()
    renderer?.stop(); renderer = undefined; installed = undefined
  }
  return installed
}
