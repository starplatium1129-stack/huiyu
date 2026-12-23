import type { SettingDefinition } from './settingsRepository'
import { apiErrorsText } from '@/i18n/apiErrors'
import { DESKTOP_LAST_PAGE_KEY, DESKTOP_START_PAGE_KEY } from '@/utils/storageKeys'

export const desktopPages = [
  { value: '/', get label() { return apiErrorsText('startHome') } },
  { value: '/prompt-builder', get label() { return apiErrorsText('startStudio') } },
  { value: '/gallery', get label() { return apiErrorsText('startGallery') } },
  { value: '/video-studio', get label() { return apiErrorsText('startVideo') } },
] as const
type DesktopPage = typeof desktopPages[number]['value']
type DesktopStartPage = DesktopPage | 'last'
export function isDesktopPage(value: unknown): value is DesktopPage {
  return desktopPages.some(page => page.value === value)
}
export const DESKTOP_START_PAGE_SETTING: SettingDefinition<DesktopStartPage> = {
  key: DESKTOP_START_PAGE_KEY,
  parse: raw => raw === 'last' || isDesktopPage(raw) ? raw : null,
  serialize: value => value,
}
export const DESKTOP_LAST_PAGE_SETTING: SettingDefinition<DesktopPage> = {
  key: DESKTOP_LAST_PAGE_KEY,
  parse: raw => isDesktopPage(raw) ? raw : null,
  serialize: value => value,
}
