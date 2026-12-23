import { nextTick, readonly, shallowRef } from 'vue'
import type { UiLocale } from '@/i18n/locales'
import { listenMotionChanges, prefersReducedMotion } from '@/utils/motionPreference'
import { interruptViewTransition, ownViewTransition } from '@/utils/viewTransitionOwner'

let travelStyles: Promise<void> | undefined
function loadTravelStyles(): Promise<void> {
  travelStyles ??= import('@/assets/css/locale-travel.css').then(() => undefined, () => {
    travelStyles = undefined
  })
  return travelStyles
}

export interface LocaleDestination {
  readonly locale: UiLocale
  readonly order: number
  readonly code: string
  readonly endonym: string
  readonly place: string
  readonly coords: string
  readonly stamp: string
  readonly greeting: string
}

export const LOCALE_DESTINATIONS: Readonly<Record<UiLocale, LocaleDestination>> = {
  'zh-CN': {
    locale: 'zh-CN',
    order: 0,
    code: 'CN',
    endonym: '简体中文', // i18n-ignore: native locale endonym
    place: '上海 · 绘遇画室', // i18n-ignore: native destination label shown when traveling to zh-CN
    coords: '31.2°N 121.5°E',
    stamp: '抵达', // i18n-ignore: native arrival stamp shown when traveling to zh-CN
    greeting: '欢迎回到绘遇画室', // i18n-ignore: native arrival greeting shown when traveling to zh-CN
  },
  en: {
    locale: 'en',
    order: 1,
    code: 'EN',
    endonym: 'English',
    place: 'London · HUIYU Atelier',
    coords: '51.5°N 0.1°W',
    stamp: 'ARRIVED',
    greeting: 'Welcome to HUIYU Atelier',
  },
  ja: {
    locale: 'ja',
    order: 2,
    code: 'JP',
    endonym: '日本語', // i18n-ignore: native locale endonym
    place: '東京 · 絵遇アトリエ', // i18n-ignore: native destination label shown when traveling to ja
    coords: '35.7°N 139.7°E',
    stamp: '到着', // i18n-ignore: native arrival stamp shown when traveling to ja
    greeting: '絵遇アトリエへようこそ', // i18n-ignore: native arrival greeting shown when traveling to ja
  },
} as const

export type LocaleJourneyPhase = 'boarding' | 'arrived' | 'leaving'

export interface LocaleJourney {
  readonly id: number
  readonly from: LocaleDestination
  readonly to: LocaleDestination
  readonly direction: 1 | -1
  readonly phase: LocaleJourneyPhase
}

const HORIZON_MS = 380
const ARRIVE_DELAY_MS = 520
const LEAVE_DELAY_MS = 1140
const CLEAR_DELAY_MS = 1440

const activeJourney = shallowRef<LocaleJourney | null>(null)
const liveAnnouncement = shallowRef('')

let journeySeq = 0
let timers: Array<ReturnType<typeof setTimeout>> = []
let activeTransition: {
  transition?: ViewTransition
  animations: Animation[]
  release: () => void
} | undefined

function clearTimers() {
  for (const timer of timers) clearTimeout(timer)
  timers = []
}

function stopHorizonTransition() {
  const current = activeTransition
  activeTransition = undefined
  if (!current) return
  current.release()
  for (const anim of current.animations) anim.cancel()
  current.transition?.skipTransition()
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.localeTravel
  }
}

export function cancelLocaleTravel() {
  clearTimers()
  stopHorizonTransition()
  activeJourney.value = null
}

function canAnimateJourney(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false
  if (prefersReducedMotion() || document.hidden) return false
  if (document.documentElement.classList.contains('companion-desktop')) return false
  if (window.matchMedia?.('(forced-colors: active)').matches) return false
  return Boolean(document.querySelector('#app[data-v-app]'))
}

function canRunHorizonViewTransition(): boolean {
  return canAnimateJourney() && typeof document.startViewTransition === 'function'
}

function launchBoardingCard(seq: number, from: LocaleDestination, to: LocaleDestination, direction: 1 | -1) {
  if (seq !== journeySeq || !canAnimateJourney()) return
  clearTimers()
  activeJourney.value = { id: seq, from, to, direction, phase: 'boarding' }
  timers.push(
    setTimeout(() => {
      if (seq !== journeySeq || !activeJourney.value) return
      activeJourney.value = { ...activeJourney.value, phase: 'arrived' }
    }, ARRIVE_DELAY_MS),
    setTimeout(() => {
      if (seq !== journeySeq || !activeJourney.value) return
      activeJourney.value = { ...activeJourney.value, phase: 'leaving' }
    }, LEAVE_DELAY_MS),
    setTimeout(() => {
      if (seq !== journeySeq) return
      activeJourney.value = null
      clearTimers()
    }, CLEAR_DELAY_MS),
  )
}

/**
 * Transitions the studio UI to a new locale with a directional horizon glide
 * and a non-blocking top-layer boarding card. Rapid switches cancel cleanly;
 * reduced-motion and non-visual environments commit immediately.
 */
export function runLocaleTravel(
  fromLocale: UiLocale,
  toLocale: UiLocale,
  commit: () => void | Promise<void>,
): void {
  if (fromLocale === toLocale) {
    void commit()
    return
  }
  const from = LOCALE_DESTINATIONS[fromLocale]
  const to = LOCALE_DESTINATIONS[toLocale]
  const direction: 1 | -1 = to.order >= from.order ? 1 : -1
  const seq = ++journeySeq
  liveAnnouncement.value = `${to.endonym} — ${to.greeting}`

  clearTimers()
  stopHorizonTransition()
  activeJourney.value = null

  if (!canAnimateJourney()) {
    void commit()
    return
  }

  let pending: typeof commit | undefined = commit
  const commitOnce = () => {
    const fn = pending
    pending = undefined
    return fn?.()
  }

  if (!canRunHorizonViewTransition()) {
    void Promise.all([loadTravelStyles(), Promise.resolve(commitOnce())]).finally(() => {
      launchBoardingCard(seq, from, to, direction)
    })
    return
  }

  interruptViewTransition('route')
  const stylesReady = loadTravelStyles()
  const root = document.documentElement
  const finish = () => {
    if (activeTransition === current) stopHorizonTransition()
  }
  const onMotion = () => {
    if (!canAnimateJourney()) cancelLocaleTravel()
  }
  const releaseOwner = ownViewTransition('locale', finish)
  const releaseMotion = listenMotionChanges(onMotion)
  const onPageHide = () => cancelLocaleTravel()
  window.addEventListener('pagehide', onPageHide)

  const current = {
    transition: undefined as ViewTransition | undefined,
    animations: [] as Animation[],
    release: () => {
      releaseOwner()
      releaseMotion()
      window.removeEventListener('pagehide', onPageHide)
      void commitOnce()
    },
  }
  activeTransition = current
  root.dataset.localeTravel = direction > 0 ? 'forward' : 'backward'

  try {
    const transition = current.transition = document.startViewTransition(async () => {
      await Promise.all([stylesReady, Promise.resolve(commitOnce())])
      await nextTick()
    })
    void transition.ready.then(() => {
      if (activeTransition !== current || seq !== journeySeq) return
      const shift = direction * 24
      const easing = 'cubic-bezier(0.22, 1, 0.36, 1)'
      const outAnim = root.animate(
        {
          opacity: [1, 0],
          transform: ['translate3d(0, 0, 0) scale(1)', `translate3d(${-shift}px, 0, 0) scale(0.992)`],
        },
        { duration: HORIZON_MS, easing, fill: 'both', pseudoElement: '::view-transition-old(root)' },
      )
      const inAnim = root.animate(
        {
          opacity: [0, 1],
          transform: [`translate3d(${shift}px, 0, 0) scale(1.006)`, 'translate3d(0, 0, 0) scale(1)'],
        },
        { duration: HORIZON_MS, easing, fill: 'both', pseudoElement: '::view-transition-new(root)' },
      )
      current.animations.push(outAnim, inAnim)
    }).catch(() => {
      if (activeTransition === current) finish()
    })
    void transition.finished.then(
      () => {
        finish()
        launchBoardingCard(seq, from, to, direction)
      },
      () => {
        finish()
        launchBoardingCard(seq, from, to, direction)
      },
    )
  } catch {
    finish()
    launchBoardingCard(seq, from, to, direction)
  }
}

export function useLocaleTravel() {
  return {
    journey: readonly(activeJourney),
    announcement: readonly(liveAnnouncement),
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    cancelLocaleTravel()
  })
}
