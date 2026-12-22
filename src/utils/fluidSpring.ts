import { cancelFrame, frame, spring, type FrameData } from 'motion'
import { listenMotionChanges, prefersReducedMotion } from './motionPreference'

/** Interaction tuning adapted from Caho1/open-claude-ui, MIT © 2026 Caho1. */
const SURFACE_SPRING = { stiffness: 340, damping: 32, mass: 1 } as const
export const SURFACE_FREQUENCY = Math.sqrt(SURFACE_SPRING.stiffness / SURFACE_SPRING.mass) / (2 * Math.PI)
export const SURFACE_DAMPING = SURFACE_SPRING.damping / (2 * Math.sqrt(SURFACE_SPRING.stiffness * SURFACE_SPRING.mass))
export const SELECTION_SPRING = { frequency: 3.9, damping: .82 } as const
export const TOGGLE_SPRING = { frequency: 3.1, damping: .80 } as const
export const GALLERY_SPRING = { frequency: 3.6, damping: .94 } as const
const WAAPI_SAMPLE_HZ = 120
const WAAPI_MAX_SAMPLES = 180

/** Adapt Motion's generator to the mutable presentation captured by WAAPI owners. */
export class FluidSpring {
  velocity = 0
  target: number
  private trajectory?: { generator: ReturnType<typeof spring>; elapsed: number; value: number; velocity: number; target: number }
  constructor(public value: number, readonly frequency = 5, readonly damping = 1) { this.target = value }
  to(target: number) { this.target = target }
  snap(target = this.target) { this.value = this.target = target; this.velocity = 0; this.trajectory = undefined }
  step(seconds: number) {
    if (this.settled) return this.value
    let trajectory = this.trajectory
    if (!trajectory || trajectory.value !== this.value || trajectory.velocity !== this.velocity || trajectory.target !== this.target) {
      const frequency = 2 * Math.PI * this.frequency
      trajectory = this.trajectory = {
        generator: spring({ keyframes: [this.value, this.target], velocity: this.velocity,
          stiffness: frequency ** 2, damping: 2 * this.damping * frequency, mass: 1, restDelta: .001, restSpeed: .01 }),
        elapsed: 0, value: this.value, velocity: this.velocity, target: this.target,
      }
    }
    trajectory.elapsed += Math.max(0, seconds) * 1000
    const sample = trajectory.generator.next(trajectory.elapsed)
    this.value = trajectory.value = sample.value
    this.velocity = trajectory.velocity = trajectory.generator.velocity?.(trajectory.elapsed) ?? 0
    if (sample.done) this.snap()
    return this.value
  }
  get settled() { return this.value === this.target && this.velocity === 0 }
}

/** Use Motion's shared frame loop; hidden/reduced motion settles, disposal is terminal. */
export function createFluidMotion(values: number[], write: (values: number[]) => void, frequency = 5, damping = 1,
  velocities?: readonly number[]) {
  const springs = values.map((value, index) => {
    const axis = new FluidSpring(value, frequency, damping)
    axis.velocity = velocities?.[index] ?? 0
    return axis
  })
  let scheduled = false, last: number | null = null
  let active = false, disposed = false, revision = 0
  let complete: (() => void) | undefined
  const render = () => write(springs.map(spring => spring.value))
  function stop() {
    cancelFrame(tick)
    scheduled = false; last = null
  }
  function finish() {
    if (disposed || !active) return
    stop(); active = false
    springs.forEach(spring => spring.snap())
    const done = complete; complete = undefined
    render(); done?.()
  }
  function schedule() {
    if (disposed || !active || scheduled) return
    scheduled = true
    frame.update(tick, true)
  }
  function tick({ timestamp: now }: FrameData) {
    if (disposed || !active) return
    const current = revision
    const dt = last === null ? 1 / 60 : Math.max(0, (now - last) / 1000)
    last = now
    springs.forEach(spring => spring.step(dt)); render()
    // A write callback may dispose or retarget the surface synchronously.
    if (disposed || !active || revision !== current) return
    if (springs.every(spring => spring.settled)) finish()
    else schedule()
  }
  function preference() { if (prefersReducedMotion() || document.hidden) finish() }
  const stopListening = listenMotionChanges(preference)
  return {
    to(targets: number[], instant = false, done?: () => void) {
      if (disposed) return
      // Superseding a motion is cancellation, not completion. Its callback may
      // remove this surface or start another motion, even when this one snaps.
      complete = undefined
      revision++; active = true; complete = done
      springs.forEach((spring, index) => spring.to(targets[index]))
      if (instant || prefersReducedMotion() || document.hidden || typeof requestAnimationFrame !== 'function') finish()
      else { render(); schedule() }
    },
    settle: finish,
    dispose() {
      if (disposed) return
      disposed = true; active = false; revision++
      stop(); complete = undefined
      stopListening()
    },
  }
}

export type SpringPresentation = { values: number[]; velocities: number[] }
export type ContentSpring = ReturnType<typeof createContentSpring>

/** Reading surfaces share the small-overlay spring, without scaling text. Sample
 * once for the compositor; capture both position and velocity before DOM remaps. */
export function createContentSpring(
  element: HTMLElement, initial: number[], frame: (values: number[]) => Keyframe,
  options: { velocities?: number[]; opacity?: number; frequency?: number; damping?: number } = {},
) {
  const springs = initial.map((value, index) => {
    const alpha = index === options.opacity
    const spring = new FluidSpring(value, options.frequency ?? (alpha ? 8 : SURFACE_FREQUENCY), options.damping ?? (alpha ? 1 : SURFACE_DAMPING))
    spring.velocity = options.velocities?.[index] ?? 0
    return spring
  })
  let effect: Animation | undefined, origin: SpringPresentation
  let samples: number[][] = []
  let done: (() => void) | undefined
  let revision = 0
  const snapshot = (): SpringPresentation => ({ values: springs.map(s => s.value), velocities: springs.map(s => s.velocity) })
  const capture = () => {
    if (effect) springs.forEach((spring, index) => {
      spring.value = origin.values[index]; spring.velocity = origin.velocities[index]
      const seconds = Math.max(0, Number(effect!.currentTime) || 0) / 1000
      spring.step(seconds)
      // Native keyframes interpolate samples linearly. Adopt that exact pose,
      // keeping the analytic velocity, even for a large interrupted card move.
      const cursor = Math.min(seconds * WAAPI_SAMPLE_HZ, samples.length - 1), frame = Math.floor(cursor)
      const value = samples[frame][index] + ((samples[frame + 1]?.[index] ?? samples[frame][index]) - samples[frame][index]) * (cursor - frame)
      spring.value = index === options.opacity ? Math.max(0, Math.min(1, value)) : value
    })
    return snapshot()
  }
  const cancel = () => { revision++; done = undefined; effect?.cancel(); effect = undefined }
  const finish = () => {
    const callback = done
    cancel(); springs.forEach(spring => spring.snap()); callback?.()
  }
  return {
    capture, cancel, finish,
    to(targets: number[], complete?: () => void) {
      capture(); cancel(); done = complete
      springs.forEach((spring, index) => spring.to(targets[index]))
      if (document.hidden || prefersReducedMotion() || typeof element.animate !== 'function') { finish(); return }
      origin = snapshot()
      const copies = springs.map(spring => {
        const copy = new FluidSpring(spring.value, spring.frequency, spring.damping)
        copy.velocity = spring.velocity; copy.to(spring.target)
        return copy
      })
      samples = [origin.values]
      for (let index = 0; index < WAAPI_MAX_SAMPLES && copies.some(spring => !spring.settled); index++) {
        samples.push(copies.map(spring => spring.step(1 / WAAPI_SAMPLE_HZ)))
      }
      const frames = samples.map(frame)
      const token = revision
      try {
        effect = element.animate(frames, { duration: Math.max(1, (frames.length - 1) * 1000 / WAAPI_SAMPLE_HZ), fill: 'both', easing: 'linear' })
        void effect.finished.then(() => { if (token === revision) finish() }, () => { if (token === revision) finish() })
      } catch { finish() }
    },
  }
}
