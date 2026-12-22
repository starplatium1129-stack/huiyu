import { onDeactivated, onUnmounted } from 'vue'
import { createFluidMotion, FluidSpring } from '@/utils/fluidSpring'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { cssTimeToMilliseconds } from '@/utils/motionPreference'

/** 全屏与超大图查看器类名清单 */
const FLUID_FULLSCREEN_SELECTORS = [
  '.art-viewer',
  '.candidate-compare',
  '.pb-compare',
  '.inpaint-modal',
] as const

const FLUID_FULLSCREEN_SELECTOR = FLUID_FULLSCREEN_SELECTORS.join(', ')

/** Sample the existing spring once; native timelines keep fading while a newly
 * opened form lays out. Retarget from presentation and retain spring velocity. */
type Presentation = { value: number; velocity: number; opacity?: number; opacityVelocity?: number; backdrop?: number }
export type SurfaceLayers = (el: HTMLElement, opacity: { opacity: number }[], timing: KeyframeAnimationOptions,
  target: number, add: (animation: Animation) => void) => void
type SurfaceOptions = { animatePanel?: boolean; small?: boolean; layers?: SurfaceLayers }

const SURFACE_SAMPLE_HZ = 120
const SURFACE_MAX_SAMPLES = 240

function compositedMotion(el: HTMLElement, panel: HTMLElement, initial: Presentation, frequency: number, damping: number,
  transform: ((progress: number) => string) | undefined, write: (progress: number, backdrop?: boolean, opacity?: number) => void,
  layered?: SurfaceLayers,
) {
  const spring = new FluidSpring(initial.value, frequency, damping)
  spring.velocity = initial.velocity
  // Alpha never oscillates: a closing spring can cross zero and rebound without
  // briefly revealing the departing text again. Both channels survive reversal.
  const alpha = new FluidSpring(initial.opacity ?? Math.max(0, Math.min(1, initial.value)), damping < 1 ? 8 : frequency)
  alpha.velocity = initial.opacityVelocity ?? (damping < 1 ? 0 : initial.velocity)
  let activeFrequency = frequency, activeDamping = damping, activeAlphaFrequency = alpha.frequency
  let effects: Animation[] = []
  let origin = { ...initial, target: initial.value, opacity: alpha.value, opacityVelocity: alpha.velocity }
  let done: (() => void) | undefined, version = 0, active = false, disposed = false
  let fallback: ReturnType<typeof createFluidMotion> | null = null
  const cancel = () => { for (const effect of effects.splice(0)) effect.cancel() }
  const finish = () => {
    if (!active || disposed) return
    active = false; spring.snap(); alpha.snap(); write(spring.value, true, alpha.value)
    const callback = done; done = undefined; cancel(); callback?.()
  }
  const stopPreference = listenMotionChanges(() => { if (document.hidden || prefersReducedMotion()) finish() })
  const capture = () => {
    if (active && effects[0]) {
      const elapsed = Math.max(0, Number(effects[0].currentTime) || 0) / 1000
      const replay = new FluidSpring(origin.value, activeFrequency, activeDamping)
      replay.velocity = origin.velocity; replay.to(origin.target)
      replay.step(elapsed)
      spring.value = replay.value; spring.velocity = replay.velocity
      const alphaReplay = new FluidSpring(origin.opacity, activeAlphaFrequency)
      alphaReplay.velocity = origin.opacityVelocity; alphaReplay.to(origin.target)
      alphaReplay.step(elapsed)
      alpha.value = alphaReplay.value; alpha.velocity = alphaReplay.velocity
    }
    return { value: spring.value, velocity: spring.velocity, opacity: alpha.value, opacityVelocity: alpha.velocity }
  }
  return {
    capture,
    to(targets: number[], instant = false, callback?: () => void) {
      if (disposed) return
      if (fallback) { fallback.to([targets[0], targets[0]], instant, callback); return }
      const backdropOpacity = active && el instanceof HTMLDialogElement ? getComputedStyle(el, '::backdrop').opacity : String(initial.backdrop ?? spring.value)
      capture()
      version++; const token = version
      cancel(); done = callback; active = true; spring.to(targets[0]); alpha.to(targets[0])
      write(spring.value, false, alpha.value)
      if (instant || document.hidden || prefersReducedMotion()) { finish(); return }
      // macOS asymmetric surface physics: openings settle with light elasticity,
      // while dismissals are critically damped and ~30% brisker without rebound.
      const closing = targets[0] === 0
      activeFrequency = closing ? frequency * 1.32 : frequency
      activeDamping = closing ? 1 : damping
      activeAlphaFrequency = closing ? Math.max(9.5, activeFrequency) : alpha.frequency
      origin = { value: spring.value, velocity: spring.velocity, target: spring.target, opacity: alpha.value, opacityVelocity: alpha.velocity }
      const sample = new FluidSpring(spring.value, activeFrequency, activeDamping)
      sample.velocity = spring.velocity; sample.to(spring.target)
      const fade = new FluidSpring(alpha.value, activeAlphaFrequency)
      fade.velocity = alpha.velocity; fade.to(alpha.target)
      const progress = [sample.value]
      const opacity = [{ opacity: fade.value }]
      for (let frame = 0; frame < SURFACE_MAX_SAMPLES && (!sample.settled || !fade.settled); frame++) {
        progress.push(sample.step(1 / SURFACE_SAMPLE_HZ)); opacity.push({ opacity: fade.step(1 / SURFACE_SAMPLE_HZ) })
        // Release an invisible menu without waiting for subpixel spring travel.
        // Dialog scrims and thumbnail flights have their own, longer timelines.
        if (!layered && !(el instanceof HTMLDialogElement) && targets[0] === 0
          && fade.value <= 1 / 255 && fade.velocity <= 0) break
      }
      const transforms = transform ? progress.map(value => ({ transform: transform(value) })) : null
      const timing = { duration: Math.max(1, (progress.length - 1) * 1000 / SURFACE_SAMPLE_HZ), fill: 'both' as const, easing: 'linear' }
      try {
        const root = el.animate(panel === el && transforms ? opacity.map((value, index) => ({ ...value, ...transforms[index] })) : opacity,
          layered ? { ...timing, pseudoElement: '::before' } : timing)
        effects.push(root)
        layered?.(el, opacity, timing, targets[0], animation => { effects.push(animation) })
        if (panel !== el && transforms) effects.push(panel.animate(transforms, timing))
        if (el instanceof HTMLDialogElement) {
          // Inspira UI AnimatedModal separates scrim fading from panel motion.
          // Adapted from 04c57ab62b9713872ebbf68988dff1836ed3d764; MIT notice: assets/licenses/inspira-ui.txt.
          const style = getComputedStyle(el)
          effects.push(el.animate([{ opacity: backdropOpacity }, { opacity: spring.target }], {
            ...timing, duration: Math.min(timing.duration, cssTimeToMilliseconds(style.getPropertyValue('--motion-surface'))),
            easing: style.getPropertyValue('--ease-out').trim(), pseudoElement: '::backdrop',
          }))
        }
        for (const effect of effects) void effect.finished.catch(() => {})
        void root.finished.then(() => { if (token === version) finish() }, () => { if (token === version) finish() })
      } catch {
        version++; active = false; done = undefined; cancel()
        fallback = createFluidMotion([spring.value, alpha.value], ([value, opacity]) => {
          spring.value = value; alpha.value = opacity; spring.velocity = alpha.velocity = 0
          write(value, true, opacity)
        }, frequency)
        fallback.to([targets[0], targets[0]], instant, callback)
      }
    },
    settle() { if (fallback) fallback.settle(); else finish() },
    dispose() { disposed = true; active = false; version++; done = undefined; cancel(); fallback?.dispose(); stopPreference() },
  }
}

/** Vue Transition hooks: v-show keeps the same physical surface during reversal. */
export function createFluidSurface(panelSelector?: string, options: SurfaceOptions = {}) {
  type Surface = { motion: ReturnType<typeof compositedMotion>; restore: () => void }
  const motions = new Map<HTMLElement, Surface>()
  function surface(el: HTMLElement, initial: Presentation): Surface {
    const existing = motions.get(el)
    if (existing) return existing
    const panel = (panelSelector ? (el.matches(panelSelector) ? el : el.querySelector<HTMLElement>(panelSelector)) : null) ?? el
    // Reka popper wrappers are transparent positioning shells. Putting opacity or
    // will-change: opacity on the wrapper creates a Chromium Backdrop Root that
    // blinds the inner panel's backdrop-filter until the spring finishes settling.
    const host = panel !== el && el.hasAttribute('data-reka-popper-content-wrapper') ? panel : el
    const original = {
      opacity: host.style.opacity,
      transform: panel.style.transform,
      backdrop: host.style.getPropertyValue('--fluid-backdrop-opacity'),
      willChange: host.style.willChange,
      panelWillChange: panel.style.willChange,
      viewerBackdrop: host.style.getPropertyValue('--viewer-backdrop-opacity'),
    }
    const restore = () => {
      host.style.opacity = original.opacity
      panel.style.transform = original.transform
      host.style.willChange = original.willChange
      if (panel !== host) panel.style.willChange = original.panelWillChange
      if (original.backdrop) host.style.setProperty('--fluid-backdrop-opacity', original.backdrop)
      else host.style.removeProperty('--fluid-backdrop-opacity')
      if (original.viewerBackdrop) host.style.setProperty('--viewer-backdrop-opacity', original.viewerBackdrop)
      else host.style.removeProperty('--viewer-backdrop-opacity')
    }
    // Dialogs use their own CSS origin; anchored Reka surfaces own collision
    // geometry. A distant trigger must not pull a centered modal sideways.
    const rect = panel.getBoundingClientRect()
    const isFullscreenViewer = panel.matches(FLUID_FULLSCREEN_SELECTOR) || rect.width > innerWidth * 0.85 || rect.height > innerHeight * 0.85

    // Image previews animate their own source-to-image proxy; moving the
    // containing surface too would shift both ends of that path.
    const imageTransition = host.hasAttribute('data-image-transition')
    const layered = imageTransition ? options.layers : undefined
    // Large image/form surfaces keep their geometry while fading. Scaling them
    // invalidates intrinsic layout and image layers during the opening frames.
    // Reduced motion settles per operation; don't permanently freeze a surface
    // created while that preference is enabled when the user turns it off later.
    const stationary = imageTransition || isFullscreenViewer || !options.animatePanel && rect.width >= 640 && rect.height >= 400
    const tooltip = options.small && panel.classList.contains('studio-tooltip')
    const themeStyle = document.documentElement.dataset.themeStyle || 'atelier'
    const modalStyle = !options.small && !isFullscreenViewer ? themeStyle : null
    const spring = tooltip ? 8.4
      : options.small ? 6.2
      : isFullscreenViewer ? 3.2
      : modalStyle === 'terraria' ? 6.0
      : modalStyle === 'manga' ? 5.2
      : 5.2
    const damping = options.small && !tooltip ? .88
      : modalStyle === 'terraria' ? .96
      : modalStyle === 'manga' ? .85
      : modalStyle === 'atelier' ? .92
      : 1

    // Even an identity transform changes the containing block for fixed children.
    // Reka may flip data-side after mount. Leave direction in CSS so the
    // running keyframes follow the resolved side, including after a resize.
    const scale = options.small
      ? parseFloat(getComputedStyle(panel).getPropertyValue('--surface-enter-scale')) || .956
      : modalStyle === 'terraria' ? .95 : modalStyle === 'manga' ? .956 : .962
    const transform = stationary ? undefined : (progress: number) => {
      if (modalStyle === 'terraria') {
        const stepped = Math.max(0, Math.min(1, Math.round(progress * 5) / 5))
        const remaining = 1 - stepped
        return `translateY(${Math.round(remaining * 10)}px) scale(${(scale + (1 - scale) * stepped).toFixed(3)})`
      }
      const remaining = 1 - progress
      const shift = options.small
        ? `translate(calc(var(--surface-enter-x, 0px) * ${remaining}), calc(var(--surface-enter-y, 0px) * ${remaining}))`
        : `translate(calc(var(--dialog-enter-x, 0px) * ${remaining}), calc(var(--dialog-enter-y, ${modalStyle === 'manga' ? '14px' : '10px'}) * ${remaining}))`
      const tilt = modalStyle === 'manga' ? ` rotate(${(-0.85 * remaining).toFixed(3)}deg)` : ''
      return `${shift} scale(${(scale + (1 - scale) * progress).toFixed(4)})${tilt}`
    }
    const promote = () => {
      // Promote only while moving. rAF style writes otherwise keep large,
      // newly opened forms on the main-thread paint path.
      if (!layered) host.style.willChange = panel === host && !stationary ? 'opacity, transform' : 'opacity'
      if (panel !== host && !stationary) panel.style.willChange = 'transform'
    }
    const write = (progress: number, backdrop = true, opacity = progress) => {
      promote()
      // The proxy stays opaque while the backdrop and controls arrive separately.
      // This variable changes only at timeline handoff/settle in the native path.
      if (layered) host.style.setProperty('--viewer-backdrop-opacity', String(opacity))
      else host.style.opacity = String(opacity)
      // Native ::backdrop is a separate top-layer surface, not a child: fading
      // the dialog alone leaves a solid scrim that vanishes abruptly on close.
      if (backdrop && host instanceof HTMLDialogElement) host.style.setProperty('--fluid-backdrop-opacity', String(opacity))
      if (transform) panel.style.transform = transform(progress)
    }
    // The composited path catches unavailable/failed WAAPI and owns its fallback.
    const motion = compositedMotion(host, panel, initial, spring, damping, transform, write, layered)
    const current = { motion, restore }
    motions.set(el, current)
    return current
  }
  function enter(el: Element, done: () => void) {
    const element = el as HTMLElement
    // Vue `<Transition appear>` invokes `enter` on initial mount even when `v-show="false"`.
    // Skip animating hidden elements so they never leave a stale `value: 1` surface that
    // makes the real first open collapse into a 1ms 1→1 no-op.
    if (element.style.display === 'none') { done(); return }
    const existing = motions.get(element)
    if (existing) {
      const state = existing.motion.capture()
      if (state.value >= 1 && state.velocity === 0 && (state.opacity ?? 1) >= 1) {
        dispose(element)
        if (!options.layers) { done(); return }
      }
    }
    const current = surface(element, { value: 0, velocity: 0 })
    current.motion.to([1], false, () => { current.restore(); done() })
  }
  function leave(el: Element, done: () => void) {
    const element = el as HTMLElement
    const existing = motions.get(element)
    if (existing) {
      const state = existing.motion.capture()
      if (state.value <= 0 && state.velocity === 0 && (state.opacity ?? 0) <= 0) {
        dispose(element)
        // The image can already be moving before the viewer backdrop advances.
        // Its return flight still needs the exit layer even at zero opacity.
        if (!options.layers) { done(); return }
      }
    }
    surface(element, { value: 1, velocity: 0 }).motion.to([0], false, done)
  }
  function capture(el: Element) { return motions.get(el as HTMLElement)?.motion.capture() }
  function adopt(el: Element, state: Presentation) { dispose(el); surface(el as HTMLElement, state) }
  function dispose(el: Element) {
    const current = motions.get(el as HTMLElement)
    if (!current) return
    motions.delete(el as HTMLElement)
    current.motion.dispose(); current.restore()
  }
  function clear() { for (const el of [...motions.keys()]) dispose(el) }
  function finish(preserveExitLeases = false) {
    for (const [el, current] of [...motions]) {
      // An inert native-dialog exit releases itself after its visual timeline;
      // unmounting its business component must not remove that picture early.
      if (preserveExitLeases && el.closest('.fluid-dialog-exit')?.isConnected) continue
      current.motion.settle(); dispose(el)
    }
  }
  return { enter, leave, dispose, capture, adopt, clear, finish }
}

export function useFluidSurface(panelSelector?: string, options: SurfaceOptions = {}) {
  const surface = createFluidSurface(panelSelector, options)
  onDeactivated(surface.finish)
  onUnmounted(() => surface.finish(true))
  return surface
}
