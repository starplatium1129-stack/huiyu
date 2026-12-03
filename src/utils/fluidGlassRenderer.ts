import { observeGlassSurfaces } from './fluidGlass'
import { listenMotionChanges, prefersReducedMotion } from './motionPreference'

type GlassOpticalProfile = 'clear' | 'droplet' | 'lens'
type CacheEntry = { filter: SVGFilterElement; url: string; refs: number }

const LIGHT_SELECTOR = ':is(button,a,.studio-glass--interactive)[data-fluid-glass]:not(.nav-brand), .nav .nav-brand, .viewer-close, .viewer-nav, .viewer-mode-switch, .directory-pocket, .compare-handle[data-fluid-glass]'
const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_REFRACT_PIXELS = 160 * 1024
const CACHE_LIMIT = 48
const PROFILES: Record<GlassOpticalProfile, { rimFactor: number; rimCap: number; zoomRatio: number; zoomCap: number; bend: number; disp: number }> = {
  lens:    { rimFactor: 0.275, rimCap: Infinity, zoomRatio: 1.29, zoomCap: Infinity, bend: 1.7,  disp: 0.065 },
  droplet: { rimFactor: 0.42,  rimCap: 20,       zoomRatio: 1.22, zoomCap: 20,       bend: 1.42, disp: 0 },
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

function buildDisplacementFilter(width: number, height: number, radius: number, squircle: boolean, profile: GlassOpticalProfile): Omit<CacheEntry, 'refs'> {
  const cfg = PROFILES[profile]
  const shortSide = Math.min(width, height), longSide = Math.max(width, height)
  const rim = Math.min(cfg.rimCap, shortSide * cfg.rimFactor)
  const zoomScale = Math.min(longSide * (1 - 1 / cfg.zoomRatio), cfg.zoomCap)
  const bevelScale = 2 * rim * cfg.bend / (1 - zoomScale / longSide)
  const totalScale = zoomScale + bevelScale
  const halfScale = totalScale * 0.5 || 1

  const scale = width <= 64 && height <= 64 ? 1 : Math.min(0.5, 192 / width, 144 / height)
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

  const surfaces = new Map<HTMLElement, { cacheKey?: string; visible: boolean; positioned?: boolean }>()
  const cache = new Map<string, CacheEntry>()
  const pending = new Set<HTMLElement>()
  let frame = 0, paused = false

  function evictIfNeeded() {
    if (cache.size <= CACHE_LIMIT) return
    for (const [k, entry] of cache) {
      if (entry.refs <= 0) { entry.filter.remove(); URL.revokeObjectURL(entry.url); cache.delete(k) }
      if (cache.size <= CACHE_LIMIT) break
    }
  }
  function detachFilter(element: HTMLElement, state: { cacheKey?: string }) {
    if (state.cacheKey) {
      const prev = cache.get(state.cacheKey)
      if (prev) prev.refs = Math.max(0, prev.refs - 1)
      state.cacheKey = undefined
    }
    element.classList.remove('fluid-glass-refractive')
    element.style.removeProperty('--fluid-glass-filter')
  }
  function release(element: HTMLElement) {
    const state = surfaces.get(element)
    if (!state) return
    sizes.unobserve(element); intersection.unobserve(element); pending.delete(element)
    detachFilter(element, state)
    if (state.positioned) element.classList.remove('fluid-glass-positioned')
    element.classList.remove('fluid-glass-chrome')
    surfaces.delete(element)
  }
  function queue(element: HTMLElement) {
    pending.add(element)
    if (!frame && !paused) frame = requestAnimationFrame(paint)
  }
  const sizes = new ResizeObserver(entries => {
    for (const entry of entries) if (entry.target instanceof HTMLElement) queue(entry.target)
  })
  const intersection = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!(entry.target instanceof HTMLElement)) continue
      const state = surfaces.get(entry.target)
      if (!state) continue
      state.visible = entry.isIntersecting
      if (state.visible) queue(entry.target)
    }
  })

  function paint() {
    frame = 0
    if (paused) return
    const dpr = window.devicePixelRatio || 1
    const items = [...pending]
    pending.clear()
    for (const element of items) {
      const state = surfaces.get(element)
      const width = element.offsetWidth, height = element.offsetHeight
      if (!state || !state.visible || !element.isConnected || !width || !height) continue
      const style = getComputedStyle(element)
      if (style.position === 'static' && !state.positioned) { element.classList.add('fluid-glass-positioned'); state.positioned = true }
      const profile = resolveOpticalProfile(element)
      if (!profile || !canRefract || width * height * dpr * dpr > MAX_REFRACT_PIXELS) { detachFilter(element, state); continue }

      const raw = style.borderTopLeftRadius, corner = Number.parseFloat(raw) || 0
      const radius = Math.min(width / 2, height / 2, raw.endsWith('%') ? Math.min(width, height) * corner / 100 : corner)
      const curve = style.getPropertyValue('corner-top-left-shape')
      const squircle = curve === 'squircle' || curve === 'superellipse(2)'
      const key = `${width}:${height}:${radius}:${squircle}:${profile}`
      if (state.cacheKey === key) continue

      detachFilter(element, state)
      let entry = cache.get(key)
      if (entry) { cache.delete(key); cache.set(key, entry) }
      else {
        const built = buildDisplacementFilter(width, height, radius, squircle, profile)
        defs.append(built.filter)
        entry = { ...built, refs: 0 }
        cache.set(key, entry)
        evictIfNeeded()
      }
      entry.refs++
      state.cacheKey = key
      element.style.setProperty('--fluid-glass-filter', `url("#${entry.filter.id}")`)
      element.classList.add('fluid-glass-refractive')
    }
  }

  const unobserve = observeGlassSurfaces((element, mounted) => {
    if (!mounted) { release(element); return }
    if (!resolveOpticalProfile(element)) return
    if (!element.hasAttribute('data-glass-droplet') && !element.hasAttribute('data-glass-lens')
      && element.parentElement?.closest('[data-fluid-glass="clear"], .companion-toolbar, .gallery-toolbar, .browse-toolbar')) return
    surfaces.set(element, { visible: false })
    element.classList.add('fluid-glass-chrome')
    sizes.observe(element); intersection.observe(element)
  })

  return {
    setPaused(value: boolean) {
      if (paused === value) return
      paused = value
      if (paused) { cancelAnimationFrame(frame); frame = 0 }
      else if (pending.size) frame = requestAnimationFrame(paint)
    },
    stop() {
      unobserve(); sizes.disconnect(); intersection.disconnect(); cancelAnimationFrame(frame); pending.clear()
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
  let target: HTMLElement | undefined, bounds: DOMRect | undefined, frame = 0, x = 0, y = 0, pressed = false, keyboard = false, paused = false
  const clear = () => { cancelAnimationFrame(frame); frame = 0; clip.remove(); target?.classList.remove('fluid-glass-light-anchor'); target = bounds = undefined; pressed = keyboard = false }
  const select = (source: EventTarget | null) => {
    if (paused || prefersReducedMotion()) return false
    const next = source instanceof Element ? source.closest<HTMLElement>(selector) : null
    if (!next || next.matches(':disabled')) { if (target) clear(); return false }
    if (next !== target) { clear(); target = next }
    return true
  }
  const paint = () => {
    frame = 0
    if (!target?.isConnected) { clear(); return }
    bounds ??= target.getBoundingClientRect()
    if (clip.parentElement !== target) {
      if (getComputedStyle(target).position === 'static') target.classList.add('fluid-glass-light-anchor')
      target.append(clip)
    }
    const dx = keyboard ? 0 : x - bounds.left - bounds.width / 2, dy = keyboard ? 0 : y - bounds.top - bounds.height / 2
    shine.style.transform = `translate3d(calc(-50% + ${dx}px),calc(-50% + ${dy}px),0) scale(${pressed ? 1.12 : 1})`
    shine.style.opacity = pressed ? '.36' : '.22'
  }
  const schedule = () => { if (!frame && target) frame = requestAnimationFrame(paint) }
  const pointer = (e: PointerEvent) => { if (e.pointerType === 'touch') { if (target) clear(); return }; if (select(e.target)) { x = e.clientX; y = e.clientY; pressed = e.buttons !== 0; keyboard = false; schedule() } }
  const leave = (e: PointerEvent) => { if (target && !(e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) clear() }
  const key = (e: KeyboardEvent) => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.closest('button,a,[role="button"],[role="tab"],[role="radio"]') && select(e.target)) { pressed = keyboard = true; schedule() } }
  const release = () => { if (keyboard) clear(); else if (pressed) { pressed = false; schedule() } }
  const resize = () => { bounds = undefined; schedule() }
  const stopMotion = listenMotionChanges(() => { if (prefersReducedMotion()) clear() })
  document.addEventListener('pointermove', pointer, { passive: true })
  document.addEventListener('pointerdown', pointer, { passive: true })
  document.addEventListener('pointerout', leave)
  document.addEventListener('keydown', key)
  window.addEventListener('pointerup', release); window.addEventListener('pointercancel', clear)
  window.addEventListener('keyup', release); window.addEventListener('resize', resize)
  return {
    setPaused(value: boolean) { paused = value; if (value) clear() },
    stop() {
      clear(); stopMotion()
      document.removeEventListener('pointermove', pointer); document.removeEventListener('pointerdown', pointer)
      document.removeEventListener('pointerout', leave); document.removeEventListener('keydown', key)
      window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', clear)
      window.removeEventListener('keyup', release); window.removeEventListener('resize', resize)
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
    setPaused(value: boolean) { hiddenPaused = value; if (value) stopScrolling(); syncPaused() },
    stop() {
      clearTimeout(scrollTimer); stopOptics.stop(); glassLight.stop(); delete root.dataset.glassPaused
      document.removeEventListener('pointerdown', wakeFromFocus); document.removeEventListener('keydown', wakeFromFocus)
      window.removeEventListener('scroll', scroll, true); window.removeEventListener('blur', handleBlur); window.removeEventListener('focus', handleFocus)
    },
  }
}
