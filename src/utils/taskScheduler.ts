// All slices are cooperative: a running JS function (including module evaluation)
// cannot be preempted. Keep each admission small and yield again after async I/O.
import { isWindowVisible, observeWindowVisibility } from '@/platform/windowVisibility'

type TaskHost = { postTask?: (work: () => void, options: { priority: 'background'; signal: AbortSignal }) => Promise<void>; yield?: () => Promise<void> }
type BrowserNavigator = Navigator & { scheduling?: { isInputPending?: (options: { includeContinuous: boolean }) => boolean } }
type Step = (signal: AbortSignal) => void | Promise<unknown>
const host = () => (window as Window & { scheduler?: TaskHost }).scheduler
const QUIET_MS = 380
const SLICE_GAP_MS = 96
const gestures = ['pointerdown', 'wheel', 'keydown', 'touchmove', 'scroll'] as const
const interruptions = new Set<() => void>()
let quietUntil = 0
let nextSliceAt = 0

/** Also called when router intent or the overlay stack changes without input. */
export function interruptBackgroundWork() {
  quietUntil = performance.now() + QUIET_MS
  for (const interrupt of interruptions) interrupt()
}

export function onBackgroundInterrupt(interrupt: () => void): () => void {
  if (!interruptions.size) {
    for (const name of gestures) window.addEventListener(name, interruptBackgroundWork, { capture: true, passive: true })
  }
  interruptions.add(interrupt)
  return () => {
    interruptions.delete(interrupt)
    if (!interruptions.size) for (const name of gestures) window.removeEventListener(name, interruptBackgroundWork, true)
  }
}

function hasPendingInput() {
  return (navigator as BrowserNavigator).scheduling?.isInputPending?.({ includeContinuous: true }) ?? false
}

/** Resume in a later browser task, never just a Promise microtask. */
export async function yieldToBrowser() {
  const scheduler = host()
  if (scheduler?.yield) await scheduler.yield()
  else await new Promise<void>(resolve => window.setTimeout(resolve, 0))
}

interface SliceOptions {
  delay?: number
  spacing?: number
  blocked?: () => boolean
  // Byte-only work is safe to abandon and retry. Non-idempotent work is not.
  retryOnInterrupt?: boolean
}

/** After two paints, admit one step in an idle window and at background priority.
 * Hidden native windows sleep, input cancels pending admission, and independent
 * startup jobs leave a gap rather than all dispatching imports on the same turn. */
export function scheduleBackgroundSteps(steps: readonly Step[], options: SliceOptions = {}): () => void {
  if (typeof window === 'undefined' || !steps.length) return () => {}
  let index = 0, stopped = false, painted = false
  let shown = false, due = 0, frame = 0
  let timer: number | undefined, idle: number | undefined
  let posted: AbortController | undefined, running: AbortController | undefined
  let detachVisibility: (() => void) | undefined, detachInput: (() => void) | undefined
  function cancelAdmission(keepTimer = false) {
    if (!keepTimer) { window.clearTimeout(timer); timer = undefined }
    if (idle !== undefined) { window.cancelIdleCallback(idle); idle = undefined }
    posted?.abort(); posted = undefined
  }
  function stop() {
    stopped = true; cancelAdmission(); running?.abort(); running = undefined
    window.cancelAnimationFrame(frame); detachVisibility?.(); detachInput?.()
  }
  function sleepFor() { return Math.max(0, Math.max(due, quietUntil, nextSliceAt) - performance.now()) }
  function wake() {
    if (stopped || !painted || !shown || running || posted || idle !== undefined || timer !== undefined) return
    timer = window.setTimeout(() => {
      timer = undefined
      if (!isWindowVisible()) return
      if (deferAdmission()) return
      if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
        idle = window.requestIdleCallback(deadline => {
          idle = undefined
          if (!deadline.didTimeout && deadline.timeRemaining() < 2) retry()
          else post()
        })
      } else post()
    }, sleepFor())
  }
  function retry(delay = SLICE_GAP_MS) { due = Math.max(due, performance.now() + delay); wake() }
  function deferAdmission() {
    if (sleepFor() > 1) { wake(); return true }
    // No polling at animation-frame cadence while a modal or slow route stays open.
    if (options.blocked?.()) { retry(750); return true }
    if (hasPendingInput()) { retry(); return true }
    return false
  }
  function post() {
    if (stopped || !shown) return
    const scheduler = host(), ticket = new AbortController()
    posted = ticket
    const admit = () => {
      if (ticket.signal.aborted || stopped) return
      posted = undefined
      if (deferAdmission()) return
      nextSliceAt = performance.now() + SLICE_GAP_MS
      const work = new AbortController()
      running = work
      void (async () => {
        try { await steps[index]!(work.signal) }
        catch (error) { if (!work.signal.aborted) console.warn('[background-task]', error) }
        if (stopped || running !== work) return
        running = undefined
        if (++index === steps.length) { stop(); return }
        due = performance.now() + (options.spacing ?? 650)
        wake()
      })()
    }
    if (scheduler?.postTask) {
      void scheduler.postTask(admit, { priority: 'background', signal: ticket.signal }).catch(error => {
        if (!ticket.signal.aborted) { console.warn('[background-task]', error); stop() }
      })
    } else admit() // Already in an idle callback or its setTimeout fallback.
  }
  function interrupt() {
    // A long scroll only updates quietUntil. Do not tear down/recreate a timer
    // per wheel event; the single sleeping timer rechecks the latest deadline.
    cancelAdmission(shown)
    if (options.retryOnInterrupt && running) { running.abort(); running = undefined }
    wake()
  }
  detachInput = onBackgroundInterrupt(interrupt)
  detachVisibility = observeWindowVisibility(visible => {
    shown = visible
    if (!visible) interrupt()
    else {
      if (!painted && !frame) {
        frame = window.requestAnimationFrame(() => {
          frame = window.requestAnimationFrame(() => {
            frame = 0; painted = true; due = performance.now() + (options.delay ?? 0); wake()
          })
        })
      }
      wake()
    }
  })
  return stop
}
