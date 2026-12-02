import type { LensDimensions } from './fluidGlassLens.worker'
import { observeGlassSurfaces } from './fluidGlassSurfaces'
import { listenMotionChanges, prefersReducedMotion } from './motionPreference'

const CHROME_SELECTOR = [
  '.companion-toolbar',
  '.gallery-selection-dock[data-fluid-glass]',
  '.gallery-orbit-navigation[data-fluid-glass]',
  '.drawing-jump-links[data-fluid-glass]',
  '.viewer-close[data-fluid-glass]',
  '.viewer-nav[data-fluid-glass]',
  '.viewer-mode-switch[data-fluid-glass]',
  '.directory-pocket[data-fluid-glass]',
].join(', ')
const SVG_NS = 'http://www.w3.org/2000/svg'
let sequence = 0

function preloadMap(dataUrl: string): Promise<void> {
  return new Promise(resolve => {
    const img = new Image()
    img.src = dataUrl
    if (typeof img.decode === 'function') {
      img.decode().then(() => resolve(), () => resolve())
    } else {
      img.onload = () => resolve()
      img.onerror = () => resolve()
    }
  })
}

/** Static backdrop refraction is sized only on mount/resize. Pointer motion
 * continues to use the existing transform/opacity light, never animated filters. */
function mountFluidGlassOptics() {
  const definitions = document.createElementNS(SVG_NS, 'svg')
  definitions.classList.add('fluid-glass-definitions')
  definitions.setAttribute('aria-hidden', 'true'); definitions.setAttribute('focusable', 'false')
  definitions.setAttribute('width', '0'); definitions.setAttribute('height', '0')
  const defs = document.createElementNS(SVG_NS, 'defs')
  definitions.append(defs); document.body.append(definitions)
  const filters = window.CSS.supports('backdrop-filter', 'url("#fluid-glass")')
  type Surface = { filter?: SVGFilterElement; geometry: string; visible: boolean; requested?: LensDimensions }
  const surfaces = new Map<HTMLElement, Surface>()
  const maps = new Map<string, string | null>()
  let worker: Worker | undefined
  let workingOn: string | undefined
  let canGenerate = filters && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
  const pending = new Set<HTMLElement>()
  let frame = 0, paused = false
  function queue(element: HTMLElement) {
    pending.add(element)
    if (!frame && !paused) frame = requestAnimationFrame(paint)
  }
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) if (entry.target instanceof HTMLElement) queue(entry.target)
  })
  function release(element: HTMLElement) {
    sizes.unobserve(element); intersection.unobserve(element); pending.delete(element)
    surfaces.get(element)?.filter?.remove(); surfaces.delete(element)
    element.classList.remove('fluid-glass-chrome', 'fluid-glass-refractive')
    element.style.removeProperty('--fluid-glass-filter')
  }
  const intersection = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement)) continue
      const state = surfaces.get(entry.target)
      if (!state) continue
      state.visible = entry.isIntersecting
      if (state.visible) queue(entry.target)
    }
  })
  function applyMap(element: HTMLElement, state: Surface, { width, height, rim }: LensDimensions, map: string) {
    const filter = state.filter ?? document.createElementNS(SVG_NS, 'filter')
    if (!state.filter) { filter.id = `atelier-glass-${++sequence}`; defs.append(filter); state.filter = filter }
    filter.setAttribute('filterUnits', 'userSpaceOnUse'); filter.setAttribute('primitiveUnits', 'userSpaceOnUse')
    filter.setAttribute('x', '-16'); filter.setAttribute('y', '-16')
    filter.setAttribute('width', String(width + 32)); filter.setAttribute('height', String(height + 32))
    filter.setAttribute('color-interpolation-filters', 'sRGB')
    const blur = document.createElementNS(SVG_NS, 'feGaussianBlur')
    blur.setAttribute('in', 'SourceGraphic')
    blur.setAttribute('stdDeviation', '5.5')
    blur.setAttribute('result', 'softened')
    const image = document.createElementNS(SVG_NS, 'feImage')
    image.setAttribute('x', '0'); image.setAttribute('y', '0')
    image.setAttribute('href', map); image.setAttribute('width', String(width)); image.setAttribute('height', String(height))
    image.setAttribute('preserveAspectRatio', 'none'); image.setAttribute('result', 'lens')
    const bend = document.createElementNS(SVG_NS, 'feDisplacementMap')
    bend.setAttribute('in', 'softened'); bend.setAttribute('in2', 'lens')
    bend.setAttribute('scale', Math.min(16, rim * 1.35).toFixed(2))
    bend.setAttribute('xChannelSelector', 'R'); bend.setAttribute('yChannelSelector', 'G')
    filter.replaceChildren(blur, image, bend)
    const geometry = state.geometry
    void preloadMap(map).then(() => {
      if (!element.isConnected || surfaces.get(element) !== state || state.geometry !== geometry) return
      element.style.setProperty('--fluid-glass-filter', `url("#${filter.id}")`)
      element.classList.add('fluid-glass-refractive')
    })
  }
  function stopWorker() {
    canGenerate = false
    worker?.terminate()
    worker = undefined
    workingOn = undefined
  }
  function updateMaps() {
    if (paused) return
    let next: Surface | undefined
    for (const [element, state] of surfaces) {
      if (!state.requested || !state.visible || !element.isConnected) continue
      const map = maps.get(state.geometry)
      if (map === undefined) {
        next ??= state
      } else {
        if (map) applyMap(element, state, state.requested, map)
        state.requested = undefined
      }
    }
    if (!next || workingOn || !canGenerate) return
    try {
      if (!worker) {
        worker = new Worker(new URL('./fluidGlassLens.worker.ts', import.meta.url), { type: 'module' })
        worker.onerror = stopWorker
        worker.onmessageerror = stopWorker
        worker.onmessage = (event: MessageEvent<string | null>) => {
          if (!workingOn) return
          if (maps.size >= 16) maps.delete(maps.keys().next().value!)
          maps.set(workingOn, event.data)
          workingOn = undefined
          updateMaps()
        }
      }
      workingOn = next.geometry
      worker.postMessage(next.requested)
    } catch { stopWorker() }
  }
  function paint() {
    frame = 0
    if (paused) return
    const measurements = [...pending].filter(element => element.isConnected && surfaces.get(element)?.visible).map(element => {
      const width = element.offsetWidth, height = element.offsetHeight
      const raw = getComputedStyle(element).borderTopLeftRadius
      const corner = Number.parseFloat(raw) || 0
      const radius = Math.min(width / 2, height / 2, raw.endsWith('%') ? Math.min(width, height) * corner / 100 : corner)
      return { element, width, height, radius }
    })
    pending.clear()
    for (const { element, width, height, radius } of measurements) {
      const state = surfaces.get(element)
      if (!state || !element.isConnected || !width || !height || !filters) continue
      const geometry = `${width}:${height}:${radius}`
      if (state.geometry === geometry) continue
      const rim = Math.min(13, Math.max(7, Math.min(width, height) * .18))
      state.geometry = geometry
      state.requested = { width, height, radius, rim }
    }
    updateMaps()
  }
  const unobserve = observeGlassSurfaces((element, mounted) => {
    if (!mounted) { release(element); return }
    if (element.parentElement?.closest(CHROME_SELECTOR) || element.closest('.gallery-toolbar, .browse-toolbar')) return
    surfaces.set(element, { geometry: '', visible: false })
    element.classList.add('fluid-glass-chrome')
    sizes.observe(element); intersection.observe(element)
  })
  return {
    setPaused(value: boolean) {
      if (paused === value) return
      paused = value
      if (paused) { cancelAnimationFrame(frame); frame = 0 }
      else {
        if (pending.size) frame = requestAnimationFrame(paint)
        else updateMaps()
      }
    },
    stop() {
      unobserve(); sizes.disconnect(); intersection.disconnect(); cancelAnimationFrame(frame); pending.clear()
      stopWorker(); maps.clear()
      for (const element of surfaces.keys()) release(element)
      definitions.remove()
    },
  }
}

// Match floating glass chrome only; inline segmented controls stay clean inside panels.
const FLUID_GLASS_SELECTOR = '.nav, .nav-more-menu, .companion-toolbar, [data-fluid-glass]:where(:not(.gallery-toolbar *, .browse-toolbar *, .studio-segments))'
const lights = new WeakMap<HTMLElement, { layer: HTMLElement; light: HTMLElement }>()

/** Native backdrop filters paint the material. JS moves one compositor light. */
export function mountFluidGlass() {
  if (!window.CSS?.supports('backdrop-filter', 'blur(1px)')) return
  const stopOptics = mountFluidGlassOptics()
  const root = document.documentElement
  let surfaceTarget: HTMLElement | undefined, lit: HTMLElement | undefined, box: DOMRect | undefined
  let frame = 0, x = 0, y = 0, pressed = false, centered = false, paused = false
  let scrollTimer: ReturnType<typeof setTimeout> | undefined
  function clear() {
    cancelAnimationFrame(frame); frame = 0; pressed = centered = false
    if (lit) lights.get(lit)?.light.style.removeProperty('opacity')
    lit = surfaceTarget = box = undefined
  }
  function surface(target: EventTarget | null) {
    const element = target instanceof Element ? target.closest(FLUID_GLASS_SELECTOR) : null
    return element instanceof HTMLElement ? element : undefined
  }
  function createLight(element: HTMLElement, needsPosition: boolean) {
    const layer = document.createElement('div'), light = document.createElement('div')
    layer.className = 'fluid-glass-optics'; layer.setAttribute('aria-hidden', 'true')
    light.className = 'fluid-glass-sheen'; layer.append(light)
    if (needsPosition) element.classList.add('fluid-glass-positioned')
    element.classList.add('fluid-glass-lit')
    element.prepend(layer)
    const entry = { layer, light }
    lights.set(element, entry)
    return entry
  }
  function present() {
    if (frame || paused) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const element = surfaceTarget
      if (!element?.isConnected) { clear(); return }
      box ??= element.getBoundingClientRect()
      if (!centered && (x < box.left || x > box.right || y < box.top || y > box.bottom)) { clear(); return }
      const existing = lights.get(element)
      const needsPosition = existing?.layer.parentElement !== element && getComputedStyle(element).position === 'static'
      // Do every layout read before writing or attaching the first light.
      if (lit && lit !== element) lights.get(lit)?.light.style.removeProperty('opacity')
      const { light } = existing?.layer.parentElement === element ? existing : createLight(element, needsPosition)
      lit = element
      const dx = centered ? 0 : x - box.left - box.width / 2
      const dy = centered ? 0 : y - box.top - box.height / 2
      const scale = pressed ? ' scale(1.12)' : ''
      light.style.transform = `translate3d(calc(-50% + ${dx}px),calc(-50% + ${dy}px),0)${scale}`
      light.style.opacity = pressed ? '.36' : '.22'
    })
  }
  function move(event: PointerEvent) {
    if (paused || event.pointerType === 'touch' || prefersReducedMotion()) return
    const element = surface(event.target)
    if (!element) { clear(); return }
    if (surfaceTarget !== element) { surfaceTarget = element; box = undefined }
    centered = false; x = event.clientX; y = event.clientY; present()
  }
  function press(event: PointerEvent) {
    move(event)
    if (surfaceTarget) { pressed = true; present() }
  }
  function release() { if (centered) clear(); else { pressed = false; if (surfaceTarget) present() } }
  function leave(event: PointerEvent) { if (!event.relatedTarget) clear() }
  function key(event: KeyboardEvent) {
    if (paused || event.repeat || prefersReducedMotion() || !['Enter', ' '].includes(event.key) || !(event.target instanceof Element)
      || !event.target.closest('button,a,[role="button"],[role="tab"],[role="radio"]')) return
    const element = surface(event.target)
    if (!element) return
    if (surfaceTarget !== element) { surfaceTarget = element; box = undefined }
    centered = pressed = true; present()
  }
  function refreshGeometry() { box = undefined; if (surfaceTarget) present() }
  function stopScrolling() {
    clearTimeout(scrollTimer); scrollTimer = undefined
    delete root.dataset.glassScrolling
  }
  function scroll() {
    if (paused) return
    refreshGeometry()
    if (scrollTimer === undefined) root.dataset.glassScrolling = ''
    else clearTimeout(scrollTimer)
    scrollTimer = setTimeout(stopScrolling, 140)
  }
  const stopMotion = listenMotionChanges(() => { if (prefersReducedMotion()) clear() })
  document.addEventListener('pointermove', move, { passive: true })
  document.addEventListener('pointerdown', press, { passive: true })
  document.addEventListener('pointerout', leave, { passive: true })
  document.addEventListener('keydown', key)
  window.addEventListener('pointerup', release)
  window.addEventListener('pointercancel', clear)
  window.addEventListener('keyup', release)
  window.addEventListener('scroll', scroll, { passive: true, capture: true })
  window.addEventListener('resize', refreshGeometry)
  window.addEventListener('blur', clear)
  return {
    setPaused(value: boolean) {
      paused = value
      if (value) { clear(); stopScrolling() }
      stopOptics.setPaused(value)
    },
    stop() {
      clear(); stopScrolling(); stopMotion(); stopOptics.stop()
      document.removeEventListener('pointermove', move); document.removeEventListener('pointerdown', press)
      document.removeEventListener('pointerout', leave); document.removeEventListener('keydown', key)
      window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', clear)
      window.removeEventListener('keyup', release); window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', refreshGeometry); window.removeEventListener('blur', clear)
    },
  }
}
