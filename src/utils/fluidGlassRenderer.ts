import { canUseLiquidGlassMotion, observeGlassSurfaces } from './fluidGlass'
import { listenMotionChanges, prefersReducedMotion } from './motionPreference'

type GlassOpticalProfile = 'clear' | 'droplet' | 'lens'
type FilterDefinition = { filter: SVGFilterElement; url: string }
type CacheEntry = FilterDefinition & { key: string; refs: number }
type WarmedDroplet = { key: string; width: number; height: number; isStatic: boolean }
type SurfaceState = { cacheKey?: string; visible: boolean; positioned?: boolean; warmed?: WarmedDroplet }

const LIGHT_SELECTOR = ':is(button,a,.studio-glass--interactive)[data-fluid-glass]:not(.nav-brand), .nav .nav-brand, .viewer-close, .viewer-nav, .viewer-mode-switch, .directory-pocket, .compare-handle[data-fluid-glass]'
const FLEX_SELECTOR = '.studio-glass--interactive, .viewer-close, .viewer-nav, .viewer-mode-switch, .directory-pocket'
const DISABLED_SELECTOR = ':disabled, [aria-disabled="true"], [data-disabled]'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_REFRACT_PIXELS = 160 * 1024
const CACHE_LIMIT = 64
const PROFILES: Record<GlassOpticalProfile, { rimFactor: number; rimCap: number; zoomRatio: number; zoomCap: number; bend: number; disp: number }> = {
  lens:    { rimFactor: 0.275, rimCap: Infinity, zoomRatio: 1.29, zoomCap: Infinity, bend: 1.7,  disp: 0.065 },
  droplet: { rimFactor: 0.44,  rimCap: 22,       zoomRatio: 1.26, zoomCap: 22,       bend: 1.54, disp: 0.042 },
  clear:   { rimFactor: 0.28,  rimCap: 34,       zoomRatio: 1.12, zoomCap: 24,       bend: 1.15, disp: 0 },
}

function resolveOpticalProfile(element: HTMLElement): GlassOpticalProfile | null {
  if (element.hasAttribute('data-glass-lens')) return 'lens'
  if (element.hasAttribute('data-glass-droplet')) return 'droplet'
  if (element.getAttribute('data-fluid-glass') === 'clear' || element.classList.contains('companion-toolbar')) return 'clear'
  return null
}
let sequence = 0

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

function buildDisplacementFilter(width: number, height: number, radius: number, squircle: boolean, profile: GlassOpticalProfile): FilterDefinition {
  const cfg = PROFILES[profile]
  const shortSide = Math.min(width, height), longSide = Math.max(width, height)
  const rim = Math.min(cfg.rimCap, shortSide * cfg.rimFactor)
  const zoomScale = Math.min(longSide * (1 - 1 / cfg.zoomRatio), cfg.zoomCap)
  const bevelScale = 2 * rim * cfg.bend / (1 - zoomScale / longSide)
  const totalScale = zoomScale + bevelScale
  const halfScale = totalScale * 0.5 || 1

  const scale = width <= 48 && height <= 48 ? 1 : Math.min(0.45, 64 / width, 48 / height)
  const cw = Math.max(2, Math.ceil(width * scale)), ch = Math.max(2, Math.ceil(height * scale))
  const buf = new ArrayBuffer(56 + cw * ch * 4)
  const dv = new DataView(buf)
  dv.setUint16(0, 0x424d)
  dv.setUint32(2, buf.byteLength, true)
  dv.setUint32(10, 56, true)
  dv.setUint32(14, 40, true)
  dv.setInt32(18, cw, true)
  dv.setInt32(22, -ch, true)
  dv.setUint16(26, 1, true)
  dv.setUint16(28, 32, true)
  new Uint32Array(buf, 56).fill(0xff808080)
  const bytes = new Uint8Array(buf, 56)

  const halfW = width / 2, halfH = height / 2
  const cr = Math.min(halfW, halfH, Math.max(0, radius))
  const innerW = Math.max(0, halfW - cr), innerH = Math.max(0, halfH - cr)
  const halfCh = (ch + 1) >> 1, halfCw = (cw + 1) >> 1

  for (let y = 0; y < halfCh; y++) {
    const py = (y + 0.5) * height / ch - halfH
    const qy = -py - innerH
    const cy = qy > 0 ? qy : 0
    const magY = (-py / longSide) * zoomScale
    for (let x = 0; x < halfCw; x++) {
      const px = (x + 0.5) * width / cw - halfW
      const qx = -px - innerW
      const cx = qx > 0 ? qx : 0
      let depth = cr - Math.max(qx, qy), nx = qx >= qy ? -1 : 0, ny = qx < qy ? -1 : 0
      if (cx > 0 && cy > 0) {
        const level = squircle ? (cx ** 4 + cy ** 4) ** 0.25 : Math.hypot(cx, cy)
        const gx = squircle ? (cx / level) ** 3 : cx / level
        const gy = squircle ? (cy / level) ** 3 : cy / level
        const slope = squircle ? Math.hypot(gx, gy) : 1
        depth = (cr - level) / slope; nx = -gx / slope; ny = -gy / slope
      }
      const bend = depth >= 0 && depth < rim ? 1 - Math.sqrt((depth / rim) * (2 - depth / rim)) : 0
      const magX = (-px / longSide) * zoomScale
      const dx = Math.min(127, Math.round(((magX - nx * bend * bevelScale * 0.5) / halfScale) * 127))
      const dy = Math.min(127, Math.round(((magY - ny * bend * bevelScale * 0.5) / halfScale) * 127))
      const rx = cw - 1 - x, ry = ch - 1 - y
      let i = (y * cw + x) * 4; bytes[i + 2] = 128 + dx; bytes[i + 1] = 128 + dy
      i = (y * cw + rx) * 4; bytes[i + 2] = 128 - dx; bytes[i + 1] = 128 + dy
      i = (ry * cw + x) * 4; bytes[i + 2] = 128 + dx; bytes[i + 1] = 128 - dy
      i = (ry * cw + rx) * 4; bytes[i + 2] = 128 - dx; bytes[i + 1] = 128 - dy
    }
  }

  const url = URL.createObjectURL(new Blob([buf], { type: 'image/bmp' }))
  const filter = el('filter', { id: `atelier-glass-${++sequence}`, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', x: 0, y: 0, width, height, 'color-interpolation-filters': 'sRGB' })
  filter.append(el('feImage', { href: url, x: 0, y: 0, width, height, preserveAspectRatio: 'none', result: 'map' }))

  if (cfg.disp === 0) {
    filter.append(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: totalScale.toFixed(2), xChannelSelector: 'R', yChannelSelector: 'G' }))
  } else {
    const disp = bevelScale * cfg.disp
    const channels = [
      ['red', totalScale - disp, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0'],
      ['green', totalScale, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0'],
      ['blue', totalScale + disp, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0'],
    ] as const
    for (const [name, s, row] of channels) {
      filter.append(
        el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: s.toFixed(2), xChannelSelector: 'R', yChannelSelector: 'G', result: `s-${name}` }),
        el('feColorMatrix', { in: `s-${name}`, type: 'matrix', values: `${row}  0 0 0 0 1`, result: name }),
      )
    }
    filter.append(
      el('feBlend', { in: 'red', in2: 'green', mode: 'screen', result: 'rg' }),
      el('feBlend', { in: 'rg', in2: 'blue', mode: 'screen', result: 'rgb' }),
      el('feComposite', { in: 'rgb', in2: 's-green', operator: 'in' }),
    )
  }
  return { filter, url }
}

function mountFluidGlassOptics() {
  const definitions = el('svg', { class: 'fluid-glass-definitions', 'aria-hidden': 'true', focusable: 'false', width: 0, height: 0 })
  const defs = document.createElementNS(SVG_NS, 'defs')
  definitions.append(defs); document.body.append(definitions)
  const canRefract = CSS.supports('backdrop-filter', 'url("#fluid-glass")') && /\b(?:Chrome|Chromium)\//.test(navigator.userAgent)

  const surfaces = new Map<HTMLElement, SurfaceState>()
  const cache = new Map<string, CacheEntry>()
  const pending = new Set<HTMLElement>()
  const pendingWarm = new Set<HTMLElement>()
  const warmed = new WeakMap<HTMLElement, WarmedDroplet>()
  let frame = 0, paused = false

  function evictIfNeeded() {
    if (cache.size <= CACHE_LIMIT) return
    for (const [k, entry] of cache) {
      if (entry.refs <= 0) { entry.filter.remove(); URL.revokeObjectURL(entry.url); cache.delete(k) }
      if (cache.size <= CACHE_LIMIT) break
    }
  }
  function detachFilter(element: HTMLElement, state: SurfaceState) {
    if (state.cacheKey) {
      const prev = cache.get(state.cacheKey)
      if (prev) prev.refs = Math.max(0, prev.refs - 1)
      state.cacheKey = undefined
    }
    element.classList.remove('fluid-glass-refractive')
    element.style.removeProperty('--fluid-glass-filter')
  }
  function attachFilter(element: HTMLElement, state: SurfaceState, entry: CacheEntry) {
    if (state.cacheKey === entry.key) return
    detachFilter(element, state)
    entry.refs++
    state.cacheKey = entry.key
    element.style.setProperty('--fluid-glass-filter', `url("#${entry.filter.id}")`)
    element.classList.add('fluid-glass-refractive')
  }
  function resolveFilter(width: number, height: number, style: CSSStyleDeclaration, profile: GlassOpticalProfile) {
    const raw = style.borderTopLeftRadius, corner = Number.parseFloat(raw) || 0
    const radius = Math.min(width / 2, height / 2, raw.endsWith('%') ? Math.min(width, height) * corner / 100 : corner)
    const curve = style.getPropertyValue('corner-top-left-shape')
    const squircle = curve === 'squircle' || curve === 'superellipse(2)'
    const w = Math.max(4, Math.round(width / 4) * 4)
    const h = Math.max(4, Math.round(height / 4) * 4)
    const r = Math.round(radius / 2) * 2
    const key = `${w}:${h}:${r}:${squircle}:${profile}`
    let entry = cache.get(key)
    if (entry) cache.delete(key)
    else {
      const built = buildDisplacementFilter(w, h, r, squircle, profile)
      defs.append(built.filter)
      entry = { ...built, key, refs: 0 }
    }
    cache.set(key, entry)
    return entry
  }
  function release(element: HTMLElement) {
    const state = surfaces.get(element)
    if (!state) return
    sizes.unobserve(element); intersection.unobserve(element); pending.delete(element)
    detachFilter(element, state)
    if (state.positioned) element.classList.remove('fluid-glass-positioned')
    element.classList.remove('fluid-glass-chrome')
    surfaces.delete(element)
    evictIfNeeded()
  }
  function schedule() {
    if (!frame && !paused) frame = requestAnimationFrame(paint)
  }
  function queue(element: HTMLElement) {
    pending.add(element)
    schedule()
  }
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement)) continue
      const state = surfaces.get(entry.target)
      if (!state) continue
      const box = entry.borderBoxSize?.[0]
      if (state.warmed && box && Math.round(box.inlineSize) === state.warmed.width
        && Math.round(box.blockSize) === state.warmed.height) continue
      state.warmed = undefined
      queue(entry.target)
    }
  })
  const intersection = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement)) continue
      const state = surfaces.get(entry.target)
      if (!state) continue
      state.visible = entry.isIntersecting
      if (state.visible && !state.warmed) queue(entry.target)
    }
  })

  function paint() {
    frame = 0
    if (paused) return
    const dpr = window.devicePixelRatio || 1
    if (pendingWarm.size && canUseLiquidGlassMotion()) {
      for (const element of pendingWarm) {
        if (!element.isConnected) continue
        const width = element.offsetWidth, height = element.offsetHeight
        if (!width || !height || width * height * dpr * dpr > MAX_REFRACT_PIXELS) { warmed.delete(element); continue }
        const style = getComputedStyle(element)
        const { key } = resolveFilter(width, height, style, 'droplet')
        warmed.set(element, { key, width, height, isStatic: style.position === 'static' })
      }
    }
    pendingWarm.clear()
    const items = [...pending]
    pending.clear()
    for (const element of items) {
      const state = surfaces.get(element)
      if (!state || !state.visible || !element.isConnected) continue
      const width = element.offsetWidth, height = element.offsetHeight
      if (!width || !height) continue
      const style = getComputedStyle(element)
      if (!state.positioned && style.position === 'static') { element.classList.add('fluid-glass-positioned'); state.positioned = true }
      const profile = resolveOpticalProfile(element)
      if (!profile || !canRefract || width * height * dpr * dpr > MAX_REFRACT_PIXELS) { detachFilter(element, state); continue }

      attachFilter(element, state, resolveFilter(width, height, style, profile))
    }
    evictIfNeeded()
  }

  const unobserve = observeGlassSurfaces((element, mounted) => {
    if (!mounted) { release(element); return }
    const profile = resolveOpticalProfile(element)
    if (!profile) return
    if (profile === 'clear'
      && element.parentElement?.closest('[data-fluid-glass="clear"], .companion-toolbar, .gallery-toolbar, .browse-toolbar')) return
    const state: SurfaceState = { visible: false }
    surfaces.set(element, state)
    element.classList.add('fluid-glass-chrome')
    // Warm droplets attach without measuring on the input path. Observers still verify their size.
    const warm = profile === 'droplet' && !paused ? warmed.get(element) : undefined
    const entry = warm && cache.get(warm.key)
    if (entry) {
      cache.delete(entry.key); cache.set(entry.key, entry)
      state.warmed = warm
      if (warm.isStatic) { element.classList.add('fluid-glass-positioned'); state.positioned = true }
      attachFilter(element, state, entry)
    }
    sizes.observe(element); intersection.observe(element)
  })

  return {
    prewarmGlassElement(element: HTMLElement) {
      if (!canRefract) return
      pendingWarm.add(element)
      schedule()
    },
    setPaused(value: boolean) {
      if (paused === value) return
      paused = value
      if (paused) { cancelAnimationFrame(frame); frame = 0; pendingWarm.clear() }
      else if (pending.size || pendingWarm.size) schedule()
    },
    stop() {
      unobserve(); sizes.disconnect(); intersection.disconnect(); cancelAnimationFrame(frame); pending.clear(); pendingWarm.clear()
      for (const element of surfaces.keys()) release(element)
      for (const entry of cache.values()) { entry.filter.remove(); URL.revokeObjectURL(entry.url) }
      cache.clear(); definitions.remove()
    },
  }
}

function mountGlassLight(selector: string) {
  const clip = document.createElement('span'), shine = document.createElement('span')
  clip.className = 'fluid-glass-optics'; clip.setAttribute('aria-hidden', 'true'); shine.className = 'fluid-glass-sheen'
  clip.append(shine)
  let target: HTMLElement | undefined, bounds: DOMRect | undefined, frame = 0, x = 0, y = 0, keyboard = false, paused = false
  let lastRawTarget: EventTarget | null = null
  let directional = false
  let press: { id: number; x: number; y: number; flex: boolean; circular: boolean } | undefined
  let savedTransform: { value: string; priority: string } | undefined
  const clearTransform = () => {
    if (!target || !savedTransform) return
    target.style.setProperty('transform', savedTransform.value, savedTransform.priority)
    savedTransform = undefined
  }
  const clearDirection = () => {
    if (!directional) return
    target?.style.removeProperty('--glass-light-x')
    target?.style.removeProperty('--glass-light-y')
    target?.style.removeProperty('--glass-light-rim')
    directional = false
  }
  const clear = () => {
    cancelAnimationFrame(frame)
    frame = 0
    clip.remove()
    target?.classList.remove('fluid-glass-light-anchor')
    clearDirection()
    clearTransform()
    target = bounds = press = undefined
    lastRawTarget = null
    keyboard = false
  }
  const select = (source: EventTarget | null) => {
    if (paused || prefersReducedMotion() || document.documentElement.dataset.reducedMotion === 'true') return false
    if (source === lastRawTarget) return Boolean(target)
    const next = source instanceof Element ? source.closest<HTMLElement>(selector) : null
    const enabled = next && !next.matches(DISABLED_SELECTOR) ? next : undefined
    if (enabled !== target) { clear(); target = enabled }
    lastRawTarget = source
    return Boolean(target)
  }
  const paint = () => {
    frame = 0
    if (!target?.isConnected || target.matches(DISABLED_SELECTOR)
      || prefersReducedMotion() || document.documentElement.dataset.reducedMotion === 'true') { clear(); return }
    bounds ??= target.getBoundingClientRect()
    if (clip.parentElement !== target) {
      if (getComputedStyle(target).position === 'static') target.classList.add('fluid-glass-light-anchor')
      target.append(clip)
    }
    const localX = x - bounds.left, localY = y - bounds.top
    const dx = keyboard ? 0 : localX - bounds.width / 2, dy = keyboard ? 0 : localY - bounds.height / 2
    if (keyboard || localX < 0 || localX > bounds.width || localY < 0 || localY > bounds.height) clearDirection()
    else {
      target.style.setProperty('--glass-light-x', `${Math.max(0, Math.min(100, 100 * localX / Math.max(1, bounds.width)))}%`)
      target.style.setProperty('--glass-light-y', `${Math.max(0, Math.min(100, 100 * localY / Math.max(1, bounds.height)))}%`)
      if (!directional) {
        target.style.setProperty('--glass-light-rim', 'var(--liquid-rim-top)')
        directional = true
      }
    }
    const pressed = keyboard || Boolean(press)
    shine.style.transform = `translate3d(calc(-50% + ${dx}px),calc(-50% + ${dy}px),0) scale(${pressed ? 1.12 : 1})`
    shine.style.opacity = pressed ? '.36' : '.22'
    if (press?.flex) {
      const offsetX = x - press.x, offsetY = y - press.y
      const travel = Math.hypot(offsetX, offsetY)
      const pull = 2.5 / (12 + travel)
      const vertical = Math.abs(offsetY) / (8 + Math.abs(offsetX) + Math.abs(offsetY))
      const sx = press.circular ? 1.045 : 1.035 - .06 * vertical
      const sy = press.circular ? 1.045 : .975 + .06 * vertical
      savedTransform ??= { value: target.style.transform, priority: target.style.getPropertyPriority('transform') }
      target.style.transform = `translate3d(${offsetX * pull}px,${offsetY * pull}px,0) scale(${sx},${sy})`
    }
  }
  const schedule = () => { if (!frame && target) frame = requestAnimationFrame(paint) }
  const pointer = (e: PointerEvent) => {
    if (press && e.pointerId !== press.id) return
    if (e.pointerType === 'touch' && !press && e.type !== 'pointerdown') return
    if (e.type === 'pointerdown') lastRawTarget = null
    if ((!press?.flex && !select(e.target)) || !target) return
    x = e.clientX; y = e.clientY; keyboard = false
    if (e.type === 'pointerdown' && e.button === 0) {
      const flex = target.matches(FLEX_SELECTOR)
      if (e.pointerType === 'touch' && !flex) { clear(); return }
      press = { id: e.pointerId, x, y, flex, circular: target.matches('.viewer-close, .viewer-nav') }
    } else if (press && e.buttons === 0) {
      press = undefined
      clearTransform()
    }
    schedule()
  }
  const leave = (e: PointerEvent) => { if (target && !press?.flex && !(e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) clear() }
  const key = (e: KeyboardEvent) => { if (!press && !e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.closest('button,a,[role="button"],[role="tab"],[role="radio"]') && select(e.target)) { keyboard = true; schedule() } }
  const release = (event: PointerEvent) => {
    if (press?.id !== event.pointerId) return
    if (event.pointerType === 'touch' || !(event.target instanceof Node && target?.contains(event.target))) { clear(); return }
    press = undefined
    clearTransform()
    schedule()
  }
  const releaseKey = () => { if (keyboard) clear() }
  const resize = () => { bounds = undefined; schedule() }
  const stopMotion = listenMotionChanges(() => { if (!canUseLiquidGlassMotion() || document.hidden) clear() })
  document.addEventListener('pointermove', pointer, { passive: true })
  document.addEventListener('pointerdown', pointer, { passive: true })
  document.addEventListener('pointerout', leave)
  document.addEventListener('keydown', key)
  window.addEventListener('pointerup', release); window.addEventListener('pointercancel', clear)
  window.addEventListener('keyup', releaseKey); window.addEventListener('resize', resize)
  return {
    setPaused(value: boolean) { paused = value; if (value) clear() },
    stop() {
      clear(); stopMotion()
      document.removeEventListener('pointermove', pointer); document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('pointerout', leave); document.removeEventListener('keydown', key)
      window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', clear)
      window.removeEventListener('keyup', releaseKey); window.removeEventListener('resize', resize)
    },
  }
}

/** Mount optical backdrop refraction and pointer sheen with window-blur pause degradation. */
export function mountFluidGlass() {
  if (!CSS.supports('backdrop-filter', 'blur(1px)') && !CSS.supports('-webkit-backdrop-filter', 'blur(1px)')) return
  const stopOptics = mountFluidGlassOptics(), glassLight = mountGlassLight(LIGHT_SELECTOR)
  const root = document.documentElement
  let hiddenPaused = false, windowBlurred = typeof document.hasFocus === 'function' ? !document.hasFocus() : false
  let scrollTimer: ReturnType<typeof setTimeout> | undefined
  const syncPaused = () => {
    const paused = hiddenPaused || windowBlurred
    if (paused) root.dataset.glassPaused = ''
    else delete root.dataset.glassPaused
    const throttle = paused || scrollTimer !== undefined
    stopOptics.setPaused(throttle); glassLight.setPaused(throttle)
  }
  syncPaused()
  const wakeFromFocus = () => { if (windowBlurred && !hiddenPaused) { windowBlurred = false; syncPaused() } }
  const stopScrolling = () => { clearTimeout(scrollTimer); scrollTimer = undefined; syncPaused() }
  const scroll = () => { if (hiddenPaused || windowBlurred) return; const starting = scrollTimer === undefined; clearTimeout(scrollTimer); scrollTimer = setTimeout(stopScrolling, 140); if (starting) syncPaused() }
  const handleBlur = () => { windowBlurred = true; syncPaused() }
  const handleFocus = () => { windowBlurred = false; syncPaused() }
  document.addEventListener('pointerdown', wakeFromFocus, { passive: true }); document.addEventListener('keydown', wakeFromFocus)
  window.addEventListener('scroll', scroll, { passive: true, capture: true }); window.addEventListener('blur', handleBlur); window.addEventListener('focus', handleFocus)
  return {
    prewarmGlassElement: stopOptics.prewarmGlassElement,
    setPaused(value: boolean) { hiddenPaused = value; if (value) stopScrolling(); syncPaused() },
    stop() {
      clearTimeout(scrollTimer); stopOptics.stop(); glassLight.stop(); delete root.dataset.glassPaused
      document.removeEventListener('pointerdown', wakeFromFocus); document.removeEventListener('keydown', wakeFromFocus)
      window.removeEventListener('scroll', scroll, true); window.removeEventListener('blur', handleBlur); window.removeEventListener('focus', handleFocus)
    },
  }
}
