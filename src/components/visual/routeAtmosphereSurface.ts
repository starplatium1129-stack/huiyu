import { observeWindowVisibility } from '@/platform/windowVisibility'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import type { AtmosphereCommand, AtmosphereScene, AtmosphereState } from '@/workers/routeAtmospherePainter'

const TONES = ['--ambient-primary', '--ambient-secondary', '--glass-atmosphere-highlight', '--ambient-mote-a', '--ambient-mote-b', '--ambient-mote-c']
const GATES = ['data-paused', 'data-overlay-open']
const PAUSED = '[data-paused="true"],[data-paused=""],[data-overlay-open="true"],[data-overlay-open=""]'
const PALETTE = ['style', 'class', 'data-theme', 'data-theme-style', 'data-theme-palette', 'data-fluid-effects', 'data-reduced-glass', 'data-motion', 'data-reduced-motion']

/** DOM only sends snapshots on lifecycle/input changes. The chosen renderer
 * owns its clock; there is no per-frame bridge or main-thread rAF in worker mode. */
export function mountAtmosphere(host: HTMLElement) {
  const root = document.documentElement
  let visible = !document.hidden, alive = true, started = false, pageActive = true
  let latest: AtmosphereState = { mode: 'paused' }, signature = ''
  let apply: ((state: AtmosphereState) => void) | undefined
  let dispose: (() => void) | undefined
  const systemReduce = matchMedia('(prefers-reduced-motion: reduce)')
  let box: DOMRectReadOnly | undefined
  const transparency = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)')
  function canvasFor(scene?: AtmosphereScene) {
    const canvas = document.createElement('canvas')
    canvas.width = scene ? Math.max(1, Math.ceil(scene.width / 4)) : 1
    canvas.height = scene ? Math.max(1, Math.ceil(scene.height / 4)) : 1
    // A transferred canvas cannot reacquire a main-thread context. Only
    // replace the owned node on a renderer failure, never on ordinary resize.
    host.replaceChildren(canvas)
    return canvas
  }
  function staticFallback() {
    if (!alive) return
    dispose?.()
    dispose = apply = undefined
    host.replaceChildren()
    host.dataset.renderer = 'static'
  }
  function mainFallback() {
    if (!alive) return
    dispose?.()
    dispose = apply = undefined
    const canvas = canvasFor(latest.mode === 'paused' ? undefined : latest.scene)
    void import('@/workers/routeAtmospherePainter').then(({ createAtmospherePainter }) => {
      if (!alive) return
      const painter = createAtmospherePainter(canvas)
      if (!painter) { staticFallback(); return }
      // A lost main context no longer has useful pixels; stop its clock.
      canvas.addEventListener('contextlost', staticFallback, { once: true })
      apply = painter.update
      dispose = painter.dispose
      host.dataset.renderer = 'main'
      apply(latest)
    }).catch(staticFallback)
  }
  function start(scene: AtmosphereScene) {
    started = true
    if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' ||
        typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') { mainFallback(); return }
    try {
      const worker = new Worker(new URL('../../workers/routeAtmosphere.worker.ts', import.meta.url), { type: 'module', name: 'huiyu-route-atmosphere' })
      dispose = () => { worker.onmessage = worker.onerror = worker.onmessageerror = null; worker.terminate() }
      worker.onmessage = e => { if (e.data === 'unsupported') mainFallback() }
      worker.onerror = mainFallback
      worker.onmessageerror = mainFallback
      const surface = canvasFor(scene).transferControlToOffscreen()
      worker.postMessage({ canvas: surface, state: latest } satisfies AtmosphereCommand, [surface])
      apply = state => worker.postMessage({ state } satisfies AtmosphereCommand)
      host.dataset.renderer = 'worker'
    } catch { mainFallback() }
  }
  function pause() {
    if (latest.mode === 'paused') return
    signature = ''
    latest = { mode: 'paused' }
    apply?.(latest)
  }
  function sync() {
    if (!alive || !pageActive || !visible || document.hidden || transparency.matches ||
        root.matches(PAUSED) || host.matches(PAUSED) || host.dataset.renderer === 'static') { pause(); return }
    // Wait for the first post-layout observation instead of forcing layout in
    // Vue's mount hook; older WebViews measure only on actual lifecycle changes.
    if (!box && typeof ResizeObserver !== 'undefined') return
    const { width, height } = box ?? host.getBoundingClientRect()
    if (!width || !height) { pause(); return }
    const css = getComputedStyle(host)
    if (css.display === 'none') { pause(); return }
    const colors = TONES.map(key => css.getPropertyValue(key).trim() || 'transparent')
    // Chat can supply only an accent; director workspaces also supply a pair
    // of deliberately different character auras. Don't replace the latter.
    if (root.style.getPropertyValue('--active-character-accent') || root.style.getPropertyValue('--character-accent')) {
      const accent = css.getPropertyValue('--mote-accent').trim()
      for (const [i, aura, weight, gain] of [
        [0, '--character-aura', 24, '--glass-atmosphere-aura'],
        [1, '--character-aura-secondary', 14, '--glass-atmosphere-aura-secondary'],
      ] as const) {
        if (!root.style.getPropertyValue(aura))
          colors[i] = `color-mix(in srgb, color-mix(in srgb, ${accent} ${weight}%, transparent) ${css.getPropertyValue(gain).trim()}, transparent)`
      }
    }
    const scene: AtmosphereScene = {
      width, height, viewportHeight: innerHeight,
      rem: Number.parseFloat(getComputedStyle(root).fontSize) || 16,
      colors,
      highlightStop: (Number.parseFloat(css.getPropertyValue('--glass-atmosphere-highlight-stop')) || 70) / 100,
      moteOpacity: Number.parseFloat(css.getPropertyValue('--atmosphere-mote-opacity') || '.62'),
    }
    const mode = root.dataset.reducedMotion === 'true' || systemReduce.matches || prefersReducedMotion() ? 'still' : 'animate'
    const next = { mode, scene } as const
    const key = JSON.stringify(next)
    if (key === signature) return
    signature = key
    latest = next
    if (!started) start(scene)
    else apply?.(next)
  }
  const attrs = new MutationObserver(sync)
  attrs.observe(root, { attributes: true, attributeFilter: [...GATES, ...PALETTE] })
  attrs.observe(host, { attributes: true, attributeFilter: GATES })
  const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(([entry]) => { box = entry.contentRect; sync() }) : undefined
  resize?.observe(host)
  const hide = () => { pageActive = false; pause() }
  const show = () => { pageActive = true; sync() }
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', show)
  window.addEventListener('resize', sync)
  transparency.addEventListener('change', sync)
  const releaseMotion = listenMotionChanges(sync)
  const releaseVisibility = observeWindowVisibility(value => { visible = value; sync() })
  return () => {
    alive = false
    attrs.disconnect()
    resize?.disconnect()
    releaseMotion(); releaseVisibility()
    transparency.removeEventListener('change', sync)
    window.removeEventListener('resize', sync)
    window.removeEventListener('pagehide', hide)
    window.removeEventListener('pageshow', show)
    dispose?.()
  }
}
