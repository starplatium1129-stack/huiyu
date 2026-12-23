// UI presentation only, independent of prompt language and voice synthesis.
export const UI_LOCALES = [
  { id: 'zh-CN', name: '简体中文' }, // i18n-ignore: native locale endonym
  { id: 'en', name: 'English' },
  { id: 'ja', name: '日本語' }, // i18n-ignore: native locale endonym
] as const
export type UiLocale = typeof UI_LOCALES[number]['id']
export const DEFAULT_UI_LOCALE: UiLocale = 'zh-CN'

export function isUiLocale(value: unknown): value is UiLocale {
  return UI_LOCALES.some(({ id }) => id === value)
}
