/**
 * Opt-in local fluidity marks for plan 009 F0.
 *
 * The public switch is inert until a benchmark (or a local diagnostic page)
 * sets window.__AICS_UI_FLUIDITY__.enabled = true. No
 * event is sent over the network; the bounded event list is read by the
 * benchmark from the same page.
 */

type UiFluidityPhase =
  | 'intent'
  | 'feedback-committed'
  | 'shell-ready'
  | 'primary-ready'
  | 'settled'
  | 'cancelled'

interface UiFluidityEvent {
  id: number
  phase: UiFluidityPhase
  path: string
  at: number
}

/** The browser exposes more fields, including raw URLs and DOM invokers. Do not retain them. */
interface LoafScript {
  startTime: number
  duration: number
  forcedStyleAndLayoutDuration: number
  sourceURL: string
  sourceCharPosition: number
}
interface NativeLoaf extends PerformanceEntry {
  blockingDuration: number
  styleAndLayoutStart: number
  scripts?: readonly LoafScript[]
}
interface LoafEntry {
  startTime: number
  duration: number
  blockingDuration: number
  styleAndLayoutStart: number
  scripts: LoafScript[]
}
interface UiFluidityRuntime {
  enabled?: boolean
  events?: UiFluidityEvent[]
  /** Local, chronological snapshot; no native entries, scripts or Window objects are held. */
  readonly loafEntries?: LoafEntry[]
  mark?: (phase: UiFluidityPhase, path?: string) => void
}

declare global {
  interface Window {
    __AICS_UI_FLUIDITY__?: UiFluidityRuntime
  }
}

const MAX_EVENTS = 2000
let nextNavigationId = 0
let activeNavigation: { id: number; path: string; terminalPhase?: 'settled' | 'cancelled' } | null = null
const navigationByPath = new Map<string, number>()
const navigationState = new Map<number, { path: string; terminalPhase?: 'settled' | 'cancelled' }>()

const LOAF_CAPACITY = 120
const PRIMARY_SCRIPTS = 4
let configured: UiFluidityRuntime | undefined
let stopLoaf: (() => void) | undefined

function scriptAsset(source: string): string {
  if (!source) return '(unattributed)'
  try {
    const url = new URL(source, location.href)
    // A path, fragment, query, data URL, or invoker can include user input or a token.
    // Only expose a build chunk basename, never the original URL.
    const asset = /\/_app\/([A-Za-z0-9_.-]{1,100}-[A-Za-z0-9_-]{8}\.m?js)$/.exec(url.pathname)
    return url.origin === location.origin && asset ? asset[1]! : '(other)'
  } catch { return '(other)' }
}

function primaryScripts(scripts: readonly LoafScript[] = []): LoafScript[] {
  // Do not copy and sort a potentially large native attribution array on the
  // same main thread we are measuring. Keep only the four longest records.
  const top: LoafScript[] = []
  for (const script of scripts) {
    const index = top.findIndex(previous => script.duration > previous.duration)
    if (index >= 0) top.splice(index, 0, script)
    else if (top.length < PRIMARY_SCRIPTS) top.push(script)
    if (top.length > PRIMARY_SCRIPTS) top.pop()
  }
  return top.map(({ duration, startTime, forcedStyleAndLayoutDuration, sourceURL, sourceCharPosition }) =>
    ({ duration, startTime, forcedStyleAndLayoutDuration, sourceURL: scriptAsset(sourceURL), sourceCharPosition }))
}

function bindControl(target: UiFluidityRuntime, beforeBoot: boolean): void {
  if (configured === target) return
  stopLoaf?.()
  configured = target
  let enabled = target.enabled === true
  let retained: LoafEntry[] | undefined
  let next = 0
  let observer: PerformanceObserver | undefined
  const stop = () => { observer?.disconnect(); observer = undefined }
  stopLoaf = stop

  function start(since: number): void {
    if (configured !== target || observer || typeof PerformanceObserver === 'undefined') return
    try {
      if (!PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame')) return
      if (!retained) {
        retained = []
        Object.defineProperty(target, 'loafEntries', {
          configurable: true, enumerable: true,
          get: () => retained!.length < LOAF_CAPACITY ? retained!.slice() : retained!.slice(next).concat(retained!.slice(0, next)),
        })
      }
      observer = new PerformanceObserver((list, source) => {
        if (source !== observer) return
        if (configured !== target || window.__AICS_UI_FLUIDITY__ !== target || !target.enabled) { stop(); return }
        for (const item of list.getEntries()) {
          const frame = item as NativeLoaf
          if (frame.duration <= 50 || frame.startTime < since) continue
          retained![next] = { startTime: frame.startTime, duration: frame.duration, blockingDuration: frame.blockingDuration,
            styleAndLayoutStart: frame.styleAndLayoutStart, scripts: primaryScripts(frame.scripts) }
          next = (next + 1) % LOAF_CAPACITY
        }
      })
      observer.observe({ type: 'long-animation-frame', buffered: true })
    } catch { stop() } // Older browsers and restricted WebViews still emit the existing phase marks.
  }
  // A plain switch supports both pre-armed cold starts and live DevTools capture without
  // polling. Nothing subscribes or allocates frame storage in normal sessions.
  const property = Object.getOwnPropertyDescriptor(target, 'enabled')
  if ((!property && Object.isExtensible(target)) || (property?.configurable && !property.get && !property.set)) {
    Object.defineProperty(target, 'enabled', {
      configurable: true, enumerable: true, get: () => enabled,
      set(value: boolean) {
        if (enabled === (value === true)) return
        enabled = value === true
        if (enabled) start(performance.now())
        else stop()
      },
    })
  }
  if (enabled) start(beforeBoot ? 0 : performance.now())
}

if (typeof window !== 'undefined') {
  const target = window.__AICS_UI_FLUIDITY__ ??= {}
  if (typeof target === 'object') bindControl(target, true)
}

function runtime(): UiFluidityRuntime | null {
  if (typeof window === 'undefined') return null
  const candidate = window.__AICS_UI_FLUIDITY__
  if (!candidate || typeof candidate !== 'object') return null
  bindControl(candidate, false)
  if (candidate.enabled !== true) return null
  candidate.events ||= []
  candidate.mark ||= (phase, path) => {
    const target = path || `${location.pathname}${location.search}${location.hash}`
    markUiFluidityForPath(target, phase)
  }
  return candidate
}

function record(id: number, phase: UiFluidityPhase): void {
  const state = navigationState.get(id)
  const target = runtime()
  if (!state || !target) return
  const event: UiFluidityEvent = { id, phase, path: state.path, at: performance.now() }
  target.events!.push(event)
  if (target.events!.length > MAX_EVENTS) target.events!.splice(0, target.events!.length - MAX_EVENTS)
  performance.mark(`aics-ui-fluidity-${id}-${phase}`)
  if (phase === 'settled' || phase === 'cancelled') state.terminalPhase = phase
}

function markNavigation(id: number, phase: UiFluidityPhase, path?: string): void {
  const state = navigationState.get(id)
  if (!state || !runtime()) return
  if (state.terminalPhase === 'cancelled') return
  if (state.terminalPhase === 'settled' && phase !== 'primary-ready') return
  if (path) state.path = path
  record(id, phase)
  if (activeNavigation?.id === id && state.terminalPhase) activeNavigation = null
}

export function beginUiFluidityNavigation(path: string): number | null {
  if (!runtime()) return null
  if (activeNavigation && !activeNavigation.terminalPhase) {
    markNavigation(activeNavigation.id, 'cancelled')
  }
  const id = ++nextNavigationId
  const state = { path }
  navigationState.set(id, state)
  navigationByPath.set(path, id)
  activeNavigation = { id, path }
  record(id, 'intent')
  return id
}

export function markUiFluidityNavigation(id: number | null, phase: UiFluidityPhase, path?: string): void {
  if (id === null) return
  markNavigation(id, phase, path)
}

export function markUiFluidityForPath(path: string, phase: UiFluidityPhase): void {
  const id = navigationByPath.get(path)
  if (id !== undefined) markNavigation(id, phase, path)
}
