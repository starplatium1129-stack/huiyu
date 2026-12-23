import { readonly, shallowRef } from 'vue'
import type { UiLocale } from '@/i18n/locales'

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

export type LocaleJourneyPhase = 'boarding' | 'arrived' | 'leaving'

export interface LocaleJourney {
  readonly id: number
  readonly from: LocaleDestination
  readonly to: LocaleDestination
  readonly direction: 1 | -1
  readonly phase: LocaleJourneyPhase
}

export const activeJourney = shallowRef<LocaleJourney | null>(null)
export const liveAnnouncement = shallowRef('')

export function useLocaleTravel() {
  return {
    journey: readonly(activeJourney),
    announcement: readonly(liveAnnouncement),
  }
}
